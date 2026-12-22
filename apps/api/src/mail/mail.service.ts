import {
  BadGatewayException,
  ForbiddenException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { ConfigService } from '@nestjs/config';
import * as Docker from 'dockerode';
import * as net from 'net';
import { promises as dnsp } from 'dns';
import { PrismaService } from '../prisma/prisma.service';
import { PlatformNetworkService } from '../dns/platform-network.service';
import { MAIL_ADDON } from '../common/org-defaults';

export const MAIL_PASSWORD_TARGETS = ['mail-admin', 'webmail-admin', 'recovery'] as const;
export type MailPasswordTarget = (typeof MAIL_PASSWORD_TARGETS)[number];

export interface MailCheck {
  key: string;
  label: string;
  ok: boolean;
  /** What should be published (copy-ready), if anything. */
  type?: string;
  name?: string;
  expected?: string;
  found: string[];
}

const CONTAINERS = [
  { key: 'stalwart', label: 'Mail server' },
  { key: 'webmail', label: 'Webmail' },
];
const PORTS = [
  { port: 25, label: 'SMTP' },
  { port: 465, label: 'SMTPS' },
  { port: 587, label: 'Submission' },
  { port: 993, label: 'IMAPS' },
];

function tcpOpen(host: string, port: number, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

@Injectable()
export class MailService {
  private readonly docker = new Docker({ socketPath: '/var/run/docker.sock' });

  constructor(
    private readonly config: ConfigService,
    private readonly network: PlatformNetworkService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private get host() {
    return this.config.get<string>('MAIL_HOST') ?? 'mail.localhost';
  }
  private get webmailHost() {
    return this.config.get<string>('WEBMAIL_HOST') ?? 'webmail.localhost';
  }
  get domain() {
    return this.config.get<string>('MAIL_DOMAIN') ?? this.host.split('.').slice(1).join('.');
  }
  get adminUrl() {
    return `https://${this.host}`;
  }
  get webmailUrl() {
    return `https://${this.webmailHost}`;
  }

  private resolver() {
    const r = new dnsp.Resolver({ timeout: 4000, tries: 2 });
    r.setServers(['8.8.8.8', '1.1.1.1']);
    return r;
  }

  private async containers() {
    return Promise.all(
      CONTAINERS.map(async (c) => {
        try {
          const ctr = this.docker.getContainer(c.key);
          const info = await ctr.inspect();
          let memoryBytes: number | null = null;
          if (info.State.Running) {
            const st = (await ctr.stats({ stream: false })) as { memory_stats?: { usage?: number; stats?: { inactive_file?: number } } };
            const m = st.memory_stats;
            if (m?.usage) memoryBytes = m.usage - (m.stats?.inactive_file ?? 0);
          }
          return {
            ...c,
            running: !!info.State.Running,
            health: info.State.Health?.Status ?? null,
            startedAt: info.State.StartedAt,
            image: info.Config.Image,
            memoryBytes,
          };
        } catch {
          return { ...c, running: false, health: null, startedAt: null, image: null, memoryBytes: null };
        }
      }),
    );
  }

  private async dnsChecks(publicIp: string | null): Promise<MailCheck[]> {
    const r = this.resolver();
    const txt = (name: string) =>
      r.resolveTxt(name).then((rows) => rows.map((p) => p.join('')), () => [] as string[]);
    const d = this.domain;
    const host = this.host;
    const selector = this.config.get<string>('MAIL_DKIM_SELECTOR');
    const dkimRecord = this.config.get<string>('MAIL_DKIM_RECORD');
    const [mx, a, rootTxt, hostTxt, dmarc, dkim, ptr] = await Promise.all([
      r.resolveMx(d).then((rows) => rows.map((m) => `${m.priority} ${m.exchange}`), () => [] as string[]),
      r.resolve4(host).catch(() => [] as string[]),
      txt(d),
      txt(host),
      txt(`_dmarc.${d}`),
      selector ? txt(`${selector}._domainkey.${d}`) : Promise.resolve([] as string[]),
      publicIp ? r.reverse(publicIp).catch(() => [] as string[]) : Promise.resolve([] as string[]),
    ]);
    const lc = (s: string) => s.toLowerCase().replace(/\.$/, '');
    const spfRoot = rootTxt.filter((t) => t.toLowerCase().startsWith('v=spf1'));
    const spfHost = hostTxt.filter((t) => t.toLowerCase().startsWith('v=spf1'));
    return [
      { key: 'a', label: 'Mail host', type: 'A', name: host, expected: publicIp ?? undefined, found: a, ok: !!publicIp && a.includes(publicIp) },
      { key: 'mx', label: 'MX', type: 'MX', name: d, expected: `10 ${host}`, found: mx, ok: mx.some((m) => lc(m).endsWith(` ${lc(host)}`)) },
      { key: 'spf', label: 'SPF', type: 'TXT', name: d, expected: 'v=spf1 mx ~all', found: spfRoot, ok: spfRoot.length === 1 },
      { key: 'spf-host', label: 'SPF (mail host)', type: 'TXT', name: host, expected: 'v=spf1 a ~all', found: spfHost, ok: spfHost.length === 1 },
      {
        key: 'dkim',
        label: 'DKIM',
        type: 'TXT',
        name: selector ? `${selector}._domainkey.${d}` : undefined,
        expected: dkimRecord,
        found: dkim,
        ok: dkim.some((t) => t.includes('v=DKIM1')) && (!dkimRecord || dkim.some((t) => t.replace(/\s/g, '') === dkimRecord.replace(/\s/g, ''))),
      },
      { key: 'dmarc', label: 'DMARC', type: 'TXT', name: `_dmarc.${d}`, expected: 'v=DMARC1; p=quarantine', found: dmarc, ok: dmarc.some((t) => t.startsWith('v=DMARC1')) },
      { key: 'ptr', label: 'Reverse DNS', type: 'PTR', name: publicIp ?? undefined, expected: host, found: ptr, ok: ptr.some((p) => lc(p) === lc(host)) },
    ];
  }

  async status() {
    const publicIp = (await this.network.get()).ipv4 ?? null;
    const [containers, dns, local, outside] = await Promise.all([
      this.containers(),
      this.dnsChecks(publicIp),
      Promise.all(PORTS.map((p) => tcpOpen('stalwart', p.port))),
      Promise.all(PORTS.map((p) => (publicIp ? tcpOpen(publicIp, p.port) : Promise.resolve(false)))),
    ]);
    return {
      domain: this.domain,
      host: this.host,
      adminUrl: this.adminUrl,
      webmailUrl: this.webmailUrl,
      publicIp,
      containers,
      ports: PORTS.map((p, i) => ({ ...p, listening: local[i], public: outside[i] })),
      dns,
    };
  }

  /** Change one of the platform mail passwords (applied and checked by the host agent). */
  async setPassword(actorId: string, target: MailPasswordTarget, password: string) {
    const base = process.env.BENCH_AGENT_URL;
    const token = process.env.BENCH_AGENT_TOKEN;
    if (!base || !token) {
      throw new ServiceUnavailableException({ code: 'AGENT_NOT_CONFIGURED', message: 'The host agent is not configured' });
    }
    let res: Response;
    try {
      res = await fetch(`${base.replace(/\/$/, '')}/mail/password`, {
        method: 'POST',
        headers: { 'X-Agent-Token': token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target, password }),
        signal: AbortSignal.timeout(150_000),
      });
    } catch (err) {
      throw new BadGatewayException({
        code: 'AGENT_UNREACHABLE',
        message: `Could not reach the host agent: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      throw new HttpException({ code: 'MAIL_PASSWORD_FAILED', message: data.error ?? `Host agent error ${res.status}` }, res.status);
    }
    await this.audit.log({ actorUserId: actorId, action: 'mail.password', target, metadata: { target } });
    return { ok: true };
  }

  /** For a company with the Mail add-on on. */
  async forMember(orgId: string) {
    const on = await this.prisma.orgAddon.findUnique({
      where: { organizationId_addon: { organizationId: orgId, addon: MAIL_ADDON } },
    });
    if (!on?.enabled) throw new ForbiddenException({ code: 'ADDON_DISABLED', message: 'Mail is not enabled for this company' });
    const h = this.host;
    return {
      domain: this.domain,
      webmailUrl: this.webmailUrl,
      accountUrl: `${this.adminUrl}/account`,
      settings: [
        { label: 'Incoming (IMAP)', host: h, port: 993, security: 'SSL/TLS' },
        { label: 'Outgoing (SMTP)', host: h, port: 465, security: 'SSL/TLS' },
        { label: 'Outgoing (SMTP)', host: h, port: 587, security: 'STARTTLS' },
        { label: 'Calendar (CalDAV)', host: `https://${h}/dav/cal`, port: 443, security: 'HTTPS' },
        { label: 'Contacts (CardDAV)', host: `https://${h}/dav/card`, port: 443, security: 'HTTPS' },
      ],
    };
  }
}
