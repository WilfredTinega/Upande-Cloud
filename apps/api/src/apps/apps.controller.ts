import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  UseGuards,
  Req,
  Sse,
  MessageEvent,
  Inject,
  forwardRef,
  UploadedFiles,
  UseInterceptors,
  BadRequestException,
  Query,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { AppsService } from './apps.service';
import { GithubService } from '../github/github.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { AgentOrJwtGuard } from '../auth/agent-or-jwt.guard';
import { DeployTokenGuard } from './deploy-token.guard';
import { RateLimit, RateLimitGuard } from '../common/rate-limit.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { CreateAppDto } from './dto/create-app.dto';
import { UpdateAppDto } from './dto/update-app.dto';
import { DeployDto } from './dto/deploy.dto';
import { CreateTokenDto } from './dto/create-token.dto';
import { AddDomainDto } from './dto/add-domain.dto';
import { SetDomainTargetDto } from './dto/set-domain-target.dto';
import { SetAdminCredentialsDto } from './dto/admin-credentials.dto';
import { ListDeploymentsQueryDto } from './dto/deployments.dto';
import {
  AddNodeRedUserDto,
  UpdateNodeRedUserDto,
} from './dto/nodered-user.dto';
import { Request } from 'express';

interface AuthUser {
  id: string;
  organizationId: string;
  role: string;
}

// Holds uploaded files in memory like multer's memoryStorage, but releases them
// asynchronously. Multer frees already-received files one by one through
// nested callbacks when a request fails part way (too many files, a file too
// large); memoryStorage's synchronous callback turns that into recursion
// thousands of frames deep, and a big folder overflowed the stack and took the
// whole API down. Deferring each step keeps the stack flat, so the client
// gets a normal 400/413 instead of a dropped connection.
const uploadStorage = {
  _handleFile(
    _req: unknown,
    file: { stream: NodeJS.ReadableStream },
    cb: (err: Error | null, info?: { buffer: Buffer; size: number }) => void,
  ) {
    const chunks: Buffer[] = [];
    file.stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    file.stream.on('error', (err: Error) => cb(err));
    file.stream.on('end', () => {
      const buffer = Buffer.concat(chunks);
      cb(null, { buffer, size: buffer.length });
    });
  },
  _removeFile(_req: unknown, file: { buffer?: Buffer }, cb: (err: Error | null) => void) {
    delete file.buffer;
    setImmediate(cb, null);
  },
};

@Controller('apps')
export class AppsController {
  constructor(
    private readonly appsService: AppsService,
    @Inject(forwardRef(() => GithubService))
    private readonly githubService: GithubService,
  ) {}

