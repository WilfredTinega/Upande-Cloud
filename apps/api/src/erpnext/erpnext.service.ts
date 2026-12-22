import {
  BadGatewayException,
  ForbiddenException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { ERPNEXT_ADDON } from '../common/org-defaults';

interface Caller {
  id: string;
  role: string;
  organizationId: string;
}

// Talks to the bench agent on the host (addons/bench-agent), which owns the
// Frappe benches there: discovery, bench jobs with logs, production services.
@Injectable()
export class ErpnextService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Host benches belong to the platform: superadmins of a company with the add-on on. */
  async assertAccess(user: Caller) {
    if (user.role !== 'superadmin') {
      throw new ForbiddenException({ code: 'FORBIDDEN', message: 'Only the platform admin manages the server benches' });
    }
    const row = await this.prisma.orgAddon.findUnique({
      where: { organizationId_addon: { organizationId: user.organizationId, addon: ERPNEXT_ADDON } },
      select: { enabled: true },
    });
    if (!row?.enabled) {
      throw new ForbiddenException({ code: 'ADDON_OFF', message: 'The ERPNext add-on is off for your company' });
    }
  }

  private async agent<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
    const base = process.env.BENCH_AGENT_URL;
    const token = process.env.BENCH_AGENT_TOKEN;
    if (!base || !token) {
      throw new ServiceUnavailableException({ code: 'AGENT_NOT_CONFIGURED', message: 'The bench agent is not configured' });
    }
    let res: Response;
    try {
      res = await fetch(`${base.replace(/\/$/, '')}${path}`, {
        method: init?.method ?? 'GET',
        headers: { 'X-Agent-Token': token, 'Content-Type': 'application/json' },
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(90_000),
      });
    } catch (err) {
      throw new BadGatewayException({
        code: 'AGENT_UNREACHABLE',
        message: `Could not reach the bench agent: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      throw new HttpException({ code: 'AGENT_ERROR', message: data.error ?? `Bench agent error ${res.status}` }, res.status);
    }
    return data as T;
  }

  benches(fresh: boolean) {
    return this.agent(`/benches${fresh ? '?fresh=1' : ''}`);
  }

  bench(name: string) {
    return this.agent(`/benches/${encodeURIComponent(name)}`);
  }

  siteApps(bench: string, site: string) {
    return this.agent(`/benches/${encodeURIComponent(bench)}/sites/${encodeURIComponent(site)}`);
  }

  // One-hour Administrator session on a site; the browser opens /app?sid=…
  async siteLogin(user: Caller & { email?: string }, bench: string, site: string) {
    const out = await this.agent<{ sid: string; expires: string }>(
      `/benches/${encodeURIComponent(bench)}/sites/${encodeURIComponent(site)}/login`,
      { method: 'POST', body: { auditUser: user.email } },
    );
    await this.audit.log({ actorUserId: user.id, action: 'site.login-as-admin', target: `${bench}/${site}`, metadata: { expires: out.expires } });
    return out;
  }

  async action(user: Caller & { email?: string }, bench: string, action: string, body: Record<string, unknown>) {
    const { _by: _ignored, ...clean } = body;
    void _ignored;
    const out = await this.agent<{ job?: { id: string; title: string }; ok?: boolean }>(
      `/benches/${encodeURIComponent(bench)}/actions/${encodeURIComponent(action)}`,
      // Who asked: shown on the job (deploys and jobs lists).
      { method: 'POST', body: { ...clean, _by: user.email ?? user.id } },
    );
    await this.audit.log({
      actorUserId: user.id,
      action: `bench.${action}`,
      target: bench,
      // Never keep secrets (MariaDB root password) or pasted patches in the audit log.
      metadata: {
        ...Object.fromEntries(Object.entries(clean).filter(([k]) => !/password|patch/i.test(k))),
        job: out.job?.id,
        title: out.job?.title,
      },
    });
    return out;
  }

  resources() {
    return this.agent('/resources');
  }

  fetchApp(bench: string, app: string) {
    return this.agent(`/benches/${encodeURIComponent(bench)}/apps/${encodeURIComponent(app)}/fetch`, { method: 'POST', body: {} });
  }

  siteDomains(bench: string, site: string) {
    return this.agent(`/benches/${encodeURIComponent(bench)}/sites/${encodeURIComponent(site)}/domains`);
  }

  siteBackups(bench: string, site: string) {
    return this.agent(`/benches/${encodeURIComponent(bench)}/sites/${encodeURIComponent(site)}/backups`);
  }

  jobs() {
    return this.agent('/jobs');
  }

  branches(url: string) {
    return this.agent(`/branches?url=${encodeURIComponent(url)}`);
  }

  async cancelJob(user: Caller & { email?: string }, id: string) {
    const out = await this.agent<{ job: { id: string; bench: string; title: string } }>(`/jobs/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: { _by: user.email ?? user.id },
    });
    await this.audit.log({ actorUserId: user.id, action: 'bench.cancel-job', target: out.job.bench, metadata: { job: id, title: out.job.title } });
    return out;
  }

  job(id: string, after: number) {
    return this.agent(`/jobs/${encodeURIComponent(id)}?after=${Math.max(0, after | 0)}`);
  }
}
