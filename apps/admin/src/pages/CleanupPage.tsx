import { useCallback, useEffect, useMemo, useState } from "react";
import {
  adminApi,
  type CleanupContainer,
  type CleanupResult,
  type CleanupScan,
} from "../lib/api";
import { useToast } from "../context/ToastContext";
import { PageHeader } from "../components/PageHeader";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Skeleton } from "../components/Skeleton";

/**
 * Cleanup: remove stopped Docker containers that nothing on the platform needs,
 * plus (optionally) dangling images and idle build cache. Superadmin-only.
 *
 * Only "removable" containers can be selected. The API decides what is
 * protected (compose stacks, add-ons, build cache, containers that still belong
 * to an App or Preview) and re-checks it on removal, so this page cannot delete
 * anything protected even if its list is stale. Volumes are always kept.
 */
function fmtBytes(b: number): string {
  if (!b) return "0 B";
  const u = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(u.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  return `${(b / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

const headCell =
  "px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-brand-600 dark:text-brand-400 bg-brand-50 dark:bg-brand-900";

export function CleanupPage() {
  const { success, error: toastError } = useToast();
  const [scan, setScan] = useState<CleanupScan | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pruneImages, setPruneImages] = useState(true);
  const [pruneCache, setPruneCache] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CleanupResult | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    adminApi
      .scanCleanup()
      .then((s) => {
        setScan(s);
        // Pre-select everything removable: the common case is "clean it all".
        setSelected(new Set(s.containers.filter((c) => c.removable).map((c) => c.id)));
      })
      .catch((e: unknown) => setLoadError(e instanceof Error ? e.message : "Scan failed"));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const removable = useMemo(() => scan?.containers.filter((c) => c.removable) ?? [], [scan]);
  const kept = useMemo(() => scan?.containers.filter((c) => !c.removable) ?? [], [scan]);

  const selectedBytes =
    removable.filter((c) => selected.has(c.id)).reduce((s, c) => s + c.sizeBytes, 0) +
    (pruneImages ? scan?.danglingImages.sizeBytes ?? 0 : 0) +
    (pruneCache ? scan?.buildCache.sizeBytes ?? 0 : 0);
  const nothingChosen =
    selected.size === 0 &&
    !(pruneImages && (scan?.danglingImages.count ?? 0) > 0) &&
    !(pruneCache && (scan?.buildCache.count ?? 0) > 0);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allSelected = removable.length > 0 && removable.every((c) => selected.has(c.id));
  const toggleAll = () =>
    setSelected(allSelected ? new Set() : new Set(removable.map((c) => c.id)));

  const execute = async () => {
    setConfirming(false);
    setRunning(true);
    setResult(null);
    try {
      const res = await adminApi.runCleanup({
        containerIds: [...selected],
        pruneDanglingImages: pruneImages,
        pruneBuildCache: pruneCache,
      });
      setResult(res);
      if (res.failed.length) toastError(`Cleanup finished with ${res.failed.length} error(s)`);
      else success(`Cleanup done: ${fmtBytes(res.reclaimedBytes)} freed`);
      load();
    } catch (e) {
      toastError(e instanceof Error ? e.message : "Cleanup failed");
    } finally {
      setRunning(false);
    }
  };

  const confirmMessage = [
    selected.size > 0 && `• Remove ${selected.size} stopped container(s)`,
    pruneImages && (scan?.danglingImages.count ?? 0) > 0 &&
      `• Delete ${scan!.danglingImages.count} dangling image(s)`,
    pruneCache && (scan?.buildCache.count ?? 0) > 0 &&
      "• Clear the idle build cache (the next build of each app will be slower)",
    "",
    `About ${fmtBytes(selectedBytes)} will be freed. Volumes (databases, uploads) are kept. This cannot be undone.`,
  ]
    .filter((l) => l !== false)
    .join("\n");

  return (
    <div className="h-full flex flex-col">
      <PageHeader
        title="Cleanup"
        actions={
          <button
            onClick={load}
            disabled={running}
            className="px-3 py-1.5 rounded text-sm border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 hover:bg-brand-100 dark:hover:bg-brand-800 disabled:opacity-50"
          >
            Rescan
          </button>
        }
      />

      <div className="mt-4 px-4 py-3 rounded border border-brand-200 dark:border-brand-700 bg-brand-50 dark:bg-brand-800/40 text-sm text-brand-700 dark:text-brand-200">
        Stopped containers that no app, preview, add-on or platform service uses. Running
        containers and stopped customer sites are never listed as removable, and volumes are
        always kept.
      </div>

      {loadError && (
        <div className="mt-4 px-4 py-3 rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-sm text-red-700 dark:text-red-400">
          {loadError}
        </div>
      )}

      {!scan && !loadError && (
        <div role="status" aria-label="Loading" className="mt-4 space-y-2">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-9 w-full" />
          ))}
        </div>
      )}

      {scan && (
        <div className="mt-4 flex-1 min-h-0 overflow-auto space-y-6 pb-6">
          {/* Removable containers */}
          <section>
            <h2 className="text-lg font-semibold text-brand-800 dark:text-brand-100 mb-3">
              Unused stopped containers ({removable.length})
            </h2>
            <div className="rounded-lg border border-brand-200 dark:border-brand-700 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    <th className={`${headCell} w-10`}>
                      <input
                        type="checkbox"
                        aria-label="Select all"
                        checked={allSelected}
                        disabled={removable.length === 0 || running}
                        onChange={toggleAll}
                      />
                    </th>
                    {["Name", "Image", "Status", "Size"].map((h) => (
                      <th key={h} className={headCell}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-brand-100 dark:divide-brand-800">
                  {removable.length === 0 && (
                    <tr>
                      <td
                        colSpan={5}
                        className="px-4 py-8 text-center text-brand-600 dark:text-brand-400"
                      >
                        Nothing to clean up.
                      </td>
                    </tr>
                  )}
                  {removable.map((c) => (
                    <ContainerRow
                      key={c.id}
                      c={c}
                      checked={selected.has(c.id)}
                      disabled={running}
                      onToggle={() => toggle(c.id)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Images + build cache */}
          <section className="space-y-2 text-sm text-brand-800 dark:text-brand-200">
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={pruneImages}
                disabled={running || scan.danglingImages.count === 0}
                onChange={(e) => setPruneImages(e.target.checked)}
              />
              Also delete dangling (untagged) images: {scan.danglingImages.count},{" "}
              {fmtBytes(scan.danglingImages.sizeBytes)}
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={pruneCache}
                disabled={running || scan.buildCache.count === 0}
                onChange={(e) => setPruneCache(e.target.checked)}
              />
              Also clear idle build cache: {scan.buildCache.count} entries,{" "}
              {fmtBytes(scan.buildCache.sizeBytes)} (next builds are slower once)
            </label>
          </section>

          <div className="flex items-center gap-3">
            <button
              onClick={() => setConfirming(true)}
              disabled={running || nothingChosen}
              className="px-4 py-2 rounded text-sm font-semibold bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
            >
              {running ? "Cleaning…" : `Clean up (${fmtBytes(selectedBytes)})`}
            </button>
          </div>

          {result && (
            <div className="rounded border border-brand-200 dark:border-brand-700 px-4 py-3 text-sm text-brand-800 dark:text-brand-200 space-y-1">
              <div className="font-medium">
                Freed {fmtBytes(result.reclaimedBytes)}. Removed {result.removed.length}{" "}
                container(s).
              </div>
              {result.skipped.map((s) => (
                <div key={s.id} className="text-amber-700 dark:text-amber-400">
                  Skipped {s.name || s.id.slice(0, 12)}: {s.reason}
                </div>
              ))}
              {result.failed.map((f) => (
                <div key={f.id} className="text-red-700 dark:text-red-400">
                  Failed {f.name}: {f.error}
                </div>
              ))}
            </div>
          )}

          {/* Protected containers, for transparency */}
          {kept.length > 0 && (
            <section>
              <h2 className="text-lg font-semibold text-brand-800 dark:text-brand-100 mb-1">
                Stopped but kept ({kept.length})
              </h2>
              <p className="text-sm text-brand-600 dark:text-brand-400 mb-3">
                These are stopped on purpose or managed by the platform, so they can't be removed
                here.
              </p>
              <div className="rounded-lg border border-brand-200 dark:border-brand-700 overflow-hidden">
                <table className="w-full text-sm">
                  <thead>
                    <tr>
                      {["Name", "Image", "Status", "Why it's kept"].map((h) => (
                        <th key={h} className={headCell}>
                          {h}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-brand-100 dark:divide-brand-800">
                    {kept.map((c) => (
                      <tr key={c.id}>
                        <td className="px-4 py-2.5 font-mono text-brand-800 dark:text-brand-200">
                          {c.name}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-xs text-brand-600 dark:text-brand-400 break-all">
                          {c.image}
                        </td>
                        <td className="px-4 py-2.5 text-brand-700 dark:text-brand-300">
                          {c.status}
                        </td>
                        <td className="px-4 py-2.5 text-brand-700 dark:text-brand-300">
                          {c.protectedReason}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>
      )}

      {confirming && (
        <ConfirmDialog
          title="Clean up Docker?"
          message={confirmMessage}
          confirmLabel="Clean up"
          destructive
          onConfirm={execute}
          onCancel={() => setConfirming(false)}
        />
      )}
    </div>
  );
}

function ContainerRow({
  c,
  checked,
  disabled,
  onToggle,
}: {
  c: CleanupContainer;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  return (
    <tr className="hover:bg-brand-50/60 dark:hover:bg-brand-800/30">
      <td className="px-4 py-2.5">
        <input
          type="checkbox"
          aria-label={`Select ${c.name}`}
          checked={checked}
          disabled={disabled}
          onChange={onToggle}
        />
      </td>
      <td className="px-4 py-2.5 font-mono text-brand-800 dark:text-brand-200">{c.name}</td>
      <td className="px-4 py-2.5 font-mono text-xs text-brand-600 dark:text-brand-400 break-all">
        {c.image}
      </td>
      <td className="px-4 py-2.5 text-brand-700 dark:text-brand-300">{c.status}</td>
      <td className="px-4 py-2.5 text-brand-700 dark:text-brand-300 whitespace-nowrap">
        {fmtBytes(c.sizeBytes)}
      </td>
    </tr>
  );
}
