import {
  Injectable,
  ConflictException,
  UnauthorizedException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { UserPurgeService } from '../common/user-purge.service';
import { MailService } from './mail.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';
import { slugify } from '../common/slug.util';
import { DEFAULT_ORG_QUOTA } from '../common/org-defaults';
import { assertApproved } from '../common/approval.util';
import { LiveEventsService } from '../live/live-events.service';

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function safeUser(user: {
  id: string;
  username: string;
  email: string;
  role: string;
  orgRole?: string;
  status: string;
  organizationId: string;
  mustChangePassword: boolean;
  theme?: string | null;
  createdAt: Date;
}) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    orgRole: user.orgRole ?? 'member',
    status: user.status,
    organizationId: user.organizationId,
    mustChangePassword: user.mustChangePassword,
    theme: user.theme ?? null,
    createdAt: user.createdAt,
  };
}

@Injectable()
export class AuthService {
  constructor(
    private readonly live: LiveEventsService,
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly mailService: MailService,
    private readonly config: ConfigService,
    private readonly userPurge: UserPurgeService,
  ) {}

  /**
   * Self-service account deletion. Requires the current password to confirm,
   * then permanently removes the account and everything it owns. The platform
   * superadmin is a CLI-managed account and cannot self-delete through the API.
   */
  async deleteAccount(userId: string, dto: DeleteAccountDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Account not found' });
    }

