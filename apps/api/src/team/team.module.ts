import { Module } from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { TeamController } from './team.controller';
import { TeamService } from './team.service';

@Module({
  controllers: [TeamController],
  providers: [TeamService, AuditService],
})
export class TeamModule {}
