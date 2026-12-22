import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ConfigModule } from '@nestjs/config';
import { CommonModule } from './common/common.module';
import { RequestContextInterceptor } from './common/request-context.interceptor';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './auth/auth.module';
import { AppsModule } from './apps/apps.module';
import { AdminModule } from './admin/admin.module';
import { DeployModule } from './deploy/deploy.module';
import { GithubModule } from './github/github.module';
import { NotificationsModule } from './notifications/notifications.module';
import { DnsModule } from './dns/dns.module';
import { SupportModule } from './support/support.module';
import { UptimeModule } from './uptime/uptime.module';
import { AddonsModule } from './addons/addons.module';
import { MailModule } from './mail/mail.module';
import { ErpnextModule } from './erpnext/erpnext.module';
import { TeamModule } from './team/team.module';
import { LiveModule } from './live/live.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
    }),
    CommonModule,
    PrismaModule,
    AuthModule,
    AppsModule,
    AdminModule,
    DeployModule,
    GithubModule,
    NotificationsModule,
    DnsModule,
    SupportModule,
    UptimeModule,
    AddonsModule,
    MailModule,
    ErpnextModule,
    TeamModule,
    LiveModule,
  ],
  providers: [
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestContextInterceptor,
    },
  ],
})
export class AppModule {}
