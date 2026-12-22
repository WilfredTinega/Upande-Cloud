import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import * as Docker from 'dockerode';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { DeployService } from '../deploy/deploy.service';
import { encrypt, decrypt } from '../common/encrypt.util';
import { appLoginSession } from '../common/app-login.util';
import {
  NODERED_ADMIN,
  NODERED_ADMIN_USERNAME,
  noderedAdminSubdomain,
  noderedAdminUrl,
  startNoderedAdmin,
  stopNoderedAdmin,
  writeNoderedInstances,
} from './nodered-admin.util';
import { LiveEventsService } from '../live/live-events.service';
import { DNS_ADDON, DNS_ADDON_DEFAULT_ZONES, ERPNEXT_ADDON, MAIL_ADDON } from '../common/org-defaults';

// Add-ons an administrator can turn on per organization.
export const ADDONS = [
  {
    key: NODERED_ADMIN,
    name: 'Node-RED admin',
    description: 'Shared editor logins, backups and activity for all of the company\'s Node-RED apps',
  },
  {
    key: ERPNEXT_ADDON,
    name: 'ERPNext',
    description: 'Benches, apps and sites on the platform server: deploy apps, migrate, back up, run in production',
  },
  {
    key: MAIL_ADDON,
    name: 'Mail',
    description: 'Company email on the platform mail server: mailboxes, webmail, calendars and contacts',
  },
  {
    key: DNS_ADDON,
    name: 'DNS hosting',
    description: 'Host the company\'s domains on the platform nameservers',
  },
] as const;

const known = (addon: string) => ADDONS.some((a) => a.key === addon);

