import { useState } from "react";
import { Navigate, NavLink, Outlet, useLocation } from "react-router-dom";
import { useAuth } from "../lib/auth";
import { addonsApi, type MemberAddon } from "../lib/api";
import { useLiveReload } from "../lib/useLiveReload";
import { TopBar } from "./TopBar";
import { SidebarAccount } from "./SidebarAccount";
import { NavIcon } from "./NavIcon";
import { SIDEBAR_WIDTH, useSidebarCollapsed } from "./useSidebarCollapsed";
import { SupportNavBadge } from "../context/SupportContext";

const navLinks = [
  { to: "/apps", label: "Apps", end: true },
  { to: "/dns", label: "DNS", end: false },
  { to: "/errors", label: "Errors", end: false },
  { to: "/support", label: "Support", end: false },
  { to: "/account", label: "Account settings", end: false },
];

export function Layout() {
  const { collapsed, toggle } = useSidebarCollapsed();
  const { pathname } = useLocation();
  const { user } = useAuth();
  const [addons, setAddons] = useState<MemberAddon[]>([]);
  // Add-ons switched on/off by an admin show up here at once (live signal).
  const [addonsLoaded, setAddonsLoaded] = useState(false);
  useLiveReload(() => {
    addonsApi
      .list()
      .then((r) => {
        setAddons(r.addons);
        setAddonsLoaded(true);
      })
      .catch(() => undefined);
  }, ["addons"]);

  // Team: for the organization's owners and admins.
  const managesTeam = user?.orgRole === "owner" || user?.orgRole === "admin" || user?.role === "superadmin";
  const hasAddon = (key: string) => addons.some((a) => a.key === key);
  // DNS is an add-on too: listed only when it is on for the company.
  const shown = navLinks.filter((l) => l.to !== "/dns" || hasAddon("dns"));
  const base = managesTeam
    ? [shown[0], { to: "/team", label: "Team", end: false }, ...shown.slice(1)]
    : shown;
  // Nodered (add-on switched on for the organization) sits above Account settings.
  // ERPNext (server benches) follows Nodered; both sit above Account settings.
  const addonLinks = [
    ...(hasAddon("nodered-admin") ? [{ to: "/nodered-admin", label: "Nodered", end: false }] : []),
    ...(hasAddon("mail") ? [{ to: "/mail", label: "Mail", end: false }] : []),
    ...(hasAddon("erpnext") && user?.role === "superadmin"
      ? [
          {
            to: "/erpnext",
            label: "ERPNext",
            end: false,
          },
        ]
      : []),
  ];
  const links: Array<{ to: string; label: string; end: boolean; children?: { to: string; label: string }[] }> = base.flatMap(
    (l) => (l.to === "/account" ? [...addonLinks, l] : [l]),
  );
  return (
    <div className="h-screen flex flex-col bg-white dark:bg-brand-950">
      <TopBar title="Upande Cloud" />
      <div className="flex flex-1 min-h-0">
        <aside
          style={{ width: collapsed ? SIDEBAR_WIDTH.collapsed : SIDEBAR_WIDTH.expanded }}
          className="relative shrink-0 border-r border-brand-200 dark:border-brand-700 bg-brand-100 dark:bg-brand-900 flex flex-col py-4 transition-[width] duration-200 ease-in-out"
        >
          {/* Collapse / expand: a round button centred on the border between the
              sidebar and the main area. Collapsed, the sidebar is an icon strip
              and each tab's name shows as a tooltip. */}
          <button
            type="button"
            onClick={toggle}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            className="absolute top-1/2 -right-3 -translate-y-1/2 z-20 h-6 w-6 rounded-full border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 text-brand-600 dark:text-brand-400 shadow-sm flex items-center justify-center hover:bg-brand-100 dark:hover:bg-brand-800 hover:text-brand-800 dark:hover:text-brand-200 transition-colors"
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`h-3.5 w-3.5 transition-transform ${collapsed ? "rotate-180" : ""}`}>
              <path d="m15 18-6-6 6-6" />
            </svg>
          </button>
          <nav className="flex flex-col gap-1 px-2 overflow-hidden">
            {links.map((link) => {
              const open = !!link.children && pathname.startsWith(link.to);
              return (
              <div key={link.to} className="flex flex-col gap-1">
              <NavLink
                to={link.children ? link.children[0].to : link.to}
                end={link.end}
                title={collapsed ? link.label : undefined}
                aria-label={collapsed ? link.label : undefined}
                className={({ isActive }) =>
                  [
                    // Fixed padding keeps each icon in place while the width
                    // animates; the label fades instead of popping in/out.
                    "flex items-center gap-3 px-3 py-2 rounded text-sm font-medium whitespace-nowrap overflow-hidden transition-colors",
                    open
                      ? "bg-brand-200 text-brand-900 dark:bg-brand-800 dark:text-brand-50"
                      : isActive
                      ? "bg-brand-800 text-white dark:bg-brand-200 dark:text-brand-900"
                      : "text-brand-600 dark:text-brand-400 hover:bg-brand-200 dark:hover:bg-brand-800 hover:text-brand-800 dark:hover:text-brand-200",
                  ].join(" ")
                }
              >
                <NavIcon to={link.to} />
                <span
                  className={`truncate transition-opacity duration-200 ${collapsed ? "opacity-0" : "opacity-100"}`}
                  aria-hidden={collapsed || undefined}
                >
                  {link.label}
                </span>
                {link.to === "/support" && <SupportNavBadge collapsed={collapsed} />}
              </NavLink>
              {open && !collapsed &&
                link.children!.map((c) => (
                  <NavLink
                    key={c.to}
                    to={c.to}
                    className={({ isActive }) =>
                      [
                        "ml-9 px-3 py-1.5 rounded text-sm whitespace-nowrap transition-colors",
                        isActive
                          ? "bg-brand-800 text-white dark:bg-brand-200 dark:text-brand-900 font-medium"
                          : "text-brand-600 dark:text-brand-400 hover:bg-brand-200 dark:hover:bg-brand-800 hover:text-brand-800 dark:hover:text-brand-200",
                      ].join(" ")
                    }
                  >
                    {c.label}
                  </NavLink>
                ))}
              </div>
              );
            })}
          </nav>

          {/* Account controls pinned to the bottom of the sidebar. */}
          <SidebarAccount collapsed={collapsed} />
        </aside>
        <main className="flex-1 min-w-0 min-h-0 overflow-hidden p-6 flex flex-col">
          {/* A password someone else chose (added by an org admin) is replaced first. */}
          {user?.mustChangePassword && pathname !== "/account" ? (
            <Navigate to="/account" replace />
          ) : addonsLoaded &&
            ((pathname.startsWith("/nodered-admin") && !hasAddon("nodered-admin")) ||
              (pathname.startsWith("/dns") && !hasAddon("dns")) ||
              (pathname.startsWith("/mail") && !hasAddon("mail")) ||
              (pathname.startsWith("/erpnext") && !(hasAddon("erpnext") && user?.role === "superadmin"))) ? (
            // Turned off while open: leave the page.
            <Navigate to="/apps" replace />
          ) : (
            <Outlet />
          )}
        </main>
      </div>
    </div>
  );
}
