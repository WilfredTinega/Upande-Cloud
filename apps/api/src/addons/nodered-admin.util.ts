import * as Docker from 'dockerode';
import { PrismaClient } from '@prisma/client';
import { buildAppUrl, buildSubdomainRouterLabels } from '../common/app-url.util';
import { decrypt } from '../common/encrypt.util';

// "Node-RED admin" add-on: an organization's own Node-RED user admin (NUM,
// source in addons/nodered-admin). While it is on, every Node-RED app of the
// organization signs editors in against NUM's shared users.json (mounted
// read-only at /auth) instead of its own per-app accounts.
//
// Shared by AddonsService (turning it on/off) and the deploy pipeline (wiring
// each Node-RED container), which is why it is plain functions, not a service.

export const NODERED_ADMIN = 'nodered-admin';
export const NODERED_ADMIN_USERNAME = 'administrator'; // NUM's built-in admin
const NUM_PORT = 1881;
const NODERED_PORT = 1880;

/** Prefix no app subdomain may use: the add-on's own addresses. */
export const RESERVED_SUBDOMAIN_PREFIX = 'nodered-admin-';

export const noderedAdminSubdomain = (orgSlug: string) => `${RESERVED_SUBDOMAIN_PREFIX}${orgSlug}`;
export const noderedAdminContainer = (orgSlug: string) => `upande-addon-nodered-admin-${orgSlug}`;
const volumeBase = (orgId: string) => `upande-addon-nra-${orgId.toLowerCase()}`;
export const noderedAdminVolumes = (orgId: string) => ({
  auth: `${volumeBase(orgId)}-auth`,
  secrets: `${volumeBase(orgId)}-secrets`,
  config: `${volumeBase(orgId)}-config`,
});

/** NUM's key for one Node-RED app; also its NODERED_INSTANCE. */
export const noderedInstanceKey = (appSubdomain: string) => `upande-${appSubdomain}:${NODERED_PORT}`;

export function noderedAdminImage(): string {
  if (process.env.NODERED_ADMIN_IMAGE) return process.env.NODERED_ADMIN_IMAGE;
  const registry = process.env.UPANDE_REGISTRY || 'ghcr.io/wilfredtinega/upande-cloud';
  return `${registry}/nodered-admin:${process.env.UPANDE_TAG || 'latest'}`;
}

type Prisma = Pick<PrismaClient, 'orgAddon' | 'app' | 'organization'>;

/** The org's add-on state when it is on: what Node-RED containers need. */
export async function noderedAdminFor(
  prisma: Prisma,
  orgId: string,
): Promise<{ authVolume: string; adminPassword: string | null } | null> {
  const row = await prisma.orgAddon.findUnique({
    where: { organizationId_addon: { organizationId: orgId, addon: NODERED_ADMIN } },
  });
  if (!row?.enabled) return null;
  return {
    authVolume: noderedAdminVolumes(orgId).auth,
    adminPassword: row.adminPasswordEnc ? decrypt(row.adminPasswordEnc) : null,
  };
}

async function ensureImage(docker: Docker, image: string): Promise<void> {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch {
    // not present: pull below
  }
  const stream = await docker.pull(image);
  await new Promise<void>((resolve, reject) =>
    docker.modem.followProgress(stream, (err: Error | null) => (err ? reject(err) : resolve())),
  );
}

/**
 * Write NUM's instances.json (its list of Node-RED instances) into the
 * add-on's config volume: every Node-RED app of the organization, reached over
 * the platform network and opened at its public address.
 */
export async function writeNoderedInstances(docker: Docker, prisma: Prisma, orgId: string): Promise<number> {
  const apps = await prisma.app.findMany({
    where: { type: 'nodered', project: { organizationId: orgId } },
    select: { name: true, subdomain: true },
    orderBy: { createdAt: 'asc' },
  });
  const list = apps.map((a) => ({
    name: a.name,
    host: `upande-${a.subdomain}`,
    port: NODERED_PORT,
    sharedLogins: true,
    url: buildAppUrl(a.subdomain).replace(/\/$/, ''),
  }));
  const b64 = Buffer.from(JSON.stringify(list, null, 2) + '\n', 'utf8').toString('base64');
  await ensureImage(docker, 'busybox:1.36');
  const helper = await docker.createContainer({
    Image: 'busybox:1.36',
    // NUM runs as uid 10001 and only needs to read this file.
    Cmd: ['sh', '-c', `echo ${b64} | base64 -d > /config/instances.json && chmod 644 /config/instances.json`],
    HostConfig: { Binds: [`${noderedAdminVolumes(orgId).config}:/config`], AutoRemove: true },
  });
  await helper.start();
  await helper.wait();
  return list.length;
}

/** Start (or recreate) the organization's NUM container. */
export async function startNoderedAdmin(
  docker: Docker,
  org: { id: string; slug: string },
  adminPassword: string,
): Promise<void> {
  const image = noderedAdminImage();
  await ensureImage(docker, image);
  const name = noderedAdminContainer(org.slug);
  await stopNoderedAdmin(docker, org.slug);
  const vols = noderedAdminVolumes(org.id);
  const sub = noderedAdminSubdomain(org.slug);
  const container = await docker.createContainer({
    Image: image,
    name,
    Labels: {
      ...buildSubdomainRouterLabels(sub, NUM_PORT),
      'upande.addon': NODERED_ADMIN,
      'upande.org': org.id,
    },
    Env: [
      `PORT=${NUM_PORT}`,
      'SECURE_COOKIE=1',
      // NUM's "administrator" always has the platform's stored password: it is
      // reset to this one on every start, so "Login as administrator" works.
      `DEFAULT_ADMIN_PASSWORD=${adminPassword}`,
      'ADMIN_PASSWORD_ENFORCED=1',
      // No Docker access and no host scan: an organization's NUM sees only the
      // instances the platform lists for it (instances.json).
      'DOCKER_API=',
      'SCAN_HOST_PORTS=0',
      // The dashboard shows NUM inside its own page (frame).
      ...(process.env.DASHBOARD_URL
        ? [
            `FRAME_ANCESTORS=${new URL(process.env.DASHBOARD_URL).origin}`,
            // Opened directly in a tab → the dashboard's Node-RED admin page.
            `EMBED_ONLY_URL=${new URL('/nodered-admin', process.env.DASHBOARD_URL).toString()}`,
          ]
        : []),
    ],
    HostConfig: {
      NetworkMode: process.env.DOCKER_NETWORK || 'upande_net',
      RestartPolicy: { Name: 'unless-stopped' },
      Binds: [`${vols.auth}:/auth`, `${vols.secrets}:/secrets`, `${vols.config}:/config`],
    },
  });
  await container.start();
}

/** Stop and remove the NUM container; its volumes (users, settings) stay. */
export async function stopNoderedAdmin(docker: Docker, orgSlug: string): Promise<void> {
  const c = docker.getContainer(noderedAdminContainer(orgSlug));
  try {
    await c.inspect();
  } catch {
    return;
  }
  await c.stop({ t: 5 }).catch(() => undefined);
  await c.remove({ force: true }).catch(() => undefined);
}

export function noderedAdminUrl(orgSlug: string): string {
  return buildAppUrl(noderedAdminSubdomain(orgSlug)).replace(/\/$/, '');
}
