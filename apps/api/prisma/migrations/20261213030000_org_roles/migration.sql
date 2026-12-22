CREATE TYPE "OrgRole" AS ENUM ('owner', 'admin', 'member');

ALTER TABLE "User" ADD COLUMN "orgRole" "OrgRole" NOT NULL DEFAULT 'member';

UPDATE "User" u SET "orgRole" = 'owner'
FROM (
  SELECT DISTINCT ON ("organizationId") id
  FROM "User"
  WHERE status <> 'pending'
  ORDER BY "organizationId", (role = 'superadmin') DESC, "createdAt" ASC
) first_user
WHERE u.id = first_user.id;
