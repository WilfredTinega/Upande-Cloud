CREATE TABLE "OrgAddon" (
    "organizationId" TEXT NOT NULL,
    "addon" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "adminPasswordEnc" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "OrgAddon_pkey" PRIMARY KEY ("organizationId","addon")
);

ALTER TABLE "OrgAddon" ADD CONSTRAINT "OrgAddon_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
