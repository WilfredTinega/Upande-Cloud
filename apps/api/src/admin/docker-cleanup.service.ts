import { Injectable, Logger } from '@nestjs/common';
import * as Docker from 'dockerode';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { BUILD_CACHE_LABEL } from '../deploy/build-cache.util';

/**
 * Host Docker cleanup for the admin UI: find stopped containers (and dangling
 * images / build cache) that nothing on the platform needs any more, and remove
 * the ones an operator picks.
 *
 * SAFETY — a stopped container is only ever offered (and only ever removed) if
 * it is NOT one of these. The rules are re-checked on every removal request, so
 * a stale UI list or a hand-crafted request cannot delete a protected container:
 *   - part of a docker compose project (platform stack, ERP benches);
 *   - a platform add-on or build-cache container (managed elsewhere);
 *   - named `upande-<subdomain>` for an App or Preview that still exists in the
 *     database (e.g. a customer site an admin stopped: it must stay restartable).
 * Running containers are never touched. Volumes are kept (`v: false`), so data
 * in named or anonymous volumes survives container removal.
 */
export interface CleanupContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  createdAt: string;
  sizeBytes: number;
  removable: boolean;
  /** Why a container is kept; null when removable. */
  protectedReason: string | null;
}

export interface CleanupScan {
  containers: CleanupContainer[];
  danglingImages: { count: number; sizeBytes: number };
  buildCache: { count: number; sizeBytes: number };
}

export interface CleanupRequest {
  containerIds: string[];
  pruneDanglingImages?: boolean;
  pruneBuildCache?: boolean;
}

export interface CleanupResult {
  removed: Array<{ id: string; name: string }>;
  skipped: Array<{ id: string; name: string; reason: string }>;
  failed: Array<{ id: string; name: string; error: string }>;
  reclaimedBytes: number;
}

const STOPPED_STATES = new Set(['exited', 'created', 'dead']);

@Injectable()
export class DockerCleanupService {
  private readonly logger = new Logger(DockerCleanupService.name);
  private readonly docker = new Docker({ socketPath: '/var/run/docker.sock' });

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async scan(): Promise<CleanupScan> {
    const [all, owned, danglingImages, buildCache] = await Promise.all([
      this.docker.listContainers({ all: true, size: true }),
      this.ownedContainerNames(),
      this.danglingImageStats(),
      this.buildCacheStats(),
    ]);

    const containers: CleanupContainer[] = all
      .filter((c) => STOPPED_STATES.has(c.State))
      .map((c) => {
        const name = (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, '');
        const protectedReason = this.protectedReason(name, c.Labels ?? {}, owned);
        return {
          id: c.Id,
          name,
          image: c.Image,
          state: c.State,
          status: c.Status,
          createdAt: new Date(c.Created * 1000).toISOString(),
          // Present because listContainers was called with size: true.
          sizeBytes: (c as Docker.ContainerInfo & { SizeRw?: number }).SizeRw ?? 0,
          removable: protectedReason === null,
          protectedReason,
        };
      })
      .sort((a, b) => Number(b.removable) - Number(a.removable) || b.sizeBytes - a.sizeBytes);

    return { containers, danglingImages, buildCache };
  }

