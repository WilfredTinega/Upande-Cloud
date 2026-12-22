import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PlatformNetworkModule } from '../dns/platform-network.module';
import { AdminMailController, MailController } from './mail.controller';
import { MailService } from './mail.service';
import { AuditService } from '../common/audit.service';

@Module({
  imports: [AuthModule, PlatformNetworkModule],
  controllers: [AdminMailController, MailController],
  providers: [MailService, AuditService],
})
export class MailModule {}
