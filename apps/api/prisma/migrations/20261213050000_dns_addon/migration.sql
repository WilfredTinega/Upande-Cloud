INSERT INTO "OrgAddon" ("organizationId", "addon", "enabled", "createdAt", "updatedAt")
SELECT q."organizationId", 'dns', true, now(), now() FROM "Quota" q WHERE q."maxDnsZones" > 0
ON CONFLICT ("organizationId", "addon") DO NOTHING;