  @Get()
  @UseGuards(JwtAuthGuard)
  listApps(@CurrentUser() user: AuthUser) {
    return this.appsService.listApps(user.id, user.organizationId);
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  async createApp(@CurrentUser() user: AuthUser, @Body() dto: CreateAppDto) {
    const { app, noderedAdminPassword } = await this.appsService.createApp(
      user.id,
      user.organizationId,
      dto,
    );

    // If the app is wired to a connected GitHub repo, install a push webhook so
    // commits auto-deploy. Best-effort: a webhook failure must not block create.
    if (dto.githubRepoFullName) {
      try {
        const { hookId, secret } = await this.githubService.createWebhook(
          user.id,
          dto.githubRepoFullName,
          app.id,
        );
        const updated = await this.appsService.attachWebhook(
          app.id,
          user.organizationId,
          dto.githubRepoFullName,
          hookId,
          secret,
        );
        return { app: updated, webhook: { installed: true } };
      } catch (err) {
        return {
          app,
          webhook: {
            installed: false,
            error: err instanceof Error ? err.message : 'Webhook install failed',
          },
        };
      }
    }

    // noderedAdminPassword is set only for Node-RED apps — returned once so the
    // dashboard can show the seeded admin credentials.
    return { app, noderedAdminPassword };
  }

  @Get(':id')
  @UseGuards(AgentOrJwtGuard)
  getApp(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.getApp(user.id, user.organizationId, id);
  }

  // Returns what the dashboard needs to log the user into the deployed app as
  // its administrator: a redirect target (for Node-RED it carries a short-lived
  // editor access token). Auth is enforced here via the Bearer token (fetch).
  @Get(':id/admin-login')
  @UseGuards(JwtAuthGuard)
  adminLogin(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.getAdminLogin(user.id, user.organizationId, id);
  }

  // Administrator login of the deployed app (see AppsService.setAdminCredentials).
  @Get(':id/admin-credentials')
  @UseGuards(JwtAuthGuard)
  adminCredentials(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.getAdminCredentials(user.organizationId, id);
  }

  @Put(':id/admin-credentials')
  @UseGuards(JwtAuthGuard)
  setAdminCredentials(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: SetAdminCredentialsDto,
  ) {
    return this.appsService.setAdminCredentials(user.id, user.organizationId, id, dto);
  }

  @Patch(':id')
  @UseGuards(JwtAuthGuard)
  updateApp(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateAppDto,
  ) {
    return this.appsService.updateApp(user.id, user.organizationId, id, dto);
  }

  @Delete(':id')
  @UseGuards(JwtAuthGuard)
  async deleteApp(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    const result = await this.appsService.deleteApp(user.id, user.organizationId, id);

    // Best-effort: remove the GitHub webhook so it stops pinging a dead app.
    if (result.githubRepoFullName && result.githubWebhookId) {
      await this.githubService.deleteWebhook(
        user.id,
        result.githubRepoFullName,
        result.githubWebhookId,
      );
    }

    return { ok: result.ok };
  }

  // Upload a source folder for an upload-type app. The browser sends each file
  // under "files" and a parallel JSON "paths" array (the webkitRelativePath of
  // each file, in the same order) so the server can rebuild the folder tree —
  // multipart only preserves basenames otherwise.
  @Post(':id/upload')
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(
    // The cap sits in limits.files so multer answers "Too many files"; the
    // field's own maxCount would report the vaguer "Unexpected field".
    FilesInterceptor('files', undefined, {
      storage: uploadStorage,
      limits: { files: 5000, fileSize: 100 * 1024 * 1024 },
    }),
  )
  uploadSource(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @UploadedFiles() files: Array<{ originalname: string; buffer: Buffer }>,
    @Body('paths') pathsJson: string,
  ) {
    let paths: string[];
    try {
      paths = JSON.parse(pathsJson ?? '[]');
    } catch {
      throw new BadRequestException({ code: 'BAD_PATHS', message: 'Invalid paths field' });
    }
    const items = (files ?? []).map((f, i) => ({
      // Prefer the explicit relative path; fall back to the multipart filename.
      relPath: paths[i] ?? f.originalname,
      buffer: f.buffer,
    }));
    return this.appsService.uploadSource(user.id, user.organizationId, id, items);
  }

  @Post(':id/deploy')
  // Rate limit first: the token guard bcrypt-compares every token of the app.
  @UseGuards(RateLimitGuard, DeployTokenGuard)
  @RateLimit({ limit: 30, windowSec: 60 })
  async deploy(
    @Req() req: Request & { user: AuthUser; deployTokenApp?: string; deployTokenId?: string },
    @Param('id') id: string,
    @Body() dto: DeployDto,
  ) {
    const user = req.user;
    // Deploy token path — no organizationId check needed (guard verified token belongs to app)
    if (req.deployTokenApp) {
      return this.appsService.deployByToken(id, dto, {
        trigger: 'api_token',
        deployTokenId: req.deployTokenId,
      });
    }
    return this.appsService.deploy(user.id, user.organizationId, id, dto);
  }

  // Per-app build cache size (cleared via POST :id/deploy { clearCache: true }).
  @Get(':id/build-cache')
  @UseGuards(JwtAuthGuard)
  buildCache(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.getBuildCache(user.organizationId, id);
  }

  // Migrate = forced clean rebuild + rollback-safe redeploy. If the new build
  // fails to come up, the previous container is restored so the site stays up.
  @Post(':id/migrate')
  @UseGuards(JwtAuthGuard)
  migrate(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: DeployDto,
  ) {
    return this.appsService.migrate(user.id, user.organizationId, id, dto);
  }

  @Sse(':id/logs')
  @UseGuards(JwtAuthGuard)
  streamLogs(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
  ): Observable<MessageEvent> {
    // Emit as the DEFAULT SSE event (no `type`) so the browser's
    // EventSource.onmessage handler receives it. A named `type: 'log'` would
    // only fire an addEventListener('log', ...) listener, which the dashboard
    // does not register — that left the log panel empty.
    return this.appsService.streamLogs(user.organizationId, id).pipe(
      map((event) => ({
        data: event.data,
      })),
    );
  }

  // Deploy history: every deployment of the app with trigger, commit, timing.
  @Get(':id/deployments')
  @UseGuards(JwtAuthGuard)
  listDeployments(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Query() query: ListDeploymentsQueryDto,
  ) {
    return this.appsService.listDeployments(user.organizationId, id, query);
  }

  // Rollback: "Redeploy this version" of an earlier successful deployment.
  @Post(':id/deployments/:deploymentId/rollback')
  @UseGuards(JwtAuthGuard)
  rollback(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('deploymentId') deploymentId: string,
  ) {
    return this.appsService.rollback(user.id, user.organizationId, id, deploymentId);
  }

  // Full stored log for ONE deployment (for the error-analysis page) — unlike
  // the SSE stream, which always follows the latest deployment.
  @Get(':id/deployments/:deploymentId/log')
  @UseGuards(JwtAuthGuard)
  deploymentLog(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('deploymentId') deploymentId: string,
  ) {
    return this.appsService.getDeploymentLog(user.organizationId, id, deploymentId);
  }

  @Post(':id/stop')
  @UseGuards(JwtAuthGuard)
  stopApp(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.stopApp(user.id, user.organizationId, id);
  }

  // Cancel an in-progress build: drops the retrying deploy job, kills the
  // in-flight build containers, and resets the app to 'stopped'. The escape
  // hatch for a stuck or unwanted build.
  @Post(':id/cancel')
  @UseGuards(JwtAuthGuard)
  cancelApp(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.cancelApp(user.id, user.organizationId, id);
  }

  // Restart the running container in place (no rebuild). For Node-RED this
  // reloads settings.js + flows from the persistent volume.
  @Post(':id/restart')
  @UseGuards(JwtAuthGuard)
  restartApp(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.restartApp(user.id, user.organizationId, id);
  }

  // Container runtime state: running / crashed / restart count.
  @Get(':id/container-status')
  @UseGuards(JwtAuthGuard)
  containerStatus(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.getContainerStatus(user.organizationId, id);
  }

  // Snapshot of the running container's recent stdout/stderr (the live app's
  // own runtime logs). Non-following — the UI polls/refreshes this.
  @Get(':id/runtime-logs')
  @UseGuards(JwtAuthGuard)
  runtimeLogs(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.getRuntimeLogs(user.organizationId, id);
  }

  @Post(':id/tokens')
  @UseGuards(JwtAuthGuard)
  createToken(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: CreateTokenDto,
  ) {
    return this.appsService.createToken(user.id, user.organizationId, id, dto);
  }

  @Get(':id/tokens')
  @UseGuards(JwtAuthGuard)
  listTokens(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.listTokens(user.id, user.organizationId, id);
  }

  // ---- Custom domains ----

  @Get(':id/domains')
  @UseGuards(JwtAuthGuard)
  listDomains(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.listDomains(user.organizationId, id);
  }

  @Post(':id/domains')
  @UseGuards(JwtAuthGuard)
  addDomain(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: AddDomainDto,
  ) {
    return this.appsService.addDomain(user.id, user.organizationId, id, dto);
  }

  @Post(':id/domains/:domainId/verify')
  @UseGuards(JwtAuthGuard)
  verifyDomain(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('domainId') domainId: string,
  ) {
    return this.appsService.verifyDomain(user.id, user.organizationId, id, domainId);
  }

  @Delete(':id/domains/:domainId')
  @UseGuards(JwtAuthGuard)
  removeDomain(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('domainId') domainId: string,
  ) {
    return this.appsService.removeDomain(user.id, user.organizationId, id, domainId);
  }

  // Point a domain in a hosted zone at the platform or at custom A/AAAA IPs.
  @Put(':id/domains/:domainId/target')
  @UseGuards(JwtAuthGuard)
  setDomainTarget(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('domainId') domainId: string,
    @Body() dto: SetDomainTargetDto,
  ) {
    return this.appsService.setDomainTarget(user.id, user.organizationId, id, domainId, dto);
  }

  // Live DNS status (public resolver vs platform DNS vs delegation). ?refresh=1 bypasses the cache.
  @Get(':id/domains/:domainId/status')
  @UseGuards(JwtAuthGuard)
  domainStatus(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('domainId') domainId: string,
    @Query('refresh') refresh?: string,
  ) {
    return this.appsService.domainStatus(
      user.organizationId,
      id,
      domainId,
      refresh === '1' || refresh === 'true',
    );
  }

  // ---- Node-RED editor accounts (type = nodered) ----

  @Get(':id/nodered-users')
  @UseGuards(JwtAuthGuard)
  listNodeRedUsers(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.appsService.listNodeRedUsers(user.organizationId, id);
  }

  @Post(':id/nodered-users')
  @UseGuards(JwtAuthGuard)
  addNodeRedUser(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: AddNodeRedUserDto,
  ) {
    return this.appsService.addNodeRedUser(user.id, user.organizationId, id, dto);
  }

  @Patch(':id/nodered-users/:nodeRedUserId')
  @UseGuards(JwtAuthGuard)
  updateNodeRedUser(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('nodeRedUserId') nodeRedUserId: string,
    @Body() dto: UpdateNodeRedUserDto,
  ) {
    return this.appsService.updateNodeRedUser(
      user.id,
      user.organizationId,
      id,
      nodeRedUserId,
      dto,
    );
  }

  @Delete(':id/nodered-users/:nodeRedUserId')
  @UseGuards(JwtAuthGuard)
  removeNodeRedUser(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Param('nodeRedUserId') nodeRedUserId: string,
  ) {
    return this.appsService.removeNodeRedUser(
      user.id,
      user.organizationId,
      id,
      nodeRedUserId,
    );
  }
}
