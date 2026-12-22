import { Module } from '@nestjs/common';
import { DeployModule } from '../deploy/deploy.module';
import { AuthModule } from '../auth/auth.module';
import { AuditService } from '../common/audit.service';
import { AddonsService } from './addons.service';
import { AddonsController, AdminAddonsController } from './addons.controller';

@Module({
  imports: [DeployModule, AuthModule],
  controllers: [AddonsController, AdminAddonsController],
  providers: [AddonsService, AuditService],
  exports: [AddonsService],
})
export class AddonsModule {}
