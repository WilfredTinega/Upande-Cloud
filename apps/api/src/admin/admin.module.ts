import { Module } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';
import { AiService } from './ai.service';
import { OpsService } from './ops.service';
import { DockerCleanupService } from './docker-cleanup.service';
import { DeployModule } from '../deploy/deploy.module';
import { AuthModule } from '../auth/auth.module';
import { AuditService } from '../common/audit.service';
import { NotificationsModule } from '../notifications/notifications.module';
import { DnsModule } from '../dns/dns.module';
import { GithubConfigModule } from '../github/github-config.module';

@Module({
  imports: [DeployModule, AuthModule, NotificationsModule, DnsModule, GithubConfigModule],
  controllers: [AdminController],
  providers: [
    AdminService,
    AiService,
    AuditService,
    OpsService,
    DockerCleanupService,
  ],
})
export class AdminModule {}