@Injectable()
export class AddonsService {
  private readonly logger = new Logger(AddonsService.name);
  // Container work per company runs one step at a time, so turning an add-on
  // off and straight back on never has a stop racing the new start.
  private readonly queues = new Map<string, Promise<unknown>>();
  private serial<T>(key: string, job: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(key) ?? Promise.resolve()).catch(() => undefined).then(job);
    this.queues.set(key, run);
    void run.finally(() => {
      if (this.queues.get(key) === run) this.queues.delete(key);
    }).catch(() => undefined);
    return run;
  }
  private readonly docker = new Docker({ socketPath: '/var/run/docker.sock' });

  constructor(
    private readonly live: LiveEventsService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly deployService: DeployService,
  ) {}

  /** Every add-on with its state for one organization (admin view). */
  async listForOrg(orgId: string) {
    const org = await this.prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Company not found' });
    const rows = await this.prisma.orgAddon.findMany({ where: { organizationId: orgId } });
    return {
      addons: ADDONS.map((a) => ({
        ...a,
        enabled: rows.some((r) => r.addon === a.key && r.enabled),
        url:
          a.key === NODERED_ADMIN
            ? noderedAdminUrl(org.slug)
            : a.key === MAIL_ADDON
              ? `https://${process.env.WEBMAIL_HOST ?? 'webmail.localhost'}`
              : null,
      })),
    };
  }

  /** The add-ons a signed-in member's organization has on (dashboard). */
  async enabledForMember(orgId: string) {
    const { addons } = await this.listForOrg(orgId);
    return { addons: addons.filter((a) => a.enabled).map(({ key, name, url }) => ({ key, name, url })) };
  }

  async setEnabled(actorId: string, orgId: string, addon: string, enabled: boolean) {
    if (!known(addon)) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Unknown add-on' });
    const org = await this.prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Company not found' });

    if (addon === DNS_ADDON) return this.setDnsEnabled(actorId, orgId, enabled);
    if (addon === ERPNEXT_ADDON || addon === MAIL_ADDON) return this.setFlag(actorId, orgId, addon, enabled);

    const existing = await this.prisma.orgAddon.findUnique({
      where: { organizationId_addon: { organizationId: orgId, addon } },
    });
    // NUM's administrator password: made once, kept across off/on so the
    // add-on's own users.json (which keeps it) and the platform agree.
    const passwordEnc = existing?.adminPasswordEnc ?? encrypt(crypto.randomBytes(18).toString('base64url'));

    if (enabled) {
      try {
        await this.serial(org.id, async () => {
          await writeNoderedInstances(this.docker, this.prisma, org.id);
          await startNoderedAdmin(this.docker, org, decrypt(passwordEnc));
        });
      } catch (err) {
        throw new BadRequestException({
          code: 'ADDON_START_FAILED',
          message: `Could not start Node-RED admin: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    await this.prisma.orgAddon.upsert({
      where: { organizationId_addon: { organizationId: orgId, addon } },
      create: { organizationId: orgId, addon, enabled, adminPasswordEnc: passwordEnc },
      update: { enabled, adminPasswordEnc: passwordEnc },
    });

    // Node-RED apps switch login source on redeploy (mount + settings.js).
    const redeployed = await this.redeployNodeRedApps(actorId, orgId, enabled);
    // Turning off answers right away; the container stops in the background
    // (it takes seconds, and its removal can cut the browser's open request).
    if (!enabled) {
      void this.serial(org.id, () => stopNoderedAdmin(this.docker, org.slug)).catch((err) =>
        this.logger.warn(`Stopping Node-RED admin for ${org.slug}: ${String(err)}`),
      );
    }
    await this.audit.log({
      actorUserId: actorId,
      action: enabled ? 'addon.enable' : 'addon.disable',
      target: orgId,
      metadata: { addon, redeployed },
    });
    this.live.publish({ topic: 'addons', organizationId: orgId, admins: true }, { topic: 'companies', admins: true });
    return { ok: true, enabled, redeployed };
  }

  /** An add-on that is only a switch (no containers of its own). */
  private async setFlag(actorId: string, orgId: string, addon: string, enabled: boolean) {
    await this.prisma.orgAddon.upsert({
      where: { organizationId_addon: { organizationId: orgId, addon } },
      create: { organizationId: orgId, addon, enabled },
      update: { enabled },
    });
    await this.audit.log({
      actorUserId: actorId,
      action: enabled ? 'addon.enable' : 'addon.disable',
      target: orgId,
      metadata: { addon },
    });
    this.live.publish({ topic: 'addons', organizationId: orgId, admins: true }, { topic: 'companies', admins: true });
    return { ok: true, enabled, redeployed: 0 };
  }

  /** DNS hosting: a switch, plus a zone limit if the quota has none. */
  private async setDnsEnabled(actorId: string, orgId: string, enabled: boolean) {
    await this.prisma.orgAddon.upsert({
      where: { organizationId_addon: { organizationId: orgId, addon: DNS_ADDON } },
      create: { organizationId: orgId, addon: DNS_ADDON, enabled },
      update: { enabled },
    });
    if (enabled) {
      const quota = await this.prisma.quota.findUnique({ where: { organizationId: orgId } });
      if (quota && quota.maxDnsZones <= 0) {
        await this.prisma.quota.update({
          where: { organizationId: orgId },
          data: { maxDnsZones: DNS_ADDON_DEFAULT_ZONES },
        });
      }
    }
    await this.audit.log({
      actorUserId: actorId,
      action: enabled ? 'addon.enable' : 'addon.disable',
      target: orgId,
      metadata: { addon: DNS_ADDON },
    });
    this.live.publish({ topic: 'addons', organizationId: orgId, admins: true }, { topic: 'companies', admins: true });
    return { ok: true, enabled, redeployed: 0 };
  }

  /** Redeploy the org's running Node-RED apps so they pick up the change. */
  private async redeployNodeRedApps(actorId: string, orgId: string, enabled: boolean): Promise<number> {
    const apps = await this.prisma.app.findMany({
      where: { type: 'nodered', project: { organizationId: orgId }, status: { in: ['live', 'failed'] } },
      select: { id: true, branch: true },
    });
    for (const app of apps) {
      const deployment = await this.prisma.deployment.create({
        data: {
          appId: app.id,
          ref: app.branch ?? 'main',
          status: 'queued',
          trigger: 'admin',
          triggeredByUserId: actorId,
          triggerDetail: enabled ? 'Node-RED admin add-on turned on' : 'Node-RED admin add-on turned off',
        },
      });
      await this.prisma.app.update({ where: { id: app.id }, data: { status: 'building' } });
      await this.deployService.enqueue({ deploymentId: deployment.id, appId: app.id });
    }
    return apps.length;
  }

  /** Keep NUM's instance list current (app created / deleted / deployed). */
  async syncNodeRedInstances(orgId: string): Promise<void> {
    const row = await this.prisma.orgAddon.findUnique({
      where: { organizationId_addon: { organizationId: orgId, addon: NODERED_ADMIN } },
    });
    if (!row?.enabled) return;
    await writeNoderedInstances(this.docker, this.prisma, orgId).catch((err) =>
      this.logger.warn(`updating Node-RED admin instances for ${orgId} failed: ${String(err)}`),
    );
  }

  /** Sign a member into their organization's NUM as its administrator. */
  async noderedAdminLogin(actorId: string, orgId: string) {
    const org = await this.prisma.organization.findUnique({ where: { id: orgId } });
    const row = await this.prisma.orgAddon.findUnique({
      where: { organizationId_addon: { organizationId: orgId, addon: NODERED_ADMIN } },
    });
    if (!org || !row?.enabled || !row.adminPasswordEnc) {
      throw new NotFoundException({ code: 'ADDON_OFF', message: 'Node-RED admin is not enabled for this company' });
    }
    const session = await appLoginSession(
      noderedAdminSubdomain(org.slug),
      NODERED_ADMIN_USERNAME,
      decrypt(row.adminPasswordEnc),
    );
    await this.audit.log({ actorUserId: actorId, action: 'addon.login', target: orgId, metadata: { addon: NODERED_ADMIN } });
    return { redirectUrl: `${noderedAdminUrl(org.slug)}${session.landing}?sid=${encodeURIComponent(session.sid)}` };
  }
}
