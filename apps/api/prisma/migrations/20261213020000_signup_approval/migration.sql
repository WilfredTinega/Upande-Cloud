ALTER TYPE "UserStatus" ADD VALUE IF NOT EXISTS 'pending';
ALTER TYPE "OrganizationStatus" ADD VALUE IF NOT EXISTS 'pending';
ALTER TYPE "NotificationType" ADD VALUE IF NOT EXISTS 'signup_pending';
