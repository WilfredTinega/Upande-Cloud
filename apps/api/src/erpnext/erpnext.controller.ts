import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { ErpnextService } from './erpnext.service';

interface AuthUser {
  id: string;
  role: string;
  organizationId: string;
}

// Dashboard → ERPNext: the Frappe benches on the platform's host.
@Controller('erpnext')
@UseGuards(JwtAuthGuard)
export class ErpnextController {
  constructor(private readonly erpnext: ErpnextService) {}

  @Get('benches')
  async benches(@CurrentUser() user: AuthUser, @Query('fresh') fresh?: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.benches(fresh === '1');
  }

  @Get('benches/:bench')
  async bench(@CurrentUser() user: AuthUser, @Param('bench') bench: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.bench(bench);
  }

  @Get('benches/:bench/sites/:site')
  async site(@CurrentUser() user: AuthUser, @Param('bench') bench: string, @Param('site') site: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.siteApps(bench, site);
  }

  @Get('resources')
  async resources(@CurrentUser() user: AuthUser) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.resources();
  }

  @Post('benches/:bench/apps/:app/fetch')
  async fetchApp(@CurrentUser() user: AuthUser, @Param('bench') bench: string, @Param('app') app: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.fetchApp(bench, app);
  }

  @Get('benches/:bench/sites/:site/domains')
  async siteDomains(@CurrentUser() user: AuthUser, @Param('bench') bench: string, @Param('site') site: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.siteDomains(bench, site);
  }

  @Get('benches/:bench/sites/:site/backups')
  async backups(@CurrentUser() user: AuthUser, @Param('bench') bench: string, @Param('site') site: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.siteBackups(bench, site);
  }

  @Post('benches/:bench/sites/:site/login')
  async siteLogin(@CurrentUser() user: AuthUser, @Param('bench') bench: string, @Param('site') site: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.siteLogin(user, bench, site);
  }

  @Post('benches/:bench/actions/:action')
  async action(
    @CurrentUser() user: AuthUser,
    @Param('bench') bench: string,
    @Param('action') action: string,
    @Body() body: Record<string, unknown>,
  ) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.action(user, bench, action, body ?? {});
  }

  @Get('branches')
  async branches(@CurrentUser() user: AuthUser, @Query('url') url = '') {
    await this.erpnext.assertAccess(user);
    return this.erpnext.branches(url);
  }

  @Get('jobs')
  async jobs(@CurrentUser() user: AuthUser) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.jobs();
  }

  @Post('jobs/:id/cancel')
  async cancelJob(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.cancelJob(user, id);
  }

  @Get('jobs/:id')
  async job(@CurrentUser() user: AuthUser, @Param('id') id: string, @Query('after') after?: string) {
    await this.erpnext.assertAccess(user);
    return this.erpnext.job(id, Number(after ?? 0) || 0);
  }
}
