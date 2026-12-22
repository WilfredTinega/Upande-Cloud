// Pages of the Node-RED admin add-on, shown as tabs on the Nodered page. The
// add-on itself is embedded without its own menu.
export const NODERED_ADMIN_PAGES = [
  { id: "instances", label: "Instances" },
  { id: "users", label: "Users" },
  { id: "backups", label: "Backups" },
  { id: "github", label: "GitHub" },
  { id: "activity", label: "Activity" },
] as const;

export type NodeRedAdminPageId = (typeof NODERED_ADMIN_PAGES)[number]["id"];

export function noderedAdminPage(raw: string | undefined): NodeRedAdminPageId {
  return NODERED_ADMIN_PAGES.find((p) => p.id === raw)?.id ?? "instances";
}