  async clean(actorUserId: string, req: CleanupRequest): Promise<CleanupResult> {
    const result: CleanupResult = { removed: [], skipped: [], failed: [], reclaimedBytes: 0 };

    // Re-scan: only containers that are removable *right now* are deleted.
    const current = await this.scan();
    const byId = new Map(current.containers.map((c) => [c.id, c]));
    const byShortId = new Map(current.containers.map((c) => [c.id.slice(0, 12), c]));

    for (const requested of new Set(req.containerIds ?? [])) {
      const c = byId.get(requested) ?? byShortId.get(requested.slice(0, 12));
      if (!c) {
        result.skipped.push({ id: requested, name: '', reason: 'Not found, or no longer stopped' });
        continue;
      }
      if (!c.removable) {
        result.skipped.push({ id: c.id, name: c.name, reason: c.protectedReason ?? 'Protected' });
        continue;
      }
      try {
        await this.docker.getContainer(c.id).remove({ v: false });
        result.removed.push({ id: c.id, name: c.name });
        result.reclaimedBytes += c.sizeBytes;
      } catch (e) {
        result.failed.push({ id: c.id, name: c.name, error: (e as Error).message });
      }
    }

    if (req.pruneDanglingImages) {
      try {
        const r = await this.docker.pruneImages({ filters: { dangling: { true: true } } });
        result.reclaimedBytes += r?.SpaceReclaimed ?? 0;
      } catch (e) {
        result.failed.push({ id: 'images', name: 'dangling images', error: (e as Error).message });
      }
    }

    if (req.pruneBuildCache) {
      try {
        const r = await this.docker.pruneBuilder();
        result.reclaimedBytes += r?.SpaceReclaimed ?? 0;
      } catch (e) {
        result.failed.push({ id: 'build-cache', name: 'build cache', error: (e as Error).message });
      }
    }

    this.logger.log(
      `cleanup by ${actorUserId}: removed ${result.removed.length} containers, ` +
        `skipped ${result.skipped.length}, failed ${result.failed.length}, ` +
        `reclaimed ${result.reclaimedBytes} bytes`,
    );
    await this.audit.log({
      actorUserId,
      action: 'platform.cleanup',
      target: 'docker',
      metadata: {
        removed: result.removed.map((c) => c.name),
        skipped: result.skipped.map((c) => c.name || c.id),
        failed: result.failed.map((c) => c.name),
        pruneDanglingImages: !!req.pruneDanglingImages,
        pruneBuildCache: !!req.pruneBuildCache,
        reclaimedBytes: result.reclaimedBytes,
      },
    });

    return result;
  }

  /** Container names that belong to an existing App or Preview. */
  private async ownedContainerNames(): Promise<Map<string, string>> {
    const [apps, previews] = await Promise.all([
      this.prisma.app.findMany({ select: { subdomain: true } }),
      this.prisma.preview.findMany({ select: { subdomain: true } }),
    ]);
    const owned = new Map<string, string>();
    for (const a of apps) owned.set(`upande-${a.subdomain}`, `app “${a.subdomain}”`);
    for (const p of previews) owned.set(`upande-${p.subdomain}`, `preview “${p.subdomain}”`);
    return owned;
  }

  private protectedReason(
    name: string,
    labels: Record<string, string>,
    owned: Map<string, string>,
  ): string | null {
    const project = labels['com.docker.compose.project'];
    if (project) return `Part of the “${project}” docker compose stack`;
    if (labels['upande.addon']) return `Platform add-on (${labels['upande.addon']})`;
    if (labels[BUILD_CACHE_LABEL]) return 'Build cache container (managed automatically)';
    const owner = owned.get(name);
    if (owner) return `Belongs to ${owner}; it can be restarted from the dashboard`;
    return null;
  }

  private async danglingImageStats(): Promise<{ count: number; sizeBytes: number }> {
    const imgs = await this.docker.listImages({ filters: { dangling: ['true'] } });
    return { count: imgs.length, sizeBytes: imgs.reduce((s, i) => s + (i.Size ?? 0), 0) };
  }

  private async buildCacheStats(): Promise<{ count: number; sizeBytes: number }> {
    try {
      const df = (await this.docker.df()) as {
        BuildCache?: Array<{ Size?: number; InUse?: boolean }>;
      };
      const idle = (df.BuildCache ?? []).filter((b) => !b.InUse);
      return { count: idle.length, sizeBytes: idle.reduce((s, b) => s + (b.Size ?? 0), 0) };
    } catch {
      return { count: 0, sizeBytes: 0 };
    }
  }
}
