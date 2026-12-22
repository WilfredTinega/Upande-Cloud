// Starting quota for a new organization (admin-created or signed up).
export const DEFAULT_ORG_QUOTA = {
  maxApps: 5,
  cpu: '1',
  memory: '512m',
  disk: '5g',
  buildMinutes: 60,
  maxConcurrentDeploys: 2,
};

// The DNS add-on: its key, and the zone limit it starts with when the
// company's quota has none set.
export const DNS_ADDON = 'dns';
// Frappe benches on the platform's host (light Frappe Press), after Nodered.
export const ERPNEXT_ADDON = 'erpnext';
export const MAIL_ADDON = 'mail';
export const DNS_ADDON_DEFAULT_ZONES = 5;
