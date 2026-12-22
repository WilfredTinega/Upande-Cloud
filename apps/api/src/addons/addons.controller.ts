import { Body, Controller, Get, Param, Put, UseGuards } from '@nestjs/common';
import { IsBoolean } from 'class-validator';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AgentOrJwtGuard } from '../auth/agent-or-jwt.guard';
import { RolesGuard } from '../common/roles.guard';
import { Roles } from '../common/roles.decorator';
import { CurrentUser } from '../common/current-user.decorator';
import { AddonsService } from './addons.service';

interface AuthUser {
  id: string;
  organizationId: string;
}

class SetAddonDto {
  @IsBoolean()
  enabled: boolean;
}

// Admin panel: turn add-ons on/off per organization.
@Controller('admin/organizations/:orgId/addons')
@UseGuards(AgentOrJwtGuard, RolesGuard)
@Roles('admin', 'superadmin')
export class AdminAddonsController {
  constructor(private readonly addons: AddonsService) {}

  @Get()
  list(@Param('orgId') orgId: string) {
    return this.addons.listForOrg(orgId);
  }

  @Put(':addon')
  set(
    @CurrentUser() user: AuthUser,
    @Param('orgId') orgId: string,
    @Param('addon') addon: string,
    @Body() dto: SetAddonDto,
  ) {
    return this.addons.setEnabled(user.id, orgId, addon, dto.enabled);
  }
}

// Dashboard: the signed-in member's organization's add-ons.
@Controller('addons')
@UseGuards(JwtAuthGuard)
export class AddonsController {
  constructor(private readonly addons: AddonsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.addons.enabledForMember(user.organizationId);
  }

  @Get('nodered-admin/login')
  noderedAdminLogin(@CurrentUser() user: AuthUser) {
    return this.addons.noderedAdminLogin(user.id, user.organizationId);
  }
}
