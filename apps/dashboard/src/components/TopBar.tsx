import { ImpersonationBanner } from "./ImpersonationBanner";
import { NotificationsBell } from "./NotificationsBell";
import { ThemeToggle } from "./ThemeToggle";
import { TOPBAR_CRUMBS_ID } from "./Breadcrumbs";

interface TopBarProps {
  title: string;
}

export function TopBar({ title }: TopBarProps) {
  // Identity and logout live in the sidebar footer; the theme switch is top right.
  return (
    <header className="sticky top-0 z-20 h-14 flex items-center gap-3 px-6 border-b border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 shrink-0">
      <img src="/upande-logo.png" alt="Upande" className="h-8 w-8 rounded-full" />
      <span className="text-lg font-semibold text-brand-900 dark:text-brand-50 tracking-tight">
        {title}
      </span>
      {/* Page breadcrumbs render here (TopBarCrumbs); hidden while empty. */}
      <div
        id={TOPBAR_CRUMBS_ID}
        className="min-w-0 flex items-center pl-3 border-l border-brand-200 dark:border-brand-700 empty:hidden"
      />
      {/* Impersonation status sits on the same line as the title, right-aligned. */}
      <div className="ml-auto flex items-center gap-2">
        <ImpersonationBanner />
        <NotificationsBell />
        <ThemeToggle />
      </div>
    </header>
  );
}
