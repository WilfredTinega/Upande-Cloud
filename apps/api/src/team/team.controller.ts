import { Body, Controller, Get, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { TeamActor, TeamService } from './team.service';
import { AddMemberDto, UpdateMemberDto } from './dto/team.dto';

@Controller('team')
@UseGuards(JwtAuthGuard)
export class TeamController {
  constructor(private readonly team: TeamService) {}

  @Get('members')
  list(@CurrentUser() actor: TeamActor) {
    return this.team.list(actor);
  }

  @Post('members')
  add(@CurrentUser() actor: TeamActor, @Body() dto: AddMemberDto) {
    return this.team.add(actor, dto);
  }

  @Patch('members/:id')
  update(@CurrentUser() actor: TeamActor, @Param('id') id: string, @Body() dto: UpdateMemberDto) {
    return this.team.update(actor, id, dto);
  }

  @Post('members/:id/approve')
  approve(@CurrentUser() actor: TeamActor, @Param('id') id: string) {
    return this.team.approve(actor, id);
  }
}
