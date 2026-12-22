import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, useNavigate, useParams } from "react-router-dom";
import { addonsApi } from "../lib/api";
import { TopBarCrumbs } from "../components/Breadcrumbs";
import { useTheme } from "../context/ThemeContext";
import { NODERED_ADMIN_PAGES, noderedAdminPage } from "../lib/noderedAdmin";
import { SkeletonTable } from "../components/Skeleton";

// The organization's Node-RED admin add-on, embedded. The platform signs in as
// its administrator; its pages are picked from the dashboard sidebar.
export function NodeRedAdminPage() {
  const { page: pageParam } = useParams();
  const page = noderedAdminPage(pageParam);
  const navigate = useNavigate();
  const { theme } = useTheme();
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The frame's own page has loaded (until then a skeleton covers it).
  const [frameLoaded, setFrameLoaded] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => setFrameLoaded(false), [src]);
  const [error, setError] = useState<string | null>(null);
  const origin = src ? new URL(src).origin : null;
  // The theme and page the frame was opened with; later changes are messaged.
  const initial = useRef({ theme, page });

  const signIn = useCallback(() => {
    setError(null);
    addonsApi
      .noderedAdminLogin()
      .then(({ redirectUrl }) => {
        const url = new URL(redirectUrl);
        url.searchParams.set("embed", "1");
        url.searchParams.set("theme", initial.current.theme);
        url.hash = `/${initial.current.page}`;
        setSrc(url.toString());
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "Could not open Nodered"));
  }, []);

  useEffect(() => signIn(), [signIn]);

  const post = useCallback(
    (message: object) => {
      if (origin) frameRef.current?.contentWindow?.postMessage(message, origin);
    },
    [origin],
  );
  useEffect(() => post({ type: "nra:navigate", page }), [post, page]);
  useEffect(() => post({ type: "nra:theme", theme }), [post, theme]);

  // From the frame: the page it shows, or that its session ended.
  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (!origin || e.origin !== origin || e.source !== frameRef.current?.contentWindow) return;
      const data = e.data as { type?: string; page?: string };
      if (data?.type === "nra:page" && data.page && data.page !== page) {
        initial.current.page = noderedAdminPage(data.page);
        navigate(`/nodered-admin/${noderedAdminPage(data.page)}`, { replace: true });
      }
      if (data?.type === "nra:signin-needed") {
        initial.current = { theme, page };
        signIn();
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [origin, page, theme, navigate, signIn]);

  const label = NODERED_ADMIN_PAGES.find((p) => p.id === page)?.label ?? "Instances";

  return (
    <div className="flex flex-col h-full -m-6">
      <TopBarCrumbs items={[{ label: "Nodered", to: "/nodered-admin" }, { label }]} />
      <nav aria-label="Nodered" className="shrink-0 flex gap-1 px-6 border-b border-brand-200 dark:border-brand-800 bg-white dark:bg-brand-950">
        {NODERED_ADMIN_PAGES.map((p) => (
          <NavLink
            key={p.id}
            to={`/nodered-admin/${p.id}`}
            className={() =>
              [
                "px-3 py-3 -mb-px border-b-2 text-sm font-medium whitespace-nowrap transition-colors",
                p.id === page
                  ? "border-brand-800 dark:border-brand-200 text-brand-900 dark:text-brand-50"
                  : "border-transparent text-brand-600 dark:text-brand-400 hover:text-brand-800 dark:hover:text-brand-200",
              ].join(" ")
            }
          >
            {p.label}
          </NavLink>
        ))}
      </nav>
      {error ? (
        <p className="p-6 text-sm text-red-600 dark:text-red-400">{error}</p>
      ) : (
        <div className="relative flex-1 flex flex-col min-h-0">
          {src && (
            <iframe
              ref={frameRef}
              key={src}
              title="Nodered"
              src={src}
              onLoad={() => setFrameLoaded(true)}
              className="flex-1 w-full border-0 bg-white dark:bg-brand-950"
            />
          )}
          {(!src || !frameLoaded) && (
            <div className="absolute inset-0 p-6 bg-white dark:bg-brand-950" aria-busy="true">
              <SkeletonTable columns={["Name", "Status", "Users", "Updated"]} rows={6} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
