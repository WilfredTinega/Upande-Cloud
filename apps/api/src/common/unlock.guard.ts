import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Request } from 'express';

// Sections that hold secrets (an app's env vars) need the account password
// re-entered recently: POST /auth/unlock returns a 15-minute token that the
// dashboard sends as X-Unlock-Token. Runs after JwtAuthGuard (req.user set).
export const UNLOCK_HEADER = 'x-unlock-token';

@Injectable()
export class UnlockGuard implements CanActivate {
  constructor(private readonly jwt: JwtService) {}

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request & { user?: { id: string } }>();
    const token = req.headers[UNLOCK_HEADER];
    const fail = () => {
      throw new ForbiddenException({ code: 'UNLOCK_REQUIRED', message: 'Enter your password to view this section' });
    };
    if (typeof token !== 'string' || !token || !req.user) return fail();
    try {
      const payload = this.jwt.verify<{ sub: string; typ?: string }>(token);
      if (payload.typ !== 'unlock' || payload.sub !== req.user.id) return fail();
    } catch {
      return fail();
    }
    return true;
  }
}
