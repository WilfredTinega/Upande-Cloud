import { BadRequestException } from '@nestjs/common';
import { buildAppUrl } from './app-url.util';
import { hostRequest, HostResponse } from './host-request.util';

// Signs in to a deployed app with its stored admin login and returns the
// session id plus the page to land on. Tries Frappe's login API first, then
// the common JSON POST /api/login. Requests go through Traefik (the same way
// the Node-RED token exchange does), addressed by the app's public hostname.
export async function appLoginSession(
  subdomain: string,
  username: string,
  password: string,
): Promise<{ sid: string; landing: string }> {
  const publicUrl = new URL(buildAppUrl(subdomain));
  const origin = (
    process.env.APP_INTERNAL_ORIGIN ?? process.env.NODERED_TRAEFIK_ORIGIN ?? publicUrl.origin
  ).replace(/\/$/, '');
  const headers = {
    Host: publicUrl.host,
    Accept: 'application/json',
    // Apps that guard state changes against CSRF often require this header.
    'X-Requested-With': 'fetch',
    'X-Forwarded-Proto': publicUrl.protocol.replace(':', ''),
  };
  const attempts: Array<{ path: string; landing: string; body: string; type: string; cookie?: string }> = [
    {
      path: '/api/method/login',
      landing: '/app',
      body: new URLSearchParams({ usr: username, pwd: password }).toString(),
      type: 'application/x-www-form-urlencoded',
      cookie: 'sid',
    },
    {
      path: '/api/login',
      landing: '/',
      body: JSON.stringify({ username, email: username, password }),
      type: 'application/json',
    },
  ];

  let lastStatus = 0;
  for (const a of attempts) {
    let res: HostResponse;
    try {
      res = await hostRequest(origin, a.path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': a.type },
        body: a.body,
      });
    } catch (err) {
      throw new BadRequestException({
        code: 'APP_UNREACHABLE',
        message: `Could not reach ${publicUrl.host}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    lastStatus = res.status;
    if (res.status === 404 || res.status === 405) continue; // no such login endpoint
    if (res.status === 401 || res.status === 403) {
      throw new BadRequestException({
        code: 'APP_LOGIN_REJECTED',
        message: `${publicUrl.host} rejected the administrator login for "${username}". Set the admin password again.`,
      });
    }
    if (res.status < 200 || res.status >= 300) continue;
    const cookies = res.setCookies.map((c) => c.split(';')[0]);
    const pick = cookies
      .map((c) => {
        const i = c.indexOf('=');
        return { name: c.slice(0, i).trim(), value: c.slice(i + 1).trim() };
      })
      .filter((c) => c.value && c.value !== 'Guest' && (!a.cookie || c.name === a.cookie));
    if (pick.length) return { sid: decodeURIComponent(pick[0].value), landing: a.landing };
  }
  throw new BadRequestException({
    code: 'APP_LOGIN_UNSUPPORTED',
    message: `${publicUrl.host} has no login this platform can use (last answer: HTTP ${lastStatus || 'none'}).`,
  });
}
