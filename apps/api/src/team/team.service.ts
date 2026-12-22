import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { AuditService } from '../common/audit.service';
import { AddMemberDto, UpdateMemberDto } from './dto/team.dto';
import { LiveEventsService } from '../live/live-events.service';

export interface TeamActor {
  id: string;
  organizationId: string;
}

const MEMBER_SELECT = {
  id: true,
  username: true,
  email: true,
  role: true,
  orgRole: true,
  status: true,
  createdAt: true,
} as const;

// An organization's owners and admins manage its users: add, change role,
// suspend / reactivate, and approve people waiting to join.
@Injectable()
export class TeamService {
  constructor(
    private readonly live: LiveEventsService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  // Owners/admins of the org, plus platform admins acting in it.
  private async requireManager(actor: TeamActor) {
    const me = await this.prisma.user.findUnique({
      where: { id: actor.id },
      select: { orgRole: true, role: true, status: true },
    });
    const manages = !!me && me.status === 'active' && (me.orgRole === 'owner' || me.orgRole === 'admin' || me.role === 'superadmin');
    if (!me || !manages) {
      throw new ForbiddenException({
        code: 'TEAM_FORBIDDEN',
        message: "Only the company's owners and admins can manage its users.",
      });
    }
    return me;
  }

  private async memberOf(actor: TeamActor, memberId: string) {
    const member = await this.prisma.user.findFirst({
      where: { id: memberId, organizationId: actor.organizationId },
    });
    if (!member) throw new NotFoundException({ code: 'NOT_FOUND', message: 'User not found' });
    if (member.id === actor.id) {
      throw new BadRequestException({ code: 'SELF', message: 'You cannot change your own account here.' });
    }
    if (member.orgRole === 'owner' || member.role === 'superadmin') {
      throw new ForbiddenException({ code: 'OWNER', message: "The company's owner can't be changed here." });
    }
    return member;
  }

  async list(actor: TeamActor) {
    const me = await this.requireManager(actor);
    const members = await this.prisma.user.findMany({
      where: { organizationId: actor.organizationId },
      select: MEMBER_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    return { members, myOrgRole: me.orgRole };
  }

  async add(actor: TeamActor, dto: AddMemberDto) {
    await this.requireManager(actor);
    const org = await this.prisma.organization.findUnique({
      where: { id: actor.organizationId },
      select: { status: true },
    });
    if (org?.status !== 'active') {
      throw new ForbiddenException({ code: 'ORG_NOT_ACTIVE', message: 'This company is not active.' });
    }
    const email = dto.email.trim().toLowerCase();
    if (await this.prisma.user.findUnique({ where: { email } })) {
      throw new ConflictException({ code: 'CONFLICT', message: 'Email already in use' });
    }
    if (await this.prisma.user.findUnique({ where: { username: dto.username } })) {
      throw new ConflictException({ code: 'CONFLICT', message: 'Username already taken' });
    }
    // Added by the organization's own admin, so no platform approval needed.
    const member = await this.prisma.user.create({
      data: {
        organizationId: actor.organizationId,
        username: dto.username,
        email,
        passwordHash: await bcrypt.hash(dto.password, 10),
        role: 'user',
        orgRole: dto.orgRole ?? 'member',
        status: 'active',
        mustChangePassword: true,
      },
      select: MEMBER_SELECT,
    });
    await this.audit.log({
      actorUserId: actor.id,
      action: 'team.add',
      target: member.id,
      metadata: { username: member.username, orgRole: member.orgRole },
    });
    this.live.publish({ topic: 'team', organizationId: actor.organizationId }, { topic: 'users', admins: true });
    return { member };
  }

  async update(actor: TeamActor, memberId: string, dto: UpdateMemberDto) {
    await this.requireManager(actor);
    const member = await this.memberOf(actor, memberId);
    if (dto.status && member.status === 'pending') {
      throw new BadRequestException({ code: 'PENDING', message: 'Approve this person first.' });
    }
    const updated = await this.prisma.user.update({
      where: { id: member.id },
      data: {
        ...(dto.orgRole ? { orgRole: dto.orgRole } : {}),
        ...(dto.status ? { status: dto.status } : {}),
        // Suspending signs them out everywhere.
        ...(dto.status === 'suspended' ? { tokenVersion: { increment: 1 } } : {}),
      },
      select: MEMBER_SELECT,
    });
    await this.audit.log({
      actorUserId: actor.id,
      action: 'team.update',
      target: member.id,
      metadata: { ...dto },
    });
    this.live.publish({ topic: 'team', organizationId: actor.organizationId }, { topic: 'users', admins: true });
    return { member: updated };
  }

  // Someone asked to join this (already approved) organization.
  async approve(actor: TeamActor, memberId: string) {
    await this.requireManager(actor);
    const member = await this.memberOf(actor, memberId);
    if (member.status !== 'pending') {
      throw new ConflictException({ code: 'NOT_PENDING', message: 'This person is not waiting for approval.' });
    }
    const org = await this.prisma.organization.findUnique({
      where: { id: actor.organizationId },
      select: { status: true },
    });
    if (org?.status !== 'active') {
      throw new ForbiddenException({ code: 'ORG_NOT_ACTIVE', message: 'This company is not active yet.' });
    }
    const updated = await this.prisma.user.update({
      where: { id: member.id },
      data: { status: 'active' },
      select: MEMBER_SELECT,
    });
    await this.audit.log({ actorUserId: actor.id, action: 'team.approve', target: member.id });
    this.live.publish({ topic: 'team', organizationId: actor.organizationId }, { topic: 'users', admins: true });
    return { member: updated };
  }
}
