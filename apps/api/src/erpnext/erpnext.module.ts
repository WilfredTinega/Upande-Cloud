import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AuditService } from '../common/audit.service';
import { ErpnextController } from './erpnext.controller';
import { ErpnextService } from './erpnext.service';

@Module({
  imports: [AuthModule],
  controllers: [ErpnextController],
  providers: [ErpnextService, AuditService],
})
export class ErpnextModule {}
