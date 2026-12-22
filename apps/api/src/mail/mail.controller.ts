import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { IsIn, IsString, Length, Matches } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AgentOrJwtGuard } from '../auth/agent-or-jwt.guard';
import { RolesGuard } from '../common/roles.guard';
import { Roles } from '../common/roles.decorator';
import { CurrentUser } from '../common/current-user.decorator';
import { MAIL_PASSWORD_TARGETS, MailService, type MailPasswordTarget } from './mail.service';

class SetMailPasswordDto {
  @IsIn(MAIL_PASSWORD_TARGETS)
  target: MailPasswordTarget;

  @IsString()
  @Length(8, 128)
  @Matches(/^[^\r\n\0]+$/)
  password: string;
}

@Controller('admin/mail')
@UseGuards(AgentOrJwtGuard, RolesGuard)
@Roles('admin', 'superadmin')
export class AdminMailController {
  constructor(private readonly mail: MailService) {}

  @Get()
  status() {
    return this.mail.status();
  }

  @Post('password')
  @HttpCode(200)
  @Roles('superadmin')
  setPassword(@CurrentUser() user: { id: string }, @Body() dto: SetMailPasswordDto) {
    return this.mail.setPassword(user.id, dto.target, dto.password);
  }
}

@Controller('mail')
@UseGuards(JwtAuthGuard)
export class MailController {
  constructor(private readonly mail: MailService) {}

  @Get()
  get(@CurrentUser() user: { organizationId: string }) {
    return this.mail.forMember(user.organizationId);
  }
}
