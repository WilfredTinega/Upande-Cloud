import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';

// A signed-up account, or one in a signed-up organization, can't sign in (and
// so can't deploy anything) until a platform admin approves it.
export async function assertApproved(
  prisma: PrismaService,
  user: { status: string; role: string; organizationId: string },
): Promise<void> {
  if (user.status === 'pending') {
    throw new ForbiddenException({
      code: 'ACCOUNT_PENDING',
      message: 'Your account is waiting for an administrator to approve it.',
    });
  }
  if (user.role === 'superadmin') return;
  const org = await prisma.organization.findUnique({
    where: { id: user.organizationId },
    select: { status: true },
  });
  if (org?.status === 'pending') {
    throw new ForbiddenException({
      code: 'ORG_PENDING',
      message: 'Your company is waiting for an administrator to approve it.',
    });
  }
}
