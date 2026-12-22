import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { Observable, Subject, filter, interval, map, merge } from 'rxjs';

/**
 * "Something changed" signals pushed to open pages so they reload at once
 * (no manual refresh). Published through Redis pub/sub, so every API process
 * hears every change; each process then streams the relevant ones (SSE) to
 * its connected browsers. Signals carry no data: the page fetches what it
 * shows through the normal API, with the normal permission checks.
 */
export type LiveTopic = 'addons' | 'team' | 'users' | 'companies';

export interface LiveEvent {
  topic: LiveTopic;
  /** The company it concerns: its members hear it. */
  organizationId?: string;
  /** Platform admins hear it (cross-company lists). */
  admins?: boolean;
}

const CHANNEL = 'upande:live';
const HEARTBEAT_MS = 25_000;

@Injectable()
export class LiveEventsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiveEventsService.name);
  private readonly events$ = new Subject<LiveEvent>();
  private pub?: Redis;
  private sub?: Redis;

  constructor(private readonly config: ConfigService) {}

  onModuleInit() {
    const opts = {
      host: this.config.get<string>('REDIS_HOST') ?? 'localhost',
      port: Number(this.config.get<string>('REDIS_PORT') ?? 6379),
      password: this.config.get<string>('REDIS_PASSWORD') || undefined,
      lazyConnect: false,
      maxRetriesPerRequest: null,
    };
    this.pub = new Redis(opts);
    this.sub = new Redis(opts);
    this.pub.on('error', (e) => this.logger.warn(`redis (publish): ${e.message}`));
    this.sub.on('error', (e) => this.logger.warn(`redis (subscribe): ${e.message}`));
    void this.sub.subscribe(CHANNEL).catch((e: Error) => this.logger.warn(`subscribe: ${e.message}`));
    this.sub.on('message', (_channel, raw) => {
      try {
        this.events$.next(JSON.parse(raw) as LiveEvent);
      } catch {
        // ignore malformed
      }
    });
  }

  onModuleDestroy() {
    this.events$.complete();
    this.pub?.disconnect();
    this.sub?.disconnect();
  }

  /** Best-effort: a change must never fail because the signal could not go out. */
  publish(...events: LiveEvent[]): void {
    for (const e of events) {
      if (this.pub?.status === 'ready') {
        void this.pub.publish(CHANNEL, JSON.stringify(e)).catch(() => this.events$.next(e));
      } else {
        this.events$.next(e); // Redis down: at least this process's pages hear it
      }
    }
  }

  /** What one signed-in person may hear: their company's signals; admins also the platform-wide ones. */
  streamFor(user: { organizationId: string; role: string }): Observable<{ data: unknown }> {
    const isAdmin = user.role === 'admin' || user.role === 'superadmin';
    return merge(
      this.events$.pipe(
        filter((e) => e.organizationId === user.organizationId || (isAdmin && !!e.admins)),
        map((e) => ({ data: { topic: e.topic } })),
      ),
      interval(HEARTBEAT_MS).pipe(map(() => ({ data: { topic: 'ping' } }))),
    );
  }
}
