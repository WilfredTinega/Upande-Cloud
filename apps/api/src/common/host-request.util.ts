import * as http from 'http';
import * as https from 'https';

// One HTTP request to `origin` addressed to a virtual host. Node's fetch()
// silently drops a Host header, so a request sent to Traefik by its address
// (e.g. http://traefik) never named the app and Traefik answered 404. The
// http/https modules send the header as given.
export interface HostResponse {
  status: number;
  setCookies: string[];
  text: string;
}

export function hostRequest(
  origin: string,
  pathname: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
): Promise<HostResponse> {
  const url = new URL(pathname, origin);
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request(
      url,
      {
        method: opts.method ?? 'GET',
        headers: {
          ...(opts.headers ?? {}),
          ...(opts.body !== undefined ? { 'Content-Length': String(Buffer.byteLength(opts.body)) } : {}),
        },
        // The Host header names the app; TLS (if any) must still verify it.
        servername: opts.headers?.Host?.split(':')[0],
        timeout: opts.timeoutMs ?? 10_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            setCookies: res.headers['set-cookie'] ?? [],
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}
