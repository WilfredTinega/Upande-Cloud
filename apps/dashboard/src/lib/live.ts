import { streamUrl } from "./api";

// One shared live connection per tab (GET /v1/live/stream). The API pushes a
// "topic changed" signal (published through Redis) and every page listening
// to that topic reloads its data at once. Reconnects with backoff.
export type LiveTopic = "addons" | "team" | "users" | "companies";

const listeners = new Map<LiveTopic, Set<() => void>>();
let source: EventSource | null = null;
let connecting = false;
let retryMs = 1000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
// Set once a connection has dropped: the next open replays every listener,
// since signals sent while disconnected were missed (e.g. Docker starting a
// container changes the network and the browser cuts open connections).
let missed = false;

function total() {
  let n = 0;
  listeners.forEach((s) => (n += s.size));
  return n;
}

async function connect() {
  if (source || connecting || total() === 0) return;
  connecting = true;
  try {
    const es = new EventSource(await streamUrl("/v1/live/stream"));
    source = es;
    es.onopen = () => {
      retryMs = 1000;
      if (missed) {
        missed = false;
        const all = new Set<() => void>();
        listeners.forEach((set) => set.forEach((fn) => all.add(fn)));
        all.forEach((fn) => fn());
      }
    };
    es.onmessage = (e) => {
      try {
        const { topic } = JSON.parse(e.data) as { topic?: LiveTopic | "ping" };
        if (topic && topic !== "ping") listeners.get(topic)?.forEach((fn) => fn());
      } catch {
        // ignore
      }
    };
    es.onerror = () => {
      missed = true;
      es.close();
      if (source === es) source = null;
      scheduleReconnect();
    };
  } catch {
    missed = true;
    scheduleReconnect();
  } finally {
    connecting = false;
  }
}

function scheduleReconnect() {
  if (retryTimer || total() === 0) return;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void connect();
  }, retryMs);
  retryMs = Math.min(retryMs * 2, 30_000);
}

/** Call `fn` whenever one of `topics` changes. Returns an unsubscribe. */
export function onLive(topics: LiveTopic[], fn: () => void): () => void {
  for (const t of topics) {
    if (!listeners.has(t)) listeners.set(t, new Set());
    listeners.get(t)!.add(fn);
  }
  void connect();
  return () => {
    for (const t of topics) listeners.get(t)?.delete(fn);
    if (total() === 0) {
      source?.close();
      source = null;
    }
  };
}