    if (user.role === 'superadmin') {
      throw new ForbiddenException({
        code: 'SUPERADMIN_LOCKED',
        message: 'The superadmin account is managed from the CLI and cannot be deleted here.',
      });
    }

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Password is incorrect' });
    }

    await this.userPurge.purge(userId);
    return { message: 'Your account and all associated data have been deleted.' };
  }

  /**
   * Begin password reset. Always returns a generic result (never reveals whether
   * the email exists). When the user exists, a one-time token (valid 1h) is
   * created; the link is emailed if SMTP is configured, otherwise the token is
   * returned in the response for local/dev use.
   */
  async forgotPassword(dto: ForgotPasswordDto) {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });

    const generic = { message: 'If that account exists, a reset link has been sent.' };

    // The superadmin's password is CLI-managed: never issue a reset for it
    // (a changed email would otherwise let someone take the account over).
    if (!user || user.role === 'superadmin') {
      return generic;
    }

    // Invalidate any prior unused tokens for this user, then mint a fresh one.
    await this.prisma.passwordResetToken.deleteMany({
      where: { userId: user.id, usedAt: null },
    });

    const token = crypto.randomBytes(32).toString('hex');
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS),
      },
    });

    const base = this.config.get<string>('DASHBOARD_URL') ?? 'http://localhost:5173';
    const resetUrl = `${base.replace(/\/$/, '')}/reset-password?token=${token}`;
    await this.mailService.sendPasswordReset(email, resetUrl);

    // In dev (no SMTP), hand the link back so the flow is usable without email.
    // Never in production: there it would let anyone reset any account.
    if (!this.mailService.enabled && process.env.NODE_ENV !== 'production') {
      return { ...generic, devResetToken: token, devResetUrl: resetUrl };
    }
    return generic;
  }

  /** Complete password reset using a valid, unexpired, unused token. */
  async resetPassword(dto: ResetPasswordDto) {
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash: hashToken(dto.token) },
    });

    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw new BadRequestException({
        code: 'INVALID_TOKEN',
        message: 'This reset link is invalid or has expired. Request a new one.',
      });
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: record.userId },
        // Reset → sign out every existing session.
        data: { passwordHash, mustChangePassword: false, tokenVersion: { increment: 1 } },
      }),
      this.prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      // Drop any other outstanding tokens for this user.
      this.prisma.passwordResetToken.deleteMany({
        where: { userId: record.userId, usedAt: null },
      }),
    ]);

    return { message: 'Password updated. You can now sign in with your new password.' };
  }

  async findCompanies(q: string) {
    const term = q.trim().slice(0, 80);
    if (term.length < 2) return { companies: [] };
    const companies = await this.prisma.organization.findMany({
      where: {
        status: 'active',
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { slug: { contains: slugify(term) || term, mode: 'insensitive' } },
        ],
      },
      select: { name: true, slug: true },
      orderBy: { name: 'asc' },
      take: 5,
    });
    return { companies };
  }

  // Sign-up: join an existing organization, or create a new one. Both the new
  // account and a new organization start "pending": no sign-in (so no deploys)
  // until a platform admin approves them.
  async register(dto: RegisterDto) {
    const emailTaken = await this.prisma.user.findUnique({ where: { email: dto.email } });
    if (emailTaken) {
      throw new ConflictException({ code: 'CONFLICT', message: 'Email already in use' });
    }
    const firstName = dto.firstName.trim();
    const lastName = dto.lastName?.trim() || null;
    if (!firstName) {
      throw new BadRequestException({ code: 'FIRST_NAME', message: 'Enter your first name.' });
    }
    const username = await this.usernameFromName(firstName, lastName);

    let organizationId: string;
    let newOrganization: { id: string; name: string } | null = null;
    if (dto.organizationName?.trim()) {
      const name = dto.organizationName.trim();
      const slug = slugify(name);
      if (!slug) {
        throw new BadRequestException({
          code: 'INVALID_SLUG',
          message: 'Use letters or numbers in the company name.',
        });
      }
      if (await this.prisma.organization.findUnique({ where: { slug } })) {
        throw new ConflictException({
          code: 'ORG_EXISTS',
          message: 'A company with that name already exists. Join it instead, or pick another name.',
        });
      }
      const org = await this.prisma.organization.create({
        data: { name, slug, plan: 'free', status: 'pending', quota: { create: DEFAULT_ORG_QUOTA } },
      });
      organizationId = org.id;
      newOrganization = { id: org.id, name: org.name };
    } else {
      const organization = await this.prisma.organization.findUnique({
        where: { slug: slugify(dto.organizationSlug ?? '') },
      });
      if (!organization) {
        throw new BadRequestException({
          code: 'ORG_NOT_FOUND',
          message: 'No company with that slug. Check the slug or ask your admin to create it.',
        });
      }
      if (organization.status === 'suspended') {
        throw new ForbiddenException({
          code: 'ORG_SUSPENDED',
          message: 'This company is suspended and cannot accept new members.',
        });
      }
      organizationId = organization.id;
    }

    // Web registration always creates a regular user. The platform superadmin is
    // created only from the CLI (see scripts/create-superadmin.ts) and its role
    // cannot be granted or changed through the UI/admin API.
    const passwordHash = await bcrypt.hash(dto.password, 10);
    const user = await this.prisma.user.create({
      data: {
        organizationId,
        username,
        firstName,
        lastName,
        email: dto.email,
        passwordHash,
        role: 'user',
        // Whoever signs up a new organization runs it.
        orgRole: newOrganization ? 'owner' : 'member',
        status: 'pending',
      },
    });

    await this.notifyAdminsOfSignup(
      newOrganization
        ? `${[firstName, lastName].filter(Boolean).join(' ')} (${user.email}) signed up with a new company "${newOrganization.name}" — waiting for approval`
        : `${[firstName, lastName].filter(Boolean).join(' ')} (${user.email}) asked to join a company — waiting for approval`,
      { userId: user.id, organizationId, newOrganization: !!newOrganization },
    );

    this.live.publish({ topic: 'users', admins: true }, { topic: 'companies', admins: true }, { topic: 'team', organizationId });
    return {
      pending: true,
      message: 'Thanks for signing up. An administrator will review your account; you can sign in once it is approved.',
    };
  }

  // "Jane" + "Doe" → "jane-doe" (then "jane-doe-2", …). 3–30 chars of
  // lowercase letters, digits and hyphens, like every username.
  private async usernameFromName(first: string, last: string | null): Promise<string> {
    let base = `${first} ${last ?? ''}`
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 26)
      .replace(/-+$/g, '');
    if (base.length < 3) base = `${base || 'user'}-${crypto.randomBytes(2).toString('hex')}`.slice(0, 26);
    for (let n = 1; n < 1000; n++) {
      const candidate = n === 1 ? base : `${base}-${n}`;
      if (!(await this.prisma.user.findUnique({ where: { username: candidate }, select: { id: true } }))) {
        return candidate;
      }
    }
    return `${base.slice(0, 21)}-${crypto.randomBytes(4).toString('hex')}`;
  }

  // Bell notice for every platform admin. Best-effort: sign-up never fails on it.
  private async notifyAdminsOfSignup(message: string, metadata: Record<string, unknown>) {
    try {
      const admins = await this.prisma.user.findMany({
        where: { role: { in: ['admin', 'superadmin'] }, status: 'active' },
        select: { id: true, organizationId: true },
      });
      if (admins.length) {
        await this.prisma.notification.createMany({
          data: admins.map((a) => ({
            userId: a.id,
            organizationId: a.organizationId,
            type: 'signup_pending' as const,
            message,
            metadata: metadata as Prisma.InputJsonValue,
          })),
        });
      }
    } catch {
      // ignore
    }
  }

  async login(dto: LoginDto) {
    // The identifier may be an email address or a username. Normalise and try
    // both so the default admin can sign in as "administrator" or by email.
    const identifier = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findFirst({
      where: { OR: [{ email: identifier }, { username: identifier }] },
    });
    if (!user) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Invalid credentials' });
    }

    if (user.status === 'suspended') {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Account suspended' });
    }
    await assertApproved(this.prisma, user);

    const token = this.jwtService.sign({
      sub: user.id,
      email: user.email,
      role: user.role,
      orgId: user.organizationId,
      tv: user.tokenVersion,
    });

    return { token, user: safeUser(user) };
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        email: true,
        role: true,
        orgRole: true,
        status: true,
        organizationId: true,
        mustChangePassword: true,
        theme: true,
        createdAt: true,
      },
    });
    return { user };
  }

  /** 60-second ticket for SSE URLs (see JwtStrategy: GET streams only). */
  async streamTicket(user: {
    id: string;
    email: string;
    role: string;
    organizationId: string;
    imp?: { by: string; email: string };
  }) {
    const rec = await this.prisma.user.findUnique({ where: { id: user.id }, select: { tokenVersion: true } });
    const ticket = this.jwtService.sign(
      {
        sub: user.id,
        email: user.email,
        role: user.role,
        orgId: user.organizationId,
        tv: rec?.tokenVersion ?? 0,
        typ: 'stream',
        ...(user.imp ? { imp: user.imp } : {}),
      },
      { expiresIn: '60s' },
    );
    return { ticket, expiresIn: 60 };
  }

  /**
   * Re-check the account password and hand out a 15-minute unlock token for
   * sections that hold secrets (UnlockGuard). While impersonating, the admin's
   * own password is the one asked for.
   */
  async unlock(user: { id: string; imp?: { by: string; email: string } }, password: string) {
    const checkId = user.imp?.by ?? user.id;
    const rec = await this.prisma.user.findUnique({ where: { id: checkId }, select: { passwordHash: true } });
    if (!rec || !(await bcrypt.compare(password, rec.passwordHash))) {
      // 403, not 401: a mistyped password must not sign the dashboard out.
      throw new ForbiddenException({ code: 'WRONG_PASSWORD', message: 'Password is incorrect' });
    }
    const unlockToken = this.jwtService.sign({ sub: user.id, typ: 'unlock' }, { expiresIn: '15m' });
    return { unlockToken, expiresIn: 15 * 60 };
  }

  /** Save the signed-in user's UI preferences (currently just the theme). */
  async updatePreferences(userId: string, dto: UpdatePreferencesDto) {
    await this.prisma.user.update({ where: { id: userId }, data: { theme: dto.theme } });
    return { theme: dto.theme };
  }

  /**
   * Self-service password change for the signed-in user. Used both for the
   * forced first-login change (default admin) and any voluntary change. Requires
   * the current password, enforces the 8-char minimum on the new one, and clears
   * the mustChangePassword flag.
   */
  async changePassword(userId: string, dto: ChangePasswordDto) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new UnauthorizedException({ code: 'UNAUTHORIZED', message: 'Account not found' });
    }

    const valid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException({
        code: 'UNAUTHORIZED',
        message: 'Current password is incorrect',
      });
    }

    if (await bcrypt.compare(dto.newPassword, user.passwordHash)) {
      throw new BadRequestException({
        code: 'SAME_PASSWORD',
        message: 'The new password must be different from the current one.',
      });
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 10);
    // Bump the session generation: every other session (older JWTs) ends.
    const updated = await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash, mustChangePassword: false, tokenVersion: { increment: 1 } },
    });

    // Mint a fresh token so the client keeps a valid session after the change.
    const token = this.jwtService.sign({
      sub: updated.id,
      email: updated.email,
      role: updated.role,
      orgId: updated.organizationId,
      tv: updated.tokenVersion,
    });

    return { token, user: safeUser(updated) };
  }
}
