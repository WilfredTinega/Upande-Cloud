import { Controller, MessageEvent, Sse, UseGuards } from '@nestjs/common';
import { Observable } from 'rxjs';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { CurrentUser } from '../common/current-user.decorator';
import { LiveEventsService } from './live-events.service';

@Controller('live')
@UseGuards(JwtAuthGuard)
export class LiveController {
  constructor(private readonly live: LiveEventsService) {}

  // Change signals for the signed-in person (stream ticket via ?token=, as
  // EventSource can't set headers).
  @Sse('stream')
  stream(@CurrentUser() user: { organizationId: string; role: string }): Observable<MessageEvent> {
    return this.live.streamFor(user) as Observable<MessageEvent>;
  }
}
