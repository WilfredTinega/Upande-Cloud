import { useEffect, useRef } from "react";
import { onLive, type LiveTopic } from "./live";

// Keeps a page's data current without a manual refresh: loads once, reloads
// the moment the API signals a change to one of `topics` (pushed through
// Redis), and as a fallback every `ms` while the tab is visible and on focus.
// `silent` is true for those reloads (no skeletons, no error banners).
export function useLiveReload(load: (silent: boolean) => void, topics: LiveTopic[] = [], ms = 60000) {
  const ref = useRef(load);
  ref.current = load;
  const key = topics.join(",");
  useEffect(() => {
    ref.current(false);
    const tick = () => {
      if (document.visibilityState === "visible") ref.current(true);
    };
    const t = setInterval(tick, ms);
    window.addEventListener("focus", tick);
    document.addEventListener("visibilitychange", tick);
    const off = key ? onLive(key.split(",") as LiveTopic[], () => ref.current(true)) : () => undefined;
    return () => {
      clearInterval(t);
      window.removeEventListener("focus", tick);
      document.removeEventListener("visibilitychange", tick);
      off();
    };
  }, [ms, key]);
}
