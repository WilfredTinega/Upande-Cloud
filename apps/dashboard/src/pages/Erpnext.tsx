import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate, useParams } from "react-router-dom";
import { createPortal } from "react-dom";
import { erpnextApi, type Bench, type BenchAction, type BenchJob, BenchResources } from "../lib/api";
import { useToast } from "../context/ToastContext";
import { Modal } from "../components/Modal";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { Select } from "../components/Select";
import { Breadcrumbs, TopBarSlot, type Crumb } from "../components/Breadcrumbs";
import { Drawer } from "../components/Drawer";
import { Skeleton, SkeletonTable } from "../components/Skeleton";

const INPUT =
  "w-full px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm placeholder:text-brand-400 dark:placeholder:text-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors";
const BTN =
  "text-xs px-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 hover:bg-brand-100 dark:hover:bg-brand-800 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap";
const BTN_PRIMARY =
  "text-xs px-3 py-1.5 rounded bg-brand-800 dark:bg-brand-200 text-white dark:text-brand-900 font-semibold hover:bg-brand-700 dark:hover:bg-brand-300 disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap";
const TH = "px-4 py-2 text-left text-xs font-medium text-brand-600 dark:text-brand-400";
const TD = "px-4 py-2.5 text-sm text-brand-800 dark:text-brand-100";

const MODE = {
  production: { label: "Production", dot: "bg-green-500", chip: "bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400" },
  dev: { label: "Dev server (bench start)", dot: "bg-amber-500", chip: "bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300" },
  stopped: { label: "Stopped", dot: "bg-brand-400", chip: "bg-brand-100 dark:bg-brand-800 text-brand-700 dark:text-brand-300" },
} as const;

const JOB_CHIP = {
  running: "bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300",
  done: "bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400",
  failed: "bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-400",
  cancelled: "bg-brand-100 dark:bg-brand-800 text-brand-700 dark:text-brand-300",
} as const;

function Tile({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-lg border border-brand-200 dark:border-brand-700 bg-brand-50/60 dark:bg-brand-800/40 px-3 py-2 min-w-0">
      <p className="text-[11px] uppercase tracking-wide text-brand-600 dark:text-brand-400">{label}</p>
      <div className="mt-0.5 text-sm font-medium text-brand-900 dark:text-brand-50 break-words">{children}</div>
    </div>
  );
}

function ago(ts: number) {
  const s = Math.max(0, Math.round(Date.now() / 1000 - ts));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(ts * 1000).toLocaleDateString();
}

// Live log of one bench job; polls the agent until the job ends.
const isDeploy = (j: Pick<BenchJob, "site" | "title">) => !j.site && j.title.startsWith("Deploy");

// "Clear cache on erp.example.com" -> "Clear cache": the kind of job, without its site.
function jobType(j: Pick<BenchJob, "site" | "title">) {
  let t = j.title;
  if (j.site) t = t.split(j.site).join("");
  return t.replace(/\s+(on|for|to|from|of|in)\s*$/i, "").replace(/\s{2,}/g, " ").trim() || j.title;
}

// Progress bars redraw in place; the log gets every redraw as a line. Keep one
// line per bar (its latest state) and drop terminal colour codes.
const PROGRESS = /^(.*?):\s*\[[=#>\s-]*\]\s*\d+%\s*$/;
const ANSI = new RegExp(String.fromCharCode(27) + "?\\[[0-9;]*m", "g");
function compactLog(lines: string[]) {
  const out: string[] = [];
  let bar: string | null = null;
  for (const raw of lines) {
    const line = raw.replace(ANSI, "");
    const m = PROGRESS.exec(line);
    if (m && bar === m[1].trim() && out.length) out[out.length - 1] = line;
    else out.push(line);
    bar = m ? m[1].trim() : null;
  }
  return out;
}

function longDate(ts: number) {
  return new Date(ts * 1000)
    .toLocaleString([], { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })
    .replace(" at ", " ");
}

const TASK_NAMES: [RegExp, string][] = [
  [/^clone apps/i, "Fetching code"],
  [/^pause background workers/i, "Pausing workers"],
  [/^close the site's database connections/i, "Closing connections"],
  [/^start background workers/i, "Starting workers"],
  [/^build image/i, "Building image"],
  [/^switch image/i, "Preparing release"],
  [/^swap web/i, "Switching traffic"],
  [/^swap socketio/i, "Switching realtime"],
  [/^restart workers/i, "Restarting workers"],
  [/^record release/i, "Recording release"],
  [/docker (buildx )?build|compose build/i, "Building image"],
  [/compose (up|restart)/i, "Deploying"],
  [/compose (stop|down)/i, "Stopping"],
  [/clear-cache/i, "Clearing cache"],
  [/\bmigrate\b/i, "Migrating"],
  [/\bbackup\b|back(ing)? up/i, "Backing up"],
  [/restore/i, "Restoring"],
  [/reinstall/i, "Resetting database"],
  [/drop-site/i, "Dropping site"],
  [/new-site/i, "Creating site"],
  [/install-app/i, "Installing app"],
  [/uninstall-app/i, "Uninstalling app"],
  [/remove-app/i, "Removing app"],
  [/get-app/i, "Getting app"],
  [/bench build|build assets/i, "Building assets"],
  [/git (fetch|pull|clone)|switch-to-branch|bench update/i, "Fetching code"],
  [/git apply|patch/i, "Applying patch"],
  [/\bpip\b|requirements/i, "Installing dependencies"],
  [/scheduler/i, "Scheduler"],
  [/maintenance/i, "Maintenance mode"],
  [/domain/i, "Routing domain"],
  [/systemctl|supervisor/i, "Restarting processes"],
];
const taskName = (label: string) => TASK_NAMES.find(([re]) => re.test(label))?.[1] ?? label;

function TaskIcon({ status }: { status: NonNullable<BenchJob["tasks"]>[number]["status"] }) {
  if (status === "running")
    return <span className="h-4 w-4 shrink-0 rounded-full border-2 border-blue-300 dark:border-blue-700 border-t-blue-600 dark:border-t-blue-300 animate-spin" aria-label="Running" />;
  const ring =
    status === "done" ? "text-green-600 dark:text-green-400" : status === "failed" ? "text-red-600 dark:text-red-400" : "text-brand-400 dark:text-brand-600";
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.6} className={`h-4 w-4 shrink-0 ${ring}`} aria-label={status}>
      <circle cx="10" cy="10" r="7.25" />
      {status === "done" && <path d="m7 10 2 2 4-4" strokeLinecap="round" strokeLinejoin="round" />}
      {status === "failed" && <path d="m8 8 4 4m0-4-4 4" strokeLinecap="round" />}
      {status === "cancelled" && <path d="M7 10h6" strokeLinecap="round" />}
    </svg>
  );
}

// One deploy or job as a page: who, when, how long, its tasks, and each task's output.
function JobDetail({
  jobId,
  onBack,
  onFinished,
  onRedeploy,
}: {
  jobId: string;
  onBack: () => void;
  onFinished: () => void;
  onRedeploy?: () => void;
}) {
  const [job, setJob] = useState<BenchJob | null>(null);
  const [missing, setMissing] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [base, setBase] = useState(0);
  const [picked, setPicked] = useState<number | null | undefined>(undefined); // undefined: follow the job; null: all output
  const [sure, setSure] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const toast = useToast();
  const [, tick] = useState(0);
  const next = useRef(0);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    next.current = 0;
    setLines([]);
    setJob(null);
    setPicked(undefined);
    let first = true;
    const poll = async () => {
      try {
        const { job: j } = await erpnextApi.job(jobId, next.current);
        if (stop) return;
        if (first) {
          setBase(j.from ?? 0);
          first = false;
        }
        next.current = j.next ?? next.current;
        if (j.lines?.length) setLines((l) => [...l, ...j.lines!]);
        setJob(j);
        if (j.status === "running") timer = setTimeout(poll, 1000);
        else onFinished();
      } catch (e) {
        if (stop) return;
        if (e instanceof Error && /no such job/i.test(e.message)) setMissing(true);
        else timer = setTimeout(poll, 2500);
      }
    };
    void poll();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId]);

  const running = job?.status === "running";
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);

  const tasks = job?.tasks ?? [];
  const auto = (() => {
    const r = tasks.findIndex((t) => t.status === "running");
    if (r >= 0) return r;
    const f = tasks.findIndex((t) => t.status === "failed");
    if (f >= 0) return f;
    return tasks.length ? tasks.length - 1 : null;
  })();
  const sel = picked === undefined ? auto : picked;
  const output = compactLog((() => {
    if (sel === null || !tasks[sel] || tasks[sel].line == null) return lines;
    const startAt = tasks[sel].line! - base;
    const after = tasks.slice(sel + 1).find((t) => t.line != null);
    const endAt = after ? after.line! - 1 - base : lines.length;
    return lines.slice(Math.max(0, startAt), Math.max(0, endAt));
  })());

  useEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [output.length, sel]);

  const now = Date.now() / 1000;
  const tile = "rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 px-4 py-3 min-w-0";
  const tileLabel = "text-xs text-brand-600 dark:text-brand-400";
  const tileValue = "mt-1 text-sm font-medium text-brand-900 dark:text-brand-50 truncate";

  if (missing) {
    return (
      <div className="flex flex-col items-start gap-3">
        <button type="button" onClick={onBack} className={BTN}>
          Back
        </button>
        <p className="text-sm text-brand-600 dark:text-brand-400">This job is no longer kept.</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4 min-h-0">
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back"
          className="inline-flex h-7 w-7 items-center justify-center rounded-md bg-brand-100 dark:bg-brand-800 text-brand-700 dark:text-brand-200 hover:bg-brand-200 dark:hover:bg-brand-700"
        >
          <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-4 w-4" aria-hidden="true">
            <path d="m12 5-5 5 5 5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <h2 className="text-lg font-semibold text-brand-900 dark:text-brand-50 truncate">{job ? jobType(job) : <Skeleton className="h-5 w-40" />}</h2>
        {job && <JobStatus status={job.status} deploy={isDeploy(job)} />}
        <div className="ml-auto flex items-center gap-2">
          {job?.cancellable && (
            <button
              type="button"
              disabled={cancelling}
              onClick={async () => {
                if (!sure) {
                  setSure(true);
                  setTimeout(() => setSure(false), 4000);
                  return;
                }
                setCancelling(true);
                try {
                  const { job: j } = await erpnextApi.cancelJob(jobId);
                  setJob((cur) => (cur ? { ...cur, ...j, lines: undefined } : cur));
                } catch (e) {
                  toast.error(e instanceof Error ? e.message : "Could not cancel");
                } finally {
                  setCancelling(false);
                  setSure(false);
                }
              }}
              className={
                sure
                  ? "text-xs px-3 py-1.5 rounded bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
                  : BTN
              }
            >
              {cancelling ? "Cancelling…" : sure ? (isDeploy(job) ? "Yes, cancel deploy" : "Yes, cancel") : isDeploy(job) ? "Cancel deploy" : "Cancel"}
            </button>
          )}
          {onRedeploy && job && !running && (
            <button type="button" className={BTN} onClick={onRedeploy}>
              Redeploy
            </button>
          )}
          <RowMenu
            label="Job actions"
            items={[
              { label: "Copy output", onClick: () => void navigator.clipboard?.writeText(lines.join("\n")) },
            ]}
          />
        </div>
      </div>
      <div className="grid grid-cols-2 xl:grid-cols-4 gap-3">
        <div className={tile}>
          <p className={tileLabel}>Created by</p>
          <p className={tileValue}>{job ? job.by || "System" : "…"}</p>
        </div>
        <div className={tile}>
          <p className={tileLabel}>Start</p>
          <p className={tileValue}>{job ? longDate(job.startedAt) : "…"}</p>
        </div>
        <div className={tile}>
          <p className={tileLabel}>End</p>
          <p className={tileValue}>{job?.finishedAt ? longDate(job.finishedAt) : running ? (isDeploy(job!) ? "Deploying" : "Running") : "…"}</p>
        </div>
        <div className={tile}>
          <p className={tileLabel}>Duration</p>
          <p className={tileValue}>{job ? duration((job.finishedAt ?? now) - job.startedAt) : "…"}</p>
        </div>
      </div>
      <div className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 p-3 grid grid-cols-1 lg:grid-cols-[minmax(16rem,1fr)_2fr] gap-3 min-h-[60vh]">
        <div className="min-w-0">
          <p className="px-1 pb-2 mb-1 border-b border-brand-200 dark:border-brand-700 text-sm font-medium text-brand-900 dark:text-brand-50">Tasks</p>
          {!job ? (
            <div className="flex flex-col gap-2 p-1">
              <Skeleton className="h-5 w-3/4" />
              <Skeleton className="h-5 w-2/3" />
            </div>
          ) : (
            <ul className="divide-y divide-brand-100 dark:divide-brand-800">
              {tasks.map((t, i) => (
                <li key={i}>
                  <button
                    type="button"
                    onClick={() => setPicked(i)}
                    className={`w-full flex items-center gap-2.5 px-2 py-2.5 text-left text-sm rounded-md transition-colors ${
                      sel === i ? "bg-brand-100 dark:bg-brand-800" : "hover:bg-brand-50 dark:hover:bg-brand-800/50"
                    }`}
                  >
                    <TaskIcon status={t.status} />
                    <span className={`flex-1 min-w-0 truncate ${t.status === "pending" ? "text-brand-500" : "text-brand-900 dark:text-brand-50"}`} title={t.label}>
                      {taskName(t.label)}
                    </span>
                    {t.start != null && (
                      <span className="text-xs tabular-nums text-brand-600 dark:text-brand-400">{duration((t.end ?? now) - t.start)}</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="min-w-0 flex flex-col rounded-md bg-brand-50 dark:bg-brand-950 border border-brand-200 dark:border-brand-800">
          <div className="flex items-center justify-between gap-2 px-3 py-2">
            <p className="text-sm text-brand-700 dark:text-brand-300 truncate">{sel !== null && tasks[sel] ? tasks[sel].label : "Output"}</p>
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Copy output"
                onClick={() => void navigator.clipboard?.writeText(output.join("\n"))}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-brand-600 dark:text-brand-400 hover:bg-brand-200 dark:hover:bg-brand-800"
              >
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.6} className="h-3.5 w-3.5" aria-hidden="true">
                  <rect x="6" y="6" width="10" height="11" rx="1.5" />
                  <path d="M4 13V4.5A1.5 1.5 0 0 1 5.5 3H13" />
                </svg>
              </button>
              {sel !== null && (
                <button
                  type="button"
                  aria-label="Show all output"
                  onClick={() => setPicked(null)}
                  className="inline-flex h-6 w-6 items-center justify-center rounded text-brand-600 dark:text-brand-400 hover:bg-brand-200 dark:hover:bg-brand-800"
                >
                  <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.8} className="h-3.5 w-3.5" aria-hidden="true">
                    <path d="m6 6 8 8m0-8-8 8" strokeLinecap="round" />
                  </svg>
                </button>
              )}
            </div>
          </div>
          <pre
            ref={box}
            onScroll={(e) => {
              const el = e.currentTarget;
              stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
            className="flex-1 min-h-[50vh] max-h-[70vh] overflow-auto px-3 pb-3 font-mono text-xs leading-relaxed text-brand-800 dark:text-brand-200 whitespace-pre-wrap break-all"
          >
            {output.length ? output.join("\n") : job ? (tasks[sel ?? -1]?.status === "pending" ? "Not started" : "No Output") : "…"}
          </pre>
        </div>
      </div>
    </div>
  );
}

const isDowngrade = (m: string) => /down to /.test(m) && /older version|cannot go down/.test(m);

// A refused downgrade, with the way to go ahead anyway.
function DowngradeNotice({ message, busy, onConfirm }: { message: string; busy: boolean; onConfirm: () => void }) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 p-3">
      <p className="text-sm text-red-800 dark:text-red-300">{message}</p>
      <div className="flex justify-end">
        <button
          type="button"
          disabled={busy}
          onClick={onConfirm}
          className="text-xs px-3 py-1.5 rounded bg-red-600 text-white font-semibold hover:bg-red-700 disabled:opacity-50"
        >
          {busy ? "Working…" : "Downgrade anyway"}
        </button>
      </div>
    </div>
  );
}

const GIT_URL = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._/-]+$/;

// Branches of a repository, read from the remote. Kept for the session, so a
// dialog opened again shows them at once; typing a URL waits for a pause.
const branchCache = new Map<string, { branches: string[]; default: string | null }>();

function useBranches(url: string, prefer?: string | null, { debounce = 0 }: { debounce?: number } = {}) {
  const u = url.trim().replace(/\/$/, "");
  const cached = branchCache.get(u);
  const [result, setResult] = useState(cached ?? null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
    const hit = branchCache.get(u);
    if (hit) {
      setResult(hit);
      setLoading(false);
      return;
    }
    setResult(null);
    if (!GIT_URL.test(u)) return;
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(() => {
      erpnextApi
        .branches(u)
        .then((r) => {
          branchCache.set(u, r);
          if (!cancelled) setResult(r);
        })
        .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : "Could not read the branches"))
        .finally(() => !cancelled && setLoading(false));
    }, debounce);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [u, debounce]);
  const pick = result ? (prefer && result.branches.includes(prefer) ? prefer : result.default ?? result.branches[0] ?? "") : "";
  return { branches: result?.branches ?? null, suggested: pick, loading, error };
}

function BranchSelect({
  id,
  value,
  onChange,
  branches,
  loading,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  branches: string[] | null;
  loading: boolean;
}) {
  // The current value is always an option, so the field reads right while the
  // full list is still on its way.
  const options = branches ? (value && !branches.includes(value) ? [value, ...branches] : branches) : value ? [value] : [];
  return (
    <div className="flex items-center gap-2">
      <Select id={id} value={value} disabled={!options.length} onChange={(e) => onChange(e.target.value)} className={INPUT + " font-mono flex-1"}>
        {!options.length && <option value="">—</option>}
        {options.map((b) => (
          <option key={b} value={b}>
            {b}
          </option>
        ))}
      </Select>
      {loading && (
        <span role="status" aria-label="Loading branches" className="h-4 w-4 shrink-0 rounded-full border-2 border-brand-300 dark:border-brand-600 border-t-brand-800 dark:border-t-brand-100 animate-spin" />
      )}
    </div>
  );
}

function GetAppDialog({ bench, onClose, onStarted, onSaved }: { bench: Bench; onClose: () => void; onStarted: (j: BenchJob) => void; onSaved: () => void }) {
  const toast = useToast();
  const [url, setUrl] = useState("");
  const [branch, setBranch] = useState("");
  const [busy, setBusy] = useState(false);
  const { branches, suggested, loading, error } = useBranches(url, bench.frappeBranch, { debounce: 500 });
  useEffect(() => setBranch(suggested), [suggested]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const action = bench.kind === "container" ? "add-app" : "get-app";
      const { job } = await erpnextApi.action(bench.name, action, { url: url.trim(), branch: branch.trim() });
      if (job) onStarted(job);
      else onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start");
      setBusy(false);
    }
  }

  return (
    <Modal title={`${bench.kind === "container" ? "Add app" : "Get app"} · ${bench.name}`} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="app-url" className="text-sm font-medium text-brand-700 dark:text-brand-300">
            Git repository
          </label>
          <input
            id="app-url"
            required
            autoFocus
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/frappe/hrms"
            className={INPUT}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="app-branch" className="text-sm font-medium text-brand-700 dark:text-brand-300">
            Branch
          </label>
          <BranchSelect id="app-branch" value={branch} onChange={setBranch} branches={branches} loading={loading} />
          {error && <p className="text-xs text-red-700 dark:text-red-400">{error}</p>}
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN}>
            Cancel
          </button>
          <button type="submit" disabled={busy || !branch} className={BTN_PRIMARY}>
            {busy ? "Starting…" : bench.kind === "container" ? "Add app" : "Get app"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

const SITE_SUFFIX = ".upandecloud.top";

function NewSiteDialog({ bench, onClose, onStarted }: { bench: Bench; onClose: () => void; onStarted: (j: BenchJob) => void }) {
  const toast = useToast();
  const container = bench.kind === "container";
  const choices = bench.apps.map((a) => a.name).filter((a) => a !== "frappe");
  const [site, setSite] = useState("");
  const [apps, setApps] = useState<Set<string>>(new Set(choices.includes("erpnext") ? ["erpnext"] : []));
  const [rootPw, setRootPw] = useState("");
  const [busy, setBusy] = useState(false);

  const slug = site.replace(/^-+|-+$/g, "");
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      // A plain name; the site gets its own subdomain automatically.
      const domain = `${slug}${SITE_SUFFIX}`;
      const { job } = await erpnextApi.action(bench.name, "new-site", {
        site: domain,
        apps: [...apps],
        ...(container ? {} : { dbRootPassword: rootPw }),
      });
      if (job) onStarted(job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start");
      setBusy(false);
    }
  }

  return (
    <Modal title={`New site · ${bench.name}`} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="site-name" className="text-sm font-medium text-brand-700 dark:text-brand-300">
            Site name
          </label>
          <div className="flex items-stretch rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 focus-within:ring-2 focus-within:ring-brand-400 overflow-hidden">
            <input
              id="site-name"
              required
              autoFocus
              value={site}
              onChange={(e) => setSite(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
              placeholder="acme"
              maxLength={40}
              className="flex-1 min-w-0 px-3 py-2 bg-transparent text-sm font-mono text-brand-900 dark:text-brand-50 focus:outline-none"
            />
            <span className="px-3 py-2 text-sm font-mono text-brand-600 dark:text-brand-400 bg-brand-50 dark:bg-brand-900/60 border-l border-brand-300 dark:border-brand-600">
              {SITE_SUFFIX}
            </span>
          </div>
        </div>
        {choices.length > 0 && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">Install apps</legend>
            <div className="grid grid-cols-2 gap-1.5 max-h-48 overflow-y-auto">
              {choices.map((a) => (
                <label key={a} className="flex items-center gap-2 text-sm text-brand-800 dark:text-brand-100">
                  <input
                    type="checkbox"
                    checked={apps.has(a)}
                    onChange={(e) =>
                      setApps((s) => {
                        const n = new Set(s);
                        if (e.target.checked) n.add(a);
                        else n.delete(a);
                        return n;
                      })
                    }
                    className="h-4 w-4 accent-lime-600"
                  />
                  <span className="font-mono text-xs">{a}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}
        {!container && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="db-root" className="text-sm font-medium text-brand-700 dark:text-brand-300">
              MariaDB root password
            </label>
            <input id="db-root" type="password" required value={rootPw} onChange={(e) => setRootPw(e.target.value)} className={INPUT} autoComplete="off" />
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN}>
            Cancel
          </button>
          <button type="submit" disabled={busy || !slug} className={BTN_PRIMARY}>
            {busy ? "Starting…" : "Create site"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Container benches: the branch an app is built from on the next deploy.
function BranchDialog({
  bench,
  app,
  onClose,
  onSaved,
}: {
  bench: Bench;
  app: Bench["apps"][number];
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const current = app.wantBranch ?? app.branch ?? "";
  const [branch, setBranch] = useState(current);
  const [busy, setBusy] = useState(false);
  const { branches, loading, error } = useBranches(app.remote ?? "", current);
  const [downgrade, setDowngrade] = useState<string | null>(null);

  async function save(allowDowngrade = false) {
    setBusy(true);
    try {
      await erpnextApi.action(bench.name, "set-branch", { app: app.name, branch: branch.trim(), ...(allowDowngrade ? { allowDowngrade: true } : {}) });
      onSaved();
    } catch (err) {
      const m = err instanceof Error ? err.message : "Could not change the branch";
      if (!allowDowngrade && isDowngrade(m)) setDowngrade(m);
      else toast.error(m);
      setBusy(false);
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    await save();
  }

  return (
    <Modal title={`Branch · ${app.name}`} onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="app-branch-name" className="text-sm font-medium text-brand-700 dark:text-brand-300">
            Branch
          </label>
          <BranchSelect
            id="app-branch-name"
            value={branch}
            onChange={(v) => {
              setBranch(v);
              setDowngrade(null);
            }}
            branches={branches}
            loading={loading}
          />
          {error && <p className="text-xs text-red-700 dark:text-red-400">{error}</p>}
        </div>
        {downgrade && <DowngradeNotice message={downgrade} busy={busy} onConfirm={() => void save(true)} />}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN}>
            Cancel
          </button>
          <button type="submit" disabled={busy || !branch.trim() || branch === current} className={BTN_PRIMARY}>
            {busy ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// A site's installed apps, and installing one of the bench's other apps.
function SiteAppsDialog({
  bench,
  site,
  onClose,
  onStarted,
}: {
  bench: Bench;
  site: string;
  onClose: () => void;
  onStarted: (j: BenchJob) => void;
}) {
  const toast = useToast();
  const [installed, setInstalled] = useState<string[] | null>(null);
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    erpnextApi
      .siteApps(bench.name, site)
      .then((r) => setInstalled(r.apps))
      .catch((e: unknown) => {
        toast.error(e instanceof Error ? e.message : "Could not read the site's apps");
        setInstalled([]);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bench.name, site]);

  const available = installed ? bench.apps.map((a) => a.name).filter((a) => !installed.includes(a)) : [];

  async function install() {
    if (!pick) return;
    setBusy(true);
    try {
      const { job } = await erpnextApi.action(bench.name, "install-app", { site, app: pick });
      if (job) onStarted(job);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not start");
      setBusy(false);
    }
  }

  return (
    <Modal title={`Apps on ${site}`} onClose={onClose}>
      {installed === null ? (
        <div className="flex flex-col gap-2">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-5 w-full" />
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <ul className="flex flex-wrap gap-2">
            {installed.map((a) => (
              <li key={a} className="px-2 py-1 rounded bg-brand-100 dark:bg-brand-800 text-xs font-mono text-brand-800 dark:text-brand-100">
                {a}
              </li>
            ))}
          </ul>
          {available.length > 0 && (
            <div className="flex items-end gap-2 border-t border-brand-200 dark:border-brand-700 pt-4">
              <div className="flex-1 flex flex-col gap-1.5">
                <label htmlFor="install-app" className="text-sm font-medium text-brand-700 dark:text-brand-300">
                  Install app
                </label>
                <Select id="install-app" value={pick} onChange={(e) => setPick(e.target.value)} className={INPUT}>
                  <option value="">Choose an app</option>
                  {available.map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </Select>
              </div>
              <button type="button" disabled={!pick || busy} onClick={install} className={BTN_PRIMARY + " py-2"}>
                {busy ? "Starting…" : "Install"}
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

type Confirm = { title: string; message: string; label: string; destructive?: boolean; run: () => Promise<{ job?: BenchJob }> };

// Deploy, as Frappe Cloud asks it: which apps to update and which sites to migrate.
function DeployDialog({ bench, onClose, onStarted }: { bench: Bench; onClose: () => void; onStarted: (j: BenchJob) => void }) {
  const toast = useToast();
  // Only an app that was never built has to go in; any other can be left out.
  const forced = new Set(bench.apps.filter((a) => a.pending && !a.commit).map((a) => a.name));
  const [apps, setApps] = useState<Set<string>>(
    new Set(bench.apps.filter((a) => a.pending || a.updateAvailable).map((a) => a.name)),
  );
  const [sites, setSites] = useState<Set<string>>(new Set(bench.sites.map((s) => s.name)));
  const [busy, setBusy] = useState(false);
  const toggle = (set: Set<string>, v: string, on: boolean) => {
    const n = new Set(set);
    if (on) n.add(v);
    else n.delete(v);
    return n;
  };

  const [downgrade, setDowngrade] = useState<string | null>(null);
  async function submit(allowDowngrade = false) {
    setBusy(true);
    try {
      const { job } = await erpnextApi.action(bench.name, "deploy", {
        apps: [...apps],
        sites: [...sites],
        ...(allowDowngrade ? { allowDowngrade: true } : {}),
      });
      if (job) onStarted(job);
    } catch (err) {
      const m = err instanceof Error ? err.message : "Could not start the deploy";
      if (!allowDowngrade && isDowngrade(m)) setDowngrade(m);
      else toast.error(m);
      setBusy(false);
    }
  }

  return (
    <Modal title={`Deploy · ${bench.name}`} onClose={onClose} maxWidthClass="max-w-2xl">
      <div className="flex flex-col gap-5">
        {downgrade && <DowngradeNotice message={downgrade} busy={busy} onConfirm={() => void submit(true)} />}
        <fieldset>
          <legend className="mb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Apps to update</legend>
          <ul className="rounded-lg border border-brand-200 dark:border-brand-700 divide-y divide-brand-100 dark:divide-brand-800">
            {bench.apps.map((a) => (
              <li key={a.name}>
                <label className="flex items-center gap-3 px-3 py-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={apps.has(a.name)}
                    disabled={forced.has(a.name)}
                    onChange={(e) => setApps((s) => toggle(s, a.name, e.target.checked))}
                    className="h-4 w-4 accent-lime-600"
                  />
                  <span className="flex-1 min-w-0 text-sm font-medium text-brand-900 dark:text-brand-50">{a.name}</span>
                  <span className="font-mono text-xs text-brand-600 dark:text-brand-400 whitespace-nowrap">
                    {a.commit ? `${a.branch} ${a.commit}` : "new"} → {a.wantBranch ?? a.branch}
                    {a.latest ? ` ${a.latest}` : ""}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </fieldset>
        <fieldset>
          <legend className="mb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Sites to migrate</legend>
          {bench.sites.length === 0 ? (
            <p className="text-sm text-brand-600 dark:text-brand-400">No sites yet.</p>
          ) : (
            <ul className="rounded-lg border border-brand-200 dark:border-brand-700 divide-y divide-brand-100 dark:divide-brand-800">
              {bench.sites.map((s) => (
                <li key={s.name}>
                  <label className="flex items-center gap-3 px-3 py-2.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={sites.has(s.name)}
                      onChange={(e) => setSites((x) => toggle(x, s.name, e.target.checked))}
                      className="h-4 w-4 accent-lime-600"
                    />
                    <span className="text-sm text-brand-900 dark:text-brand-50">{s.name}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </fieldset>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN}>
            Cancel
          </button>
          <button type="button" disabled={busy || apps.size === 0} onClick={() => void submit()} className={BTN_PRIMARY}>
            {busy ? "Starting…" : "Deploy"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- shared state

// Last answers, kept across pages so moving between them shows data at once
// (refreshed in the background) instead of a blank skeleton each time.
const store: {
  benches: Bench[] | null;
  jobs: BenchJob[];
  resources: BenchResources | null;
  site: Record<string, { apps?: string[]; backups?: { name: string; size: number; modified: number }[] }>;
} = { benches: null, jobs: [], resources: null, site: {} };

// Benches and jobs from the server's bench agent; polls faster while a job runs.
function useBenches() {
  const [benches, setBenches] = useState<Bench[] | null>(store.benches);
  const [jobs, setJobs] = useState<BenchJob[]>(store.jobs);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (fresh = false) => {
    try {
      const [{ benches: list }, { jobs: js }] = await Promise.all([erpnextApi.benches(fresh), erpnextApi.jobs()]);
      store.benches = list;
      store.jobs = js;
      setBenches(list);
      setJobs(js);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not reach the server's benches");
      setBenches((b) => b ?? []);
    }
  }, []);
  useEffect(() => {
    store.jobs = jobs;
  }, [jobs]);
  useEffect(() => {
    void load();
  }, [load]);
  const running = jobs.some((j) => j.status === "running");
  useEffect(() => {
    const t = setInterval(() => void load(), running ? 4000 : 20000);
    return () => clearInterval(t);
  }, [load, running]);
  return { benches, jobs, setJobs, error, load };
}

// Memory/CPU of bench processes and disk use of benches, sites and apps.
function useResources() {
  const [res, setRes] = useState<BenchResources | null>(store.resources);
  useEffect(() => {
    let alive = true;
    const get = () =>
      erpnextApi
        .resources()
        .then((r) => {
          store.resources = r;
          if (alive) setRes(r);
        })
        .catch(() => undefined);
    void get();
    const t = setInterval(get, 10000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  return res;
}

function Bar({ value, max }: { value: number; max: number }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className="h-1.5 w-full rounded-full bg-brand-100 dark:bg-brand-800 overflow-hidden" aria-hidden="true">
      <div className={`h-full rounded-full ${pct > 85 ? "bg-red-500" : pct > 65 ? "bg-amber-500" : "bg-lime-600"}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

function benchUse(res: BenchResources | null, bench: string) {
  const rows = res?.processes.filter((p) => p.bench === bench) ?? [];
  return { memory: rows.reduce((t, p) => t + p.memory, 0), cpu: rows.reduce((t, p) => t + p.cpu, 0), rows };
}

const SIZE_CELL = TD + " text-xs tabular-nums whitespace-nowrap";
const sz = (n: number | null | undefined) => (n == null ? "—" : size(n));

// Typed confirmation for the two actions that take something away.
function TypedConfirm({
  title,
  message,
  word,
  label,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  word: string;
  label: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          if (typed !== word) return;
          setBusy(true);
          await onConfirm();
          setBusy(false);
        }}
      >
        <p className="text-sm text-brand-700 dark:text-brand-300">{message}</p>
        <label className="flex flex-col gap-1.5 text-sm text-brand-800 dark:text-brand-200">
          <span>
            Type <span className="font-mono font-semibold">{word}</span>
          </span>
          <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} className={INPUT + " font-mono"} />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={typed !== word || busy}
            className="px-3 py-1.5 rounded text-xs font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 transition-colors"
          >
            {busy ? "Starting…" : label}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// Dialogs, confirmations and the live job log, shared by every ERPNext page.
function useActions(load: (fresh?: boolean) => Promise<void>, setJobs: React.Dispatch<React.SetStateAction<BenchJob[]>>) {
  const toast = useToast();
  const navigate = useNavigate();
  const location = useLocation();
  // Jobs open as their own page under the bench (or site) they belong to.
  const setOpenJob = (j: Pick<BenchJob, "id" | "bench" | "site" | "title">) => {
    const onSite = location.pathname.startsWith("/erpnext/sites/") && j.site;
    navigate(
      onSite
        ? `/erpnext/sites/${encodeURIComponent(j.bench)}/${encodeURIComponent(j.site!)}/jobs/${j.id}`
        : `/erpnext/benches/${encodeURIComponent(j.bench)}/${isDeploy(j) ? "deploys" : "jobs"}/${j.id}`,
    );
  };
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [dialog, setDialog] = useState<
    | { kind: "get-app"; bench: Bench }
    | { kind: "new-site"; bench: Bench }
    | { kind: "branch"; bench: Bench; app: Bench["apps"][number] }
    | { kind: "site-apps"; bench: Bench; site: string }
    | { kind: "deploy"; bench: Bench }
    | { kind: "patch"; bench: Bench; app: string }
    | { kind: "danger"; bench: Bench; site: string; danger: Danger }
    | { kind: "typed"; bench: Bench; title: string; message: string; word: string; label: string; action: BenchAction; body: Record<string, unknown> }
    | null
  >(null);

  function started(job: BenchJob) {
    setDialog(null);
    setConfirm(null);
    setJobs((js) => [job, ...js.filter((j) => j.id !== job.id)]);
    // Deploys open their page; other jobs run on in place.
    if (isDeploy(job)) setOpenJob(job);
    else toast.success(`${job.title} started`);
  }
  function saved() {
    setDialog(null);
    void load(true);
  }
  async function run(bench: Bench, action: BenchAction, body: Record<string, unknown> = {}) {
    try {
      const { job } = await erpnextApi.action(bench.name, action, body);
      if (job) started(job);
      else saved();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not start");
    }
  }
  function ask(bench: Bench, c: Omit<Confirm, "run"> & { action: BenchAction; body?: Record<string, unknown> }) {
    setConfirm({ ...c, run: () => erpnextApi.action(bench.name, c.action, c.body ?? {}) });
  }

  const ui = (
    <>
      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          message={confirm.message}
          confirmLabel={confirm.label}
          cancelLabel="Cancel"
          destructive={confirm.destructive}
          onConfirm={async () => {
            const c = confirm;
            try {
              const { job } = await c.run();
              if (job) started(job);
              else saved();
            } catch (e) {
              setConfirm(null);
              toast.error(e instanceof Error ? e.message : "Could not start");
            }
          }}
          onCancel={() => setConfirm(null)}
        />
      )}
      {dialog?.kind === "get-app" && <GetAppDialog bench={dialog.bench} onClose={() => setDialog(null)} onStarted={started} onSaved={saved} />}
      {dialog?.kind === "danger" && (
        <DangerDialog bench={dialog.bench} site={dialog.site} danger={dialog.danger} onClose={() => setDialog(null)} onStarted={started} />
      )}
      {dialog?.kind === "patch" && <PatchDialog bench={dialog.bench} app={dialog.app} onClose={() => setDialog(null)} onStarted={started} onSaved={saved} />}
      {dialog?.kind === "deploy" && <DeployDialog bench={dialog.bench} onClose={() => setDialog(null)} onStarted={started} />}
      {dialog?.kind === "typed" && (
        <TypedConfirm
          title={dialog.title}
          message={dialog.message}
          word={dialog.word}
          label={dialog.label}
          onClose={() => setDialog(null)}
          onConfirm={() => run(dialog.bench, dialog.action, dialog.body)}
        />
      )}
      {dialog?.kind === "new-site" && <NewSiteDialog bench={dialog.bench} onClose={() => setDialog(null)} onStarted={started} />}
      {dialog?.kind === "branch" && <BranchDialog bench={dialog.bench} app={dialog.app} onClose={() => setDialog(null)} onSaved={saved} />}
      {dialog?.kind === "site-apps" && (
        <SiteAppsDialog bench={dialog.bench} site={dialog.site} onClose={() => setDialog(null)} onStarted={started} />
      )}
    </>
  );
  return { run, ask, setDialog, setOpenJob, ui };
}

// ---------------------------------------------------------------- building blocks

function StatusChip({ mode }: { mode: Bench["mode"] }) {
  return <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium ${MODE[mode].chip}`}>
    <span className={`h-1.5 w-1.5 rounded-full ${MODE[mode].dot}`} aria-hidden="true" />
    {mode === "dev" ? "Dev server" : MODE[mode].label}
  </span>;
}

function KindChip({ kind }: { kind: Bench["kind"] }) {
  return (
    <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-brand-100 dark:bg-brand-800 text-brand-700 dark:text-brand-200">
      {kind === "container" ? "Container" : "Server"}
    </span>
  );
}

function Tabs({ tabs, active, base }: { tabs: { key: string; label: string; count?: number }[]; active: string; base: string }) {
  return (
    <nav role="tablist" className="flex gap-5 w-full min-w-0 overflow-x-auto overflow-y-hidden scrollbar-hide self-stretch items-end">
      {tabs.map((t) => (
        <NavLink
          key={t.key}
          role="tab"
          aria-selected={t.key === active}
          to={`${base}/${t.key}`}
          className={`-mb-px pb-3 pt-1 text-sm whitespace-nowrap border-b-2 transition-colors ${
            t.key === active
              ? "border-brand-900 dark:border-brand-50 text-brand-900 dark:text-brand-50 font-medium"
              : "border-transparent text-brand-600 dark:text-brand-400 hover:text-brand-900 dark:hover:text-brand-100"
          }`}
        >
          {t.label}
          {t.count !== undefined && <span className="ml-1.5 text-xs text-brand-600 dark:text-brand-400 tabular-nums">{t.count}</span>}
        </NavLink>
      ))}
    </nav>
  );
}

function ListTable({ head, children, empty }: { head: string[]; children: React.ReactNode; empty?: string | false }) {
  return (
    <div className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 overflow-x-auto">
      <table className="w-full">
        <thead className="border-b border-brand-200 dark:border-brand-700">
          <tr>
            {head.map((h, i) => (
              <th key={i} className={TH}>
                {h || <span className="sr-only">Actions</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-brand-100 dark:divide-brand-800">
          {empty ? (
            <tr>
              <td colSpan={head.length} className="px-4 py-8 text-center text-sm text-brand-600 dark:text-brand-400">
                {empty}
              </td>
            </tr>
          ) : (
            children
          )}
        </tbody>
      </table>
    </div>
  );
}


function PageHead({
  crumbs,
  title,
  chips,
  actions,
  tabs,
  search,
  onSearch,
  subtitle,
  toolbar,
}: {
  crumbs: Crumb[];
  title?: string;
  chips?: React.ReactNode;
  actions?: React.ReactNode;
  tabs?: React.ReactNode;
  search?: string;
  onSearch?: (q: string) => void;
  subtitle?: React.ReactNode;
  toolbar?: React.ReactNode;
}) {
  return (
    <>
      <SectionTabs crumbs={crumbs} />
      {!title && !tabs && (onSearch || actions) && (
        <div className="mb-3 shrink-0 flex items-center justify-between gap-3">
          {onSearch ? (
            <div className="relative w-full max-w-xs">
              <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-brand-500">
                <path fillRule="evenodd" d="M9 3.5a5.5 5.5 0 1 0 3.4 9.83l3.13 3.14a.75.75 0 1 0 1.06-1.06l-3.13-3.14A5.5 5.5 0 0 0 9 3.5ZM5 9a4 4 0 1 1 8 0 4 4 0 0 1-8 0Z" clipRule="evenodd" />
              </svg>
              <input
                type="search"
                aria-label="Search"
                placeholder="Search"
                value={search ?? ""}
                onChange={(e) => onSearch(e.target.value)}
                className="w-full pl-8 pr-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-900 text-sm text-brand-900 dark:text-brand-50 placeholder:text-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-400"
              />
            </div>
          ) : (
            <span />
          )}
          {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
        </div>
      )}
      {tabs ? (
        <>
          <header className="mb-4 shrink-0 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2.5 min-w-0">
                  {title && <h1 className="text-2xl font-semibold text-brand-900 dark:text-brand-50 truncate">{title}</h1>}
                  {chips}
                </div>
                {subtitle && <p className="mt-0.5 text-xs text-brand-600 dark:text-brand-400 truncate">{subtitle}</p>}
              </div>
            </div>
            {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
          </header>
          <div className="mb-3 shrink-0 border-b border-brand-200 dark:border-brand-700 flex">{tabs}</div>
          {toolbar && <div className="mb-3 shrink-0 flex flex-wrap items-center justify-end gap-2">{toolbar}</div>}
        </>
      ) : title && (
        <div className="mb-4 shrink-0 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            {title && <h1 className="text-xl font-semibold text-brand-900 dark:text-brand-50 truncate">{title}</h1>}
            {chips}
          </div>
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </div>
      )}
    </>
  );
}

function RescanButton({ onScan }: { onScan: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      aria-label="Refresh"
      title="Refresh"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await onScan();
        setBusy(false);
      }}
      className="inline-flex h-8 w-8 items-center justify-center rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 hover:bg-brand-100 dark:hover:bg-brand-800 disabled:opacity-50 transition-colors"
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={`h-4 w-4 ${busy ? "animate-spin" : ""}`}>
        <path d="M20 11a8 8 0 0 0-14.7-4.4L4 8M4 4v4h4M4 13a8 8 0 0 0 14.7 4.4L20 16m0 4v-4h-4" />
      </svg>
    </button>
  );
}

function ErrorBar({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p className="mb-4 text-sm text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded px-4 py-3 border border-red-200 dark:border-red-800">
      {error}
    </p>
  );
}

function duration(sec: number) {
  const t = Math.max(0, Math.round(sec));
  if (t < 60) return `${t}s`;
  if (t < 3600) return `${Math.floor(t / 60)}m ${t % 60}s`;
  return `${Math.floor(t / 3600)}h ${Math.floor((t % 3600) / 60)}m`;
}

function when(ts: number) {
  const d = new Date(ts * 1000);
  const today = new Date().toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return today ? `Today, ${time}` : `${d.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function JobStatus({ status, deploy = false }: { status: BenchJob["status"]; deploy?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium ${JOB_CHIP[status]}`}>
      {status === "running" && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />}
      {status === "running" ? (deploy ? "Deploying" : "Running") : status === "done" ? "Success" : status === "cancelled" ? "Cancelled" : "Failure"}
    </span>
  );
}

const STATUS_FILTER = { running: "Running", done: "Success", failed: "Failure", cancelled: "Cancelled" } as const;

function JobsList({
  jobs,
  onOpen,
  empty,
  deploys = false,
  showSite = false,
  actions,
}: {
  jobs: BenchJob[];
  onOpen: (j: BenchJob) => void;
  empty: string;
  deploys?: boolean;
  showSite?: boolean;
  actions?: React.ReactNode;
}) {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [type, setType] = useState("");
  const [, tick] = useState(0);
  const running = jobs.some((j) => j.status === "running");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
  const types = [...new Set(jobs.map(jobType))].sort();
  const shown = jobs.filter(
    (j) => (!status || j.status === status) && (!type || jobType(j) === type) && matches(q, j.title, j.site ?? "", j.by ?? ""),
  );
  const now = Date.now() / 1000;
  const head = deploys
    ? ["Deploy", "Status", "Deployed By", "Duration"]
    : ["Job Type", "Status", ...(showSite ? ["Site"] : []), "Duration", "Created By", ""];
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {!deploys && (
          <div className="relative w-64 max-w-full">
            <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-4 w-4 text-brand-500">
              <path fillRule="evenodd" d="M9 3.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM2 9a7 7 0 1 1 12.45 4.39l3.08 3.08a.75.75 0 1 1-1.06 1.06l-3.08-3.08A7 7 0 0 1 2 9Z" clipRule="evenodd" />
            </svg>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search jobs" className={INPUT + " pl-8 py-1.5"} />
          </div>
        )}
        <div className="w-36 shrink-0"><Select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status" className={INPUT + " py-1.5"}>
          <option value="">Status</option>
          {Object.entries(STATUS_FILTER).map(([k, v]) => (
            <option key={k} value={k}>
              {deploys && k === "running" ? "Deploying" : v}
            </option>
          ))}
        </Select></div>
        {!deploys && (
          <div className="w-56 shrink-0"><Select value={type} onChange={(e) => setType(e.target.value)} aria-label="Type" className={INPUT + " py-1.5"}>
            <option value="">Type</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </Select></div>
        )}
        {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
      </div>
      <ListTable head={head} empty={shown.length === 0 && (jobs.length ? "Nothing matches." : empty)}>
        {shown.map((j) => (
          <tr key={j.id} onClick={() => onOpen(j)} className="cursor-pointer hover:bg-brand-50 dark:hover:bg-brand-800/40 transition-colors">
            <td className={TD + " font-medium max-w-[32rem] truncate"} title={j.title}>
              {deploys ? (
                <>
                  Deploy on {longDate(j.startedAt)}
                  <span className="ml-2 text-xs font-normal text-brand-500">{j.title.replace(/^Deploy\s*/, "")}</span>
                </>
              ) : (
                jobType(j)
              )}
            </td>
            <td className={TD}>
              <JobStatus status={j.status} deploy={deploys} />
            </td>
            {!deploys && showSite && <td className={TD + " truncate max-w-[16rem]"}>{j.site ?? ""}</td>}
            {deploys && <td className={TD}>{j.by || "System"}</td>}
            <td className={TD + " tabular-nums whitespace-nowrap"}>{duration((j.finishedAt ?? now) - j.startedAt)}</td>
            {!deploys && <td className={TD}>{j.by || "System"}</td>}
            {!deploys && (
              <td className={TD + " text-right whitespace-nowrap text-brand-600 dark:text-brand-400"} title={longDate(j.startedAt)}>
                {ago(j.startedAt)}
              </td>
            )}
          </tr>
        ))}
      </ListTable>
    </div>
  );
}

type MenuItem = { label: string; onClick?: () => void; href?: string; danger?: boolean; disabled?: boolean };

const MENU_ICONS: [RegExp, string][] = [
  [/visit|repo|open/i, "M11 3h6v6m0-6-8 8M8 5H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-3"],
  [/uninstall|remove|delete|drop/i, "M4 6h12M8 6V4h4v2m-6 0 1 10h6l1-10"],
  [/^stop/i, "M6 6h8v8H6z"],
  [/restart|fetch|check|refresh/i, "M4 10a6 6 0 0 1 10.5-4M16 10a6 6 0 0 1-10.5 4M14 3v3h-3M6 17v-3h3"],
  [/^start/i, "M7 5v10l8-5z"],
  [/branch/i, "M6 4v12M6 8a4 4 0 0 0 4 4h2a2 2 0 0 1 2 2M14 4a2 2 0 1 1 0 4 2 2 0 0 1 0-4"],
  [/patch/i, "M7 13 13 7m-8 8-1-1a3 3 0 0 1 0-4l6-6a3 3 0 0 1 4 0l1 1a3 3 0 0 1 0 4l-6 6a3 3 0 0 1-4 0Z"],
  [/login|admin/i, "M12 8a3 3 0 1 1-6 0 3 3 0 0 1 6 0Zm-1.5 2.5L16 16m-2-2 1.5-1.5"],
  [/restore/i, "M4 10a6 6 0 1 0 2-4.5M4 4v3h3"],
  [/bench|actions/i, "M4 5h12M4 10h12M4 15h12"],
];

function MenuIcon({ label }: { label: string }) {
  const d = MENU_ICONS.find(([re]) => re.test(label))?.[1];
  return (
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-4 w-4 shrink-0 opacity-70">
      {d && <path d={d} />}
    </svg>
  );
}

// "⋯" button with a small menu, drawn over the page so table edges never clip it.
function RowMenu({ items, label }: { items: (MenuItem | false | null | undefined)[]; label: string }) {
  const list = items.filter(Boolean) as MenuItem[];
  const btn = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ top?: number; bottom?: number; right: number } | null>(null);
  useEffect(() => {
    if (!at) return;
    const close = () => setAt(null);
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    document.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [at]);
  const item = "flex w-full items-center gap-2 text-left px-2 h-8 text-[13px] rounded-md whitespace-nowrap transition-colors disabled:opacity-40 disabled:pointer-events-none";
  return (
    <>
      <button
        ref={btn}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!at}
        onClick={(e) => {
          e.stopPropagation();
          if (at) return setAt(null);
          const r = btn.current!.getBoundingClientRect();
          const tall = list.length * 32 + 12;
          const right = window.innerWidth - r.right;
          // Open upward when there is no room below.
          setAt(r.bottom + tall + 8 > window.innerHeight ? { bottom: window.innerHeight - r.top + 2, right } : { top: r.bottom + 2, right });
        }}
        className="inline-flex h-7 w-7 items-center justify-center rounded text-brand-600 dark:text-brand-400 hover:bg-brand-100 dark:hover:bg-brand-800 hover:text-brand-900 dark:hover:text-brand-100"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" className="h-4 w-4">
          <path d="M4 10a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Zm7.5 0a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0ZM19 10a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0Z" />
        </svg>
      </button>
      {at &&
        createPortal(
          <div
            className="fixed inset-0 z-[130]"
            onClick={(e) => {
              e.stopPropagation();
              setAt(null);
            }}
          >
            <div
              role="menu"
              style={{ top: at.top, bottom: at.bottom, right: at.right }}
              onClick={(e) => e.stopPropagation()}
              className="absolute min-w-[10rem] max-w-[16rem] rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 p-1 shadow-xl"
            >
              {list.map((m) =>
                m.href ? (
                  <a
                    key={m.label}
                    role="menuitem"
                    href={m.href}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => setAt(null)}
                    className={item + " text-brand-800 dark:text-brand-100 hover:bg-brand-100 dark:hover:bg-brand-800"}
                  >
                    <MenuIcon label={m.label} />
                    {m.label}
                  </a>
                ) : (
                  <button
                    key={m.label}
                    role="menuitem"
                    type="button"
                    disabled={m.disabled}
                    onClick={() => {
                      setAt(null);
                      m.onClick?.();
                    }}
                    className={
                      item +
                      (m.danger
                        ? " text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30"
                        : " text-brand-800 dark:text-brand-100 hover:bg-brand-100 dark:hover:bg-brand-800")
                    }
                  >
                    <MenuIcon label={m.label} />
                    {m.label}
                  </button>
                ),
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

// Result of "Fetch latest updates" for one app, shown in its row.
function UpdateStatus({ app, result }: { app: Bench["apps"][number]; result?: Bench["apps"][number] | "checking" }) {
  if (result === "checking")
    return <span role="status" aria-label="Checking" className="inline-block h-3.5 w-3.5 rounded-full border-2 border-brand-300 dark:border-brand-600 border-t-brand-800 dark:border-t-brand-100 animate-spin" />;
  const a = result ?? app;
  if (a.updateAvailable || (a.behind ?? 0) > 0)
    return <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 whitespace-nowrap">Update available</span>;
  // Known when checked now, or from the last check (container: latest commit
  // on the branch; server bench: commits behind after the last fetch).
  if (result || a.latest || a.behind != null)
    return <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400 whitespace-nowrap">Up to date</span>;
  return <span role="status" aria-label="Checking" className="inline-block h-3.5 w-3.5 rounded-full border-2 border-brand-300 dark:border-brand-600 border-t-brand-800 dark:border-t-brand-100 animate-spin" />;
}

function PatchDialog({ bench, app, onClose, onStarted, onSaved }: { bench: Bench; app: string; onClose: () => void; onStarted: (j: BenchJob) => void; onSaved: () => void }) {
  const toast = useToast();
  const [url, setUrl] = useState("");
  const [patch, setPatch] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Apply patch · ${app}`} onClose={onClose} maxWidthClass="max-w-2xl">
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const { job } = await erpnextApi.action(bench.name, "apply-patch", url.trim() ? { app, url: url.trim() } : { app, patch });
            if (job) onStarted(job);
            else onSaved();
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not apply the patch");
            setBusy(false);
          }
        }}
      >
        <label className="flex flex-col gap-1.5 text-sm text-brand-800 dark:text-brand-200">
          Patch link
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://github.com/owner/repo/commit/abc123.patch"
            className={INPUT + " font-mono"}
          />
        </label>
        <label className="flex flex-col gap-1.5 text-sm text-brand-800 dark:text-brand-200">
          Or paste the patch
          <textarea
            value={patch}
            onChange={(e) => setPatch(e.target.value)}
            disabled={!!url.trim()}
            rows={12}
            spellCheck={false}
            placeholder="diff --git a/... b/..."
            className={INPUT + " font-mono text-xs disabled:opacity-50"}
          />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN}>
            Cancel
          </button>
          <button type="submit" disabled={busy || (!url.trim() && !patch.trim())} className={BTN_PRIMARY}>
            {busy ? "Applying…" : "Apply patch"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

type Danger = { title: string; message: string; label: string; action: BenchAction; body?: Record<string, unknown> };

function DangerDialog({ bench, site, danger, onClose, onStarted }: { bench: Bench; site: string; danger: Danger; onClose: () => void; onStarted: (j: BenchJob) => void }) {
  const toast = useToast();
  const [typed, setTyped] = useState("");
  const [root, setRoot] = useState("");
  const [busy, setBusy] = useState(false);
  const needRoot = bench.kind === "host";
  return (
    <Modal title={danger.title} onClose={onClose}>
      <form
        className="flex flex-col gap-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            const body = { site, ...danger.body, ...(needRoot ? { dbRootPassword: root } : {}) };
            const { job } = await erpnextApi.action(bench.name, danger.action, body);
            if (job) onStarted(job);
          } catch (err) {
            toast.error(err instanceof Error ? err.message : "Could not start");
            setBusy(false);
          }
        }}
      >
        <p className="text-sm text-brand-700 dark:text-brand-300">{danger.message}</p>
        {needRoot && (
          <label className="flex flex-col gap-1.5 text-sm text-brand-800 dark:text-brand-200">
            MariaDB root password
            <input type="password" autoComplete="off" value={root} onChange={(e) => setRoot(e.target.value)} className={INPUT} />
          </label>
        )}
        <label className="flex flex-col gap-1.5 text-sm text-brand-800 dark:text-brand-200">
          <span>
            Type <span className="font-mono font-semibold">{site}</span>
          </span>
          <input value={typed} onChange={(e) => setTyped(e.target.value)} className={INPUT + " font-mono"} />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={BTN}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy || typed !== site || (needRoot && !root)}
            className="px-3 py-1.5 rounded text-xs font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-50 transition-colors"
          >
            {busy ? "Starting…" : danger.label}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function size(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function siteUrl(bench: Bench, site: string) {
  if (bench.kind === "container" || site.includes(".")) return `https://${site}`;
  return bench.name === "lab" && site === "erp" ? "https://erp.upandecloud.top" : null;
}

// Where you are, in the top bar: ERPNext home › Benches › bench › site › tab.
const ERP_HOME: Crumb = {
  label: (
    <span className="inline-flex items-center" title="ERPNext home">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-4 w-4">
        <path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1Z" />
      </svg>
      <span className="sr-only">ERPNext home</span>
    </span>
  ),
  to: "/erpnext",
};

function SectionTabs({ crumbs }: { crumbs: Crumb[] }) {
  return (
    <TopBarSlot>
      <Breadcrumbs items={[ERP_HOME, ...(crumbs.length ? crumbs : [{ label: "ERPNext" }])]} size="text-sm" />
    </TopBarSlot>
  );
}

// ---------------------------------------------------------------- Benches

// ERPNext home (the home icon): what the benches, sites, apps and processes use.
export function ErpnextHomePage() {
  return <ErpnextBenchesPage home />;
}

// One line in a KPI panel: name and detail on the left, a figure on the right.
function PanelRow({ title, detail, value, bar, onClick }: { title: React.ReactNode; detail?: React.ReactNode; value?: React.ReactNode; bar?: React.ReactNode; onClick?: () => void }) {
  return (
    <li>
      <button
        type="button"
        disabled={!onClick}
        onClick={onClick}
        className="w-full text-left px-5 py-3 flex flex-col gap-1.5 hover:bg-brand-50 dark:hover:bg-brand-800/40 disabled:hover:bg-transparent transition-colors"
      >
        <span className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="block text-sm font-medium text-brand-900 dark:text-brand-50 truncate">{title}</span>
            {detail && <span className="block text-xs text-brand-600 dark:text-brand-400 truncate">{detail}</span>}
          </span>
          {value !== undefined && <span className="shrink-0 text-sm tabular-nums text-brand-900 dark:text-brand-50">{value}</span>}
        </span>
        {bar}
      </button>
    </li>
  );
}

const matches = (q: string, ...fields: (string | null | undefined)[]) =>
  !q.trim() || fields.some((f) => f?.toLowerCase().includes(q.trim().toLowerCase()));

function Kpi({ onClick, label, value, sub, bar }: { onClick: () => void; label: string; value: React.ReactNode; sub?: React.ReactNode; bar?: React.ReactNode }) {
  const body = (
    <>
      <p className="text-[11px] uppercase tracking-wide text-brand-600 dark:text-brand-400 truncate">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums text-brand-900 dark:text-brand-50 truncate">{value}</p>
      {sub && <p className="mt-0.5 text-xs text-brand-600 dark:text-brand-400 truncate">{sub}</p>}
      {bar && <div className="mt-2">{bar}</div>}
    </>
  );
  return (
    <button
      type="button"
      onClick={onClick}
      className="text-left rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 px-3 py-3 min-w-0 hover:border-brand-400 dark:hover:border-brand-500 transition-colors"
    >
      {body}
    </button>
  );
}

type Panel = "benches" | "sites" | "apps" | "deploys" | "memory" | "cpu" | "disk";

export function ErpnextBenchesPage({ home = false }: { home?: boolean }) {
  const navigate = useNavigate();
  const [q, setQ] = useState("");
  const [panel, setPanel] = useState<Panel | null>(null);
  const { benches, jobs, error, load, setJobs } = useBenches();
  const res = useResources();
  const siteSizes = res
    ? Object.entries(res.disk)
        .flatMap(([b, d]) => Object.entries(d.sites).map(([site, u]) => ({ bench: b, site, database: u.database ?? 0, files: u.files ?? 0 })))
        .sort((x, y) => y.database + y.files - (x.database + x.files))
        .slice(0, 8)
    : [];
  const appSizes = res
    ? Object.entries(res.disk)
        .flatMap(([b, d]) => Object.entries(d.apps).map(([app, n]) => ({ bench: b, app, size: n ?? 0 })))
        .sort((x, y) => y.size - x.size)
        .slice(0, 8)
    : [];
  const diskTotal = res ? Object.values(res.disk).reduce((t, d) => t + (d.total ?? 0), 0) : 0;
  const { ui, setOpenJob, run, ask } = useActions(load, setJobs);
  const benchMenu = (b: Bench): MenuItem[] => {
    const busy = b.busy || jobs.some((j) => j.bench === b.name && j.status === "running");
    const canStart = b.mode === "stopped" && (b.kind === "container" ? !!b.release : !!b.production);
    return [
      canStart && { label: b.kind === "container" ? "Start" : "Start production", disabled: busy, onClick: () => void run(b, "start") },
      b.mode === "stopped" && b.kind === "host" && { label: "Start development", disabled: busy, onClick: () => void run(b, "start-dev") },
      b.mode === "production" && {
        label: "Restart",
        disabled: busy,
        onClick: () => ask(b, { title: `Restart ${b.name}?`, message: "Sites on this bench reload; open requests may fail for a few seconds.", label: "Restart", action: "restart" }),
      },
      b.mode === "production" && {
        label: "Stop",
        danger: true,
        disabled: busy,
        onClick: () => ask(b, { title: `Stop ${b.name}?`, message: "Every site on this bench goes offline until it is started again.", label: "Yes, stop", destructive: true, action: "stop" }),
      },
      b.mode === "dev" && {
        label: "Stop development",
        danger: true,
        disabled: busy,
        onClick: () => ask(b, { title: "Stop development?", message: `bench start for ${b.name} stops, and its sites go offline.`, label: "Yes, stop", destructive: true, action: "stop-dev" }),
      },
      { label: "All actions", onClick: () => navigate(`/erpnext/benches/${encodeURIComponent(b.name)}/actions`) },
    ].filter(Boolean) as MenuItem[];
  };
  return (
    <div className="flex flex-col min-h-0 flex-1">
      <PageHead
        crumbs={home ? [] : [{ label: "Benches" }]}
        actions={home ? undefined : <RescanButton onScan={() => load(true)} />}
        search={q}
        onSearch={home ? undefined : setQ}
      />
      <ErrorBar error={error} />
      {benches === null ? (
        <SkeletonTable columns={["Bench", "Status", "Version", "Apps", "Sites"]} rows={3} />
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto scrollbar-hide pb-6 flex flex-col gap-4 [&>*]:shrink-0">
        {home && (() => {
          const bs = benches;
          const running = bs.filter((b) => b.mode !== "stopped").length;
          const sitesAll = bs.flatMap((b) => b.sites.map((x) => ({ b, x })));
          const activeSites = sitesAll.filter(({ b, x }) => b.mode !== "stopped" && !x.maintenance).length;
          const appsAll = bs.reduce((t, b) => t + b.apps.length, 0);
          const updates = bs.reduce((t, b) => t + b.apps.filter((a) => a.updateAvailable || (a.behind ?? 0) > 0).length, 0);
          const deploys = jobs.filter((j) => !j.site);
          const runningJobs = jobs.filter((j) => j.status === "running").length;
          const failed = deploys.filter((j) => j.status === "failed").length;
          return (
            <div className="flex items-start gap-2">
              <div className="flex-1 min-w-0 grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-2">
                <Kpi onClick={() => setPanel("benches")} label="Benches" value={bs.length} sub={`${running} running`} />
                <Kpi onClick={() => setPanel("sites")} label="Sites" value={sitesAll.length} sub={`${activeSites} active`} />
                <Kpi onClick={() => setPanel("apps")} label="Apps" value={appsAll} sub={updates ? `${updates} with updates` : "Up to date"} />
                <Kpi
                  onClick={() => setPanel("deploys")}
                  label="Deploys"
                  value={deploys.length}
                  sub={runningJobs ? `${runningJobs} running` : failed ? `${failed} failed` : deploys[0] ? `last ${ago(deploys[0].startedAt)}` : "None yet"}
                />
                <Kpi
                  onClick={() => setPanel("memory")}
                  label="Memory"
                  value={res ? size(res.server.memoryUsed) : "…"}
                  sub={res ? `${size(res.server.memoryTotal - res.server.memoryUsed)} free` : undefined}
                  bar={res && <Bar value={res.server.memoryUsed} max={res.server.memoryTotal} />}
                />
                <Kpi
                  onClick={() => setPanel("cpu")}
                  label="CPU load"
                  value={res ? res.server.load[0].toFixed(2) : "…"}
                  sub={res ? `of ${res.server.cpus} cores` : undefined}
                  bar={res && <Bar value={res.server.load[0]} max={res.server.cpus} />}
                />
                <Kpi onClick={() => setPanel("disk")} label="Disk" value={res && diskTotal ? size(diskTotal) : "…"} sub="all benches" />
              </div>
              <RescanButton onScan={() => load(true)} />
            </div>
          );
        })()}
        <ListTable head={["Bench", "Status", "Version", "Apps", "Sites", "Memory", "CPU", "Disk", "Runs on", ""]} empty={benches.length === 0 && "No benches on this server."}>
          {benches.filter((b) => matches(q, b.name, b.kind)).map((b) => (
            <tr
              key={b.name}
              onClick={() => navigate(`/erpnext/benches/${encodeURIComponent(b.name)}`)}
              className="cursor-pointer hover:bg-brand-50 dark:hover:bg-brand-800/40 transition-colors"
            >
              <td className={TD}>
                <p className="font-medium">{b.name}</p>
              </td>
              <td className={TD}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <StatusChip mode={b.mode} />
                  {(b.pendingDeploy || b.apps.some((a) => a.updateAvailable || (a.behind ?? 0) > 0)) && (
                    <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300">
                      Update available
                    </span>
                  )}
                </div>
              </td>
              <td className={TD + " text-xs"}>
                {b.frappeVersion ?? "—"} <span className="font-mono text-brand-600 dark:text-brand-400">{b.frappeBranch ?? ""}</span>
              </td>
              <td className={TD + " tabular-nums"}>{b.apps.length}</td>
              <td className={TD + " tabular-nums"}>{b.sites.length}</td>
              <td className={SIZE_CELL}>{res ? (benchUse(res, b.name).memory ? size(benchUse(res, b.name).memory) : "—") : "…"}</td>
              <td className={SIZE_CELL}>{res ? (benchUse(res, b.name).rows.length ? `${benchUse(res, b.name).cpu.toFixed(1)}%` : "—") : "…"}</td>
              <td className={SIZE_CELL}>{res ? sz(res.disk[b.name]?.total) : "…"}</td>
              <td className={TD}>
                <KindChip kind={b.kind} />
              </td>
              <td className="px-4 py-2 text-right">
                <RowMenu label={`${b.name} actions`} items={benchMenu(b)} />
              </td>
            </tr>
          ))}
        </ListTable>
        {home && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
          <div>
            <h2 className="mb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Largest sites</h2>
            <ListTable head={["Site", "Bench", "Database", "Files"]} empty={res !== null && siteSizes.length === 0 && "Measuring…"}>
              {siteSizes.map((x) => (
                <tr
                  key={`${x.bench}/${x.site}`}
                  onClick={() => navigate(`/erpnext/sites/${encodeURIComponent(x.bench)}/${encodeURIComponent(x.site)}`)}
                  className="cursor-pointer hover:bg-brand-50 dark:hover:bg-brand-800/40 transition-colors"
                >
                  <td className={TD + " font-medium truncate max-w-[14rem]"}>{x.site}</td>
                  <td className={TD}>{x.bench}</td>
                  <td className={SIZE_CELL}>{size(x.database)}</td>
                  <td className={SIZE_CELL}>{size(x.files)}</td>
                </tr>
              ))}
            </ListTable>
          </div>
          <div>
            <h2 className="mb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Largest apps</h2>
            <ListTable head={["App", "Bench", "Size"]} empty={res !== null && appSizes.length === 0 && "Measuring…"}>
              {appSizes.map((x) => (
                <tr
                  key={`${x.bench}/${x.app}`}
                  onClick={() => navigate(`/erpnext/benches/${encodeURIComponent(x.bench)}/apps`)}
                  className="cursor-pointer hover:bg-brand-50 dark:hover:bg-brand-800/40 transition-colors"
                >
                  <td className={TD + " font-medium"}>{x.app}</td>
                  <td className={TD}>{x.bench}</td>
                  <td className={SIZE_CELL}>{size(x.size)}</td>
                </tr>
              ))}
            </ListTable>
          </div>
        </div>
        )}
        </div>
      )}
      {home && benches && (() => {
        const go = (to: string) => {
          setPanel(null);
          navigate(to);
        };
        const byBench = benches.map((b) => ({ b, ...benchUse(res, b.name) }));
        const maxBenchMem = Math.max(0, ...byBench.map((x) => x.memory));
        const maxBenchCpu = Math.max(0, ...byBench.map((x) => x.cpu));
        const allSites = benches
          .flatMap((b) => b.sites.map((x) => ({ b, x })))
          .sort((p, q2) => siteRank(p.b, p.x) - siteRank(q2.b, q2.x) || p.x.name.localeCompare(q2.x.name));
        const hasUpdate = (a: Bench["apps"][number]) => !!(a.updateAvailable || (a.behind ?? 0) > 0);
        const allApps = benches.flatMap((b) => b.apps.map((a) => ({ b, a }))).sort((x, y) => Number(hasUpdate(y.a)) - Number(hasUpdate(x.a)));
        const disks = benches.map((b) => ({ b, total: res?.disk[b.name]?.total ?? 0 })).sort((x, y) => y.total - x.total);
        const maxDisk = disks[0]?.total ?? 0;
        const titles: Record<Panel, string> = { benches: "Benches", sites: "Sites", apps: "Apps", deploys: "Deploys", memory: "Memory", cpu: "CPU load", disk: "Disk" };
        const list = "divide-y divide-brand-100 dark:divide-brand-800 -mx-5";
        return (
          <Drawer
            open={panel !== null}
            onClose={() => setPanel(null)}
            title={panel ? titles[panel] : ""}
            subtitle={
              (panel === "benches" || panel === "disk") && (
                <button type="button" onClick={() => go("/erpnext/benches")} className="hover:underline">
                  Open benches
                </button>
              )
            }
          >
            {panel === "benches" && (
              <ul className={list}>
                {benches.map((b) => (
                  <PanelRow
                    key={b.name}
                    title={b.name}
                    detail={`${b.mode === "dev" ? "Dev server" : MODE[b.mode].label} · ${b.kind === "container" ? "Container" : "Server"} · ${b.sites.length} sites · ${b.apps.length} apps`}
                    value={res ? (benchUse(res, b.name).memory ? size(benchUse(res, b.name).memory) : "—") : "…"}
                    onClick={() => go(`/erpnext/benches/${encodeURIComponent(b.name)}`)}
                  />
                ))}
              </ul>
            )}
            {panel === "sites" && (
              <ul className={list}>
                {allSites.map(({ b, x }) => {
                  const u = res?.disk[b.name]?.sites[x.name];
                  return (
                    <PanelRow
                      key={`${b.name}/${x.name}`}
                      title={x.name}
                      detail={`${b.name} · ${b.mode === "stopped" ? "Inactive" : x.maintenance ? "Maintenance" : "Active"}`}
                      value={u ? sz((u.database ?? 0) + (u.files ?? 0)) : "—"}
                      onClick={() => go(`/erpnext/sites/${encodeURIComponent(b.name)}/${encodeURIComponent(x.name)}`)}
                    />
                  );
                })}
              </ul>
            )}
            {panel === "apps" && (
              <ul className={list}>
                {allApps.map(({ b, a }) => (
                  <PanelRow
                    key={`${b.name}/${a.name}`}
                    title={a.name}
                    detail={`${b.name} · ${a.wantBranch ?? a.branch ?? "—"}${hasUpdate(a) ? " · Update available" : ""}`}
                    value={sz(res?.disk[b.name]?.apps[a.name])}
                    onClick={() => go(`/erpnext/benches/${encodeURIComponent(b.name)}/apps`)}
                  />
                ))}
              </ul>
            )}
            {panel === "deploys" &&
              (jobs.length === 0 ? (
                <p className="py-8 text-center text-sm text-brand-600 dark:text-brand-400">None yet.</p>
              ) : (
                <ul className={list}>
                  {jobs.map((j) => (
                    <PanelRow
                      key={j.id}
                      title={j.title}
                      detail={`${j.site ? `${j.bench} · ${j.site}` : j.bench} · ${ago(j.startedAt)}`}
                      value={
                        <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${JOB_CHIP[j.status]}`}>
                          {j.status === "running" ? (isDeploy(j) ? "Deploying" : "Running") : j.status === "done" ? "Success" : j.status === "cancelled" ? "Cancelled" : "Failure"}
                        </span>
                      }
                      onClick={() => {
                        setPanel(null);
                        setOpenJob(j);
                      }}
                    />
                  ))}
                </ul>
              ))}
            {panel === "memory" && (
              <>
                {res && (
                  <div className="mb-4 flex flex-col gap-1.5">
                    <div className="flex justify-between text-sm">
                      <span className="text-brand-600 dark:text-brand-400">{size(res.server.memoryTotal - res.server.memoryUsed)} free</span>
                      <span className="tabular-nums text-brand-900 dark:text-brand-50">
                        {size(res.server.memoryUsed)} / {size(res.server.memoryTotal)}
                      </span>
                    </div>
                    <Bar value={res.server.memoryUsed} max={res.server.memoryTotal} />
                  </div>
                )}
                <ul className={list}>
                  {byBench.sort((x, y) => y.memory - x.memory).map((x) => (
                    <PanelRow
                      key={x.b.name}
                      title={x.b.name}
                      detail={x.b.kind === "container" ? "Container" : "Server"}
                      value={x.memory ? size(x.memory) : "—"}
                      bar={<Bar value={x.memory} max={maxBenchMem} />}
                      onClick={() => go(`/erpnext/benches/${encodeURIComponent(x.b.name)}`)}
                    />
                  ))}
                </ul>
              </>
            )}
            {panel === "cpu" && (
              <>
                {res && (
                  <div className="mb-4 flex flex-col gap-1.5">
                    <div className="flex justify-between text-sm">
                      <span className="text-brand-600 dark:text-brand-400">1 / 5 / 15 min</span>
                      <span className="tabular-nums text-brand-900 dark:text-brand-50">{res.server.load.map((x) => x.toFixed(2)).join(" / ")}</span>
                    </div>
                    <Bar value={res.server.load[0]} max={res.server.cpus} />
                  </div>
                )}
                <ul className={list}>
                  {[...byBench].sort((x, y) => y.cpu - x.cpu).map((x) => (
                    <PanelRow
                      key={x.b.name}
                      title={x.b.name}
                      detail={x.b.kind === "container" ? "Container" : "Server"}
                      value={x.cpu ? `${x.cpu.toFixed(1)}%` : "—"}
                      bar={<Bar value={x.cpu} max={Math.max(maxBenchCpu, 1)} />}
                      onClick={() => go(`/erpnext/benches/${encodeURIComponent(x.b.name)}`)}
                    />
                  ))}
                </ul>
              </>
            )}
            {panel === "disk" && (
              <ul className={list}>
                {disks.map(({ b, total }) => (
                  <PanelRow
                    key={b.name}
                    title={b.name}
                    detail={b.kind === "container" ? "Container" : "Server"}
                    value={total ? size(total) : "…"}
                    bar={<Bar value={total} max={maxDisk} />}
                    onClick={() => go(`/erpnext/benches/${encodeURIComponent(b.name)}`)}
                  />
                ))}
              </ul>
            )}
          </Drawer>
        );
      })()}
      {ui}
    </div>
  );
}

const BENCH_TABS = ["overview", "sites", "apps", "deploys", "jobs", "actions"] as const;


export function ErpnextBenchPage() {
  const { bench: name = "", tab = "overview", job: jobId } = useParams();
  const navigate = useNavigate();
  const { benches, jobs, error, load, setJobs } = useBenches();
  const { run, ask, setDialog, setOpenJob, ui } = useActions(load, setJobs);
  const res = useResources();
  const disk = res?.disk[name];
  const toast = useToast();
  const [checks, setChecks] = useState<Record<string, Bench["apps"][number] | "checking">>({});
  async function fetchUpdates(app: string) {
    setChecks((c) => ({ ...c, [app]: "checking" }));
    try {
      const { app: info } = await erpnextApi.fetchApp(name, app);
      setChecks((c) => ({ ...c, [app]: info }));
    } catch (e) {
      setChecks((c) => {
        const n = { ...c };
        delete n[app];
        return n;
      });
      toast.error(e instanceof Error ? e.message : "Could not fetch updates");
    }
  }
  const bench = benches?.find((b) => b.name === name) ?? null;
  const benchJobs = jobs.filter((j) => j.bench === name);
  const busy = !!bench && (bench.busy || benchJobs.some((j) => j.status === "running"));
  const active = (BENCH_TABS as readonly string[]).includes(tab) ? tab : "overview";
  const base = `/erpnext/benches/${encodeURIComponent(name)}`;

  if (benches && !bench) {
    return (
      <div className="flex flex-col min-h-0 flex-1">
        <PageHead crumbs={[{ label: "Benches", to: "/erpnext/benches" }, { label: name }]} title={name} />
        <ErrorBar error={error ?? "No such bench on this server."} />
      </div>
    );
  }

  // Apps never checked yet: check them once when the Apps tab opens.
  useEffect(() => {
    if (active !== "apps" || !bench) return;
    const todo = bench.apps.filter((a) => !a.latest && a.behind == null && !a.updateAvailable && checks[a.name] === undefined).map((a) => a.name);
    let stop = false;
    (async () => {
      for (const app of todo) {
        if (stop) break;
        await fetchUpdates(app);
      }
    })();
    return () => {
      stop = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, bench?.name, bench?.apps.length]);

  const deployButton = bench?.kind === "container" && (
    <button className={BTN_PRIMARY} disabled={busy || !bench.release && bench.apps.length === 0} onClick={() => setDialog({ kind: "deploy", bench })}>
      Deploy
    </button>
  );

  return (
    <div className="flex flex-col min-h-0 flex-1">
      <PageHead
        tabs={bench && <Tabs base={base} active={active} tabs={[
              { key: "overview", label: "Overview" },
              { key: "sites", label: "Sites", count: bench.sites.length },
              { key: "apps", label: "Apps", count: bench.apps.length },
              { key: "deploys", label: "Deploys", count: benchJobs.filter(isDeploy).length || undefined },
              { key: "jobs", label: "Jobs", count: benchJobs.filter((j) => !isDeploy(j)).length || undefined },
              { key: "actions", label: "Actions" },
            ]} />}
        crumbs={[
          { label: "Benches", to: "/erpnext/benches" },
          { label: name, to: base },
          {
            label: { overview: "Overview", sites: "Sites", apps: "Apps", deploys: "Deploys", jobs: "Jobs", actions: "Actions" }[active] ?? "Overview",
            to: jobId ? `${base}/${active}` : undefined,
          },
          ...(jobId ? [{ label: (() => { const j = jobs.find((x) => x.id === jobId); return j ? (isDeploy(j) ? "Deploy" : jobType(j)) : "Job"; })() }] : []),
        ]}
       
        title={name}
        chips={bench && (
          <>
            <StatusChip mode={bench.mode} />
            <KindChip kind={bench.kind} />
          </>
        )}
        toolbar={
          bench && (
            <>
              {active === "sites" && (
                <>
                  <button
                    className={BTN_PRIMARY}
                    disabled={busy || (bench.kind === "container" && bench.mode !== "production")}
                    onClick={() => setDialog({ kind: "new-site", bench })}
                  >
                    New site
                  </button>
                </>
              )}
              {active === "apps" && (
                <>
                  {bench.kind !== "container" && (
                    <button className={BTN} disabled={busy} onClick={() => void run(bench, "build")}>
                      Build assets
                    </button>
                  )}
                  <button className={BTN_PRIMARY} disabled={busy} onClick={() => setDialog({ kind: "get-app", bench })}>
                    {bench.kind === "container" ? "Add app" : "Get app"}
                  </button>
                </>
              )}
            </>
          )
        }
        actions={
          bench && (
            <>
              <RescanButton onScan={() => load(true)} />
              {deployButton}
            </>
          )
        }
      />
      <ErrorBar error={error} />
      {!bench ? (
        <div className="flex flex-col gap-4">
          <Skeleton className="h-10 w-full" />
          <SkeletonTable columns={["Site", "Status", ""]} rows={3} />
        </div>
      ) : (
        <>
          <div className="flex-1 min-h-0 overflow-y-auto scrollbar-hide pb-6">
            {active === "sites" && (
              <>
                <ListTable head={["Site", "Status", "Database", "Files", ""]} empty={bench.sites.length === 0 && (bench.mode === "production" || bench.kind === "host" ? "No sites yet." : "Start the bench to see its sites.")}>
                  {[...bench.sites].sort((x, y) => siteRank(bench, x) - siteRank(bench, y) || x.name.localeCompare(y.name)).map((s) => (
                    <tr
                      key={s.name}
                      onClick={() => navigate(`/erpnext/sites/${encodeURIComponent(bench.name)}/${encodeURIComponent(s.name)}`)}
                      className="cursor-pointer hover:bg-brand-50 dark:hover:bg-brand-800/40 transition-colors"
                    >
                      <td className={TD + " font-medium"}>{s.name}</td>
                      <td className={TD}>
                        <SiteStatus bench={bench} site={s} />
                      </td>
                      <td className={SIZE_CELL}>{sz(disk?.sites[s.name]?.database)}</td>
                      <td className={SIZE_CELL}>{sz(disk?.sites[s.name]?.files)}</td>
                      <td className="px-4 py-2 text-right text-brand-500" aria-hidden="true">›</td>
                    </tr>
                  ))}
                </ListTable>
              </>
            )}
            {active === "apps" && (
              <>
                <ListTable head={["App", "Branch", "Commit", "Version", "Size", "Repository", "Updates", ""]} empty={bench.apps.length === 0 && "No apps."}>
                  {bench.apps.map((a) => (
                    <tr key={a.name}>
                      <td className={TD}>
                        <span className="font-medium">{a.name}</span>
                        {a.dirty && (
                          <span className="ml-2 px-1.5 py-0.5 rounded text-[11px] font-medium bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300">local changes</span>
                        )}
                      </td>
                      <td className={TD + " font-mono text-xs"}>
                        <span className="inline-flex items-center gap-1.5">
                          {a.wantBranch ?? a.branch ?? "—"}
                          {bench.kind === "container" && a.pending && (
                            <span className="px-1.5 py-0.5 rounded text-[10px] font-sans font-medium bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300">
                              {a.commit ? `was ${a.branch}` : "not deployed"}
                            </span>
                          )}
                        </span>
                      </td>
                      <td className={TD + " font-mono text-xs whitespace-nowrap"}>{a.commit ?? "—"}</td>
                      <td className={TD + " text-xs"}>{a.version ?? "—"}</td>
                      <td className={SIZE_CELL}>{sz(disk?.apps[a.name])}</td>
                      <td className={TD + " text-xs max-w-[22rem] truncate"} title={a.remote ?? undefined}>
                        {a.remote?.startsWith("https://") ? (
                          <a href={a.remote.replace(/\.git$/, "")} target="_blank" rel="noreferrer" className="text-brand-700 dark:text-brand-300 hover:underline">
                            {a.remote.replace(/^https:\/\//, "").replace(/\.git$/, "")}
                          </a>
                        ) : (
                          a.remote ?? "—"
                        )}
                      </td>
                      <td className={TD}>
                        <UpdateStatus app={a} result={checks[a.name]} />
                      </td>
                      <td className="px-4 py-2 text-right">
                        <RowMenu
                          label={`${a.name} actions`}
                          items={[
                            { label: "Fetch latest updates", disabled: checks[a.name] === "checking", onClick: () => void fetchUpdates(a.name) },
                            bench.kind === "container" && { label: "Change branch", disabled: busy, onClick: () => setDialog({ kind: "branch", bench, app: a }) },
                            a.name !== "frappe" && {
                              label: "Remove app",
                              danger: true,
                              disabled: busy,
                              onClick: () =>
                                setDialog({
                                  kind: "typed",
                                  bench,
                                  title: `Remove ${a.name} from ${bench.name}?`,
                                  message:
                                    bench.kind === "container"
                                      ? `${a.name} leaves this bench at the next deploy. It must not be installed on any site.`
                                      : `${a.name}'s code is moved to archived/apps. It must not be installed on any site.`,
                                  word: a.name,
                                  label: "Remove",
                                  action: "remove-app",
                                  body: { app: a.name },
                                }),
                            },
                            a.remote?.startsWith("https://") && { label: "Visit repo", href: a.remote.replace(/\.git$/, "") },
                            { label: "Apply patch", disabled: busy, onClick: () => setDialog({ kind: "patch", bench, app: a.name }) },
                          ]}
                        />
                      </td>
                    </tr>
                  ))}
                </ListTable>
              </>
            )}
            {(active === "deploys" || active === "jobs") && jobId && (
              <JobDetail
                jobId={jobId}
                onBack={() => navigate(`${base}/${active}`)}
                onFinished={() => void load(true)}
                onRedeploy={active === "deploys" && bench.kind === "container" ? () => setDialog({ kind: "deploy", bench }) : undefined}
              />
            )}
            {active === "deploys" && !jobId && <JobsList jobs={benchJobs.filter(isDeploy)} onOpen={setOpenJob} empty="No deploys yet." deploys />}
            {active === "jobs" && !jobId && <JobsList jobs={benchJobs.filter((j) => !isDeploy(j))} onOpen={setOpenJob} empty="No jobs yet." showSite />}
            {active === "overview" && (() => {
              const use = benchUse(res, bench.name);
              const card = "rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900";
              const cardHead = "flex items-center justify-between px-4 py-2.5 border-b border-brand-200 dark:border-brand-700";
              const h = "text-sm font-semibold text-brand-900 dark:text-brand-50";
              const more = "text-xs text-brand-600 dark:text-brand-400 hover:text-brand-900 dark:hover:text-brand-100";
              const row = "flex items-center justify-between gap-3 px-4 py-2.5 text-sm";
              return (
                <div className="flex flex-col gap-4">
                  <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2">
                    <Tile label="Status">{bench.mode === "dev" ? "Dev server" : MODE[bench.mode].label}</Tile>
                    <Tile label="Runs on">{bench.kind === "container" ? "Container" : "Server"}</Tile>
                    <Tile label="Frappe">{bench.frappeVersion ?? "—"}</Tile>
                    <Tile label="Sites">{bench.sites.length}</Tile>
                    <Tile label="Apps">{bench.apps.length}</Tile>
                    <Tile label="Memory">{res ? (use.memory ? size(use.memory) : "—") : <Skeleton className="h-4 w-14" />}</Tile>
                    <Tile label="CPU">{res ? (use.rows.length ? `${use.cpu.toFixed(1)}%` : "—") : <Skeleton className="h-4 w-10" />}</Tile>
                    <Tile label="Disk">{disk?.total ? size(disk.total) : "—"}</Tile>
                  </div>
                  <div className="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
                    <section className={card}>
                      <div className={cardHead}>
                        <h2 className={h}>Sites</h2>
                        <NavLink to={`${base}/sites`} className={more}>
                          All sites
                        </NavLink>
                      </div>
                      {bench.sites.length === 0 ? (
                        <p className="px-4 py-6 text-sm text-center text-brand-600 dark:text-brand-400">No sites yet.</p>
                      ) : (
                        <ul className="divide-y divide-brand-100 dark:divide-brand-800">
                          {[...bench.sites]
                            .sort((x, y) => siteRank(bench, x) - siteRank(bench, y) || x.name.localeCompare(y.name))
                            .slice(0, 8)
                            .map((x) => (
                              <li key={x.name}>
                                <NavLink
                                  to={`/erpnext/sites/${encodeURIComponent(bench.name)}/${encodeURIComponent(x.name)}`}
                                  className={row + " hover:bg-brand-50 dark:hover:bg-brand-800/40"}
                                >
                                  <span className="truncate text-brand-900 dark:text-brand-50">{x.name}</span>
                                  <SiteStatus bench={bench} site={x} />
                                </NavLink>
                              </li>
                            ))}
                        </ul>
                      )}
                    </section>
                    <section className={card}>
                      <div className={cardHead}>
                        <h2 className={h}>Recent deploys</h2>
                        <NavLink to={`${base}/deploys`} className={more}>
                          All deploys
                        </NavLink>
                      </div>
                      {benchJobs.filter(isDeploy).length === 0 ? (
                        <p className="px-4 py-6 text-sm text-center text-brand-600 dark:text-brand-400">None yet.</p>
                      ) : (
                        <ul className="divide-y divide-brand-100 dark:divide-brand-800">
                          {benchJobs
                            .filter(isDeploy)
                            .slice(0, 6)
                            .map((j) => (
                              <li key={j.id}>
                                <button type="button" onClick={() => setOpenJob(j)} className={row + " w-full text-left hover:bg-brand-50 dark:hover:bg-brand-800/40"}>
                                  <span className="min-w-0">
                                    <span className="block truncate text-brand-900 dark:text-brand-50">{j.title}</span>
                                    <span className="block truncate text-xs text-brand-600 dark:text-brand-400">
                                      {j.by || "System"} · {when(j.startedAt)}
                                      {j.finishedAt ? ` · ${duration(j.finishedAt - j.startedAt)}` : ""}
                                    </span>
                                  </span>
                                  <span className="shrink-0">
                                    <JobStatus status={j.status} deploy />
                                  </span>
                                </button>
                              </li>
                            ))}
                        </ul>
                      )}
                    </section>
                  </div>
                </div>
              );
            })()}
            {active === "actions" && (
              <div className="flex flex-col gap-4">
                <section className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900">
                  <div className="px-4 py-2.5 border-b border-brand-200 dark:border-brand-700 flex items-center justify-between gap-3">
                    <h2 className="text-sm font-semibold text-brand-900 dark:text-brand-50">Bench</h2>
                    <StatusChip mode={bench.mode} />
                  </div>
                  <div className="px-4 py-3.5 flex flex-wrap items-center gap-2">
              {bench.mode === "dev" && (
                <button
                  className={BTN}
                  disabled={busy}
                  onClick={() =>
                    ask(bench, {
                      title: "Stop development?",
                      message: `bench start for ${bench.name} (pid ${bench.devPid}) stops, and its sites go offline until they are started again.`,
                      label: "Yes, stop",
                      destructive: true,
                      action: "stop-dev",
                    })
                  }
                >
                  Stop development
                </button>
              )}
              {bench.mode === "stopped" && bench.kind === "host" && (
                <button className={BTN} disabled={busy} onClick={() => void run(bench, "start-dev")}>
                  Start development
                </button>
              )}
              {bench.mode === "stopped" && bench.kind === "host" && !bench.production && (
                <button
                  className={BTN_PRIMARY}
                  disabled={busy}
                  onClick={() =>
                    ask(bench, {
                      title: "Set up production?",
                      message: `Creates services for ${bench.name} (Gunicorn web, socket.io, scheduler, worker, Redis) that start at boot and restart on failure. Nothing starts until you press Start production.`,
                      label: "Set up",
                      action: "setup-production",
                    })
                  }
                >
                  Set up production
                </button>
              )}
              {bench.mode === "stopped" && (bench.kind === "container" ? !!bench.release : !!bench.production) && (
                <button className={BTN_PRIMARY} disabled={busy} onClick={() => void run(bench, "start")}>
                  {bench.kind === "container" ? "Start" : "Start production"}
                </button>
              )}
              {bench.mode === "production" && (
                <>
                  <button
                    className={BTN}
                    disabled={busy}
                    onClick={() => ask(bench, { title: `Restart ${bench.name}?`, message: "Sites on this bench reload; open requests may fail for a few seconds.", label: "Restart", action: "restart" })}
                  >
                    Restart
                  </button>
                  <button
                    className={BTN}
                    disabled={busy}
                    onClick={() =>
                      ask(bench, { title: `Stop ${bench.name}?`, message: "Every site on this bench goes offline until it is started again.", label: "Yes, stop", destructive: true, action: "stop" })
                    }
                  >
                    Stop
                  </button>
                </>
              )}
                    {bench.kind === "host" && (
                      <button className={BTN} disabled={busy} onClick={() => void run(bench, "build")}>
                        Build assets
                      </button>
                    )}
                  </div>
                </section>
              </div>
            )}
          </div>
        </>
      )}
      {ui}
    </div>
  );
}

// ---------------------------------------------------------------- Sites

// Active sites first, then maintenance/paused, then inactive; by name within each.
function siteRank(bench: Bench, site: Bench["sites"][number]) {
  return bench.mode === "stopped" ? 2 : site.maintenance || site.paused ? 1 : 0;
}

function SiteStatus({ bench, site }: { bench: Bench; site: Bench["sites"][number] }) {
  const label = bench.mode === "stopped" ? "Inactive" : site.maintenance ? "Maintenance" : site.paused ? "Scheduler paused" : "Active";
  const chip =
    label === "Active"
      ? "bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400"
      : label === "Inactive"
        ? "bg-brand-100 dark:bg-brand-800 text-brand-700 dark:text-brand-300"
        : "bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300";
  return <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${chip}`}>{label}</span>;
}

const SITE_TABS = ["overview", "apps", "domains", "backups", "jobs", "migration", "actions"] as const;

type DomainRow = { domain: string; primary: boolean; ok: boolean; found: string[]; expected: string | null };

// One row on a site's Actions tab: what it does on the left, its button on the right.
function ActionRow({ title, state, children }: { title: string; state?: React.ReactNode; children: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
      <div className="min-w-0">
        <p className="text-sm font-medium text-brand-900 dark:text-brand-50">{title}</p>
        {state && <p className="mt-0.5 text-xs text-brand-600 dark:text-brand-400">{state}</p>}
      </div>
      <div className="flex items-center gap-2">{children}</div>
    </li>
  );
}

export function ErpnextSitePage() {
  const { bench: benchName = "", site: name = "", tab = "overview", job: jobId } = useParams();
  const navigate = useNavigate();
  const { benches, jobs, error, load, setJobs } = useBenches();
  const { run, ask, setDialog, setOpenJob, ui } = useActions(load, setJobs);
  const bench = benches?.find((b) => b.name === benchName) ?? null;
  const site = bench?.sites.find((s) => s.name === name) ?? null;
  const active = (SITE_TABS as readonly string[]).includes(tab) ? tab : "overview";
  const base = `/erpnext/sites/${encodeURIComponent(benchName)}/${encodeURIComponent(name)}`;
  const siteJobs = jobs.filter((j) => j.bench === benchName && j.site === name);
  const busy = !!bench && (bench.busy || jobs.some((j) => j.bench === benchName && j.status === "running"));
  const live = !!bench && (bench.kind === "host" || bench.mode === "production");

  const key = `${benchName}/${name}`;
  const res = useResources();
  const used = res?.disk[benchName]?.sites[name];
  const [installed, setInstalledState] = useState<string[] | null>(store.site[key]?.apps ?? null);
  const [backups, setBackupsState] = useState<{ name: string; size: number; modified: number }[] | null>(store.site[key]?.backups ?? null);
  const setInstalled = (apps: string[]) => {
    store.site[key] = { ...store.site[key], apps };
    setInstalledState(apps);
  };
  const setBackups = (b: { name: string; size: number; modified: number }[]) => {
    store.site[key] = { ...store.site[key], backups: b };
    setBackupsState(b);
  };
  const [domains, setDomains] = useState<{
    domains: DomainRow[];
    serverIp: string | null;
    canAdd: boolean;
    inboundIp?: string | null;
    outboundIp?: string | null;
  } | null>(null);
  const [newDomain, setNewDomain] = useState("");
  const [checking, setChecking] = useState(false);
  const loadDomains = useCallback(() => {
    if (!benchName || !name) return Promise.resolve();
    return erpnextApi.domains(benchName, name).then(setDomains).catch(() => setDomains({ domains: [], serverIp: null, canAdd: false }));
  }, [benchName, name]);
  const [schedule, setSchedule] = useState<number | null>(null);
  const [skipFailing, setSkipFailing] = useState(false);
  const [migrateOpen, setMigrateOpen] = useState(false);
  const [pick, setPick] = useState("");
  const lastJobs = siteJobs.filter((j) => j.status !== "running").length;
  useEffect(() => {
    if (!bench || !site || !live) return;
    erpnextApi.siteApps(bench.name, name).then((r) => setInstalled(r.apps)).catch(() => setInstalled([]));
    erpnextApi
      .backups(bench.name, name)
      .then((r) => {
        setBackups(r.backups);
        setSchedule(r.scheduleHours ?? 0);
      })
      .catch(() => setBackups([]));
    // Reload after each finished site job (install, backup, migrate).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bench?.name, site?.name, live, lastJobs]);

  const toast = useToast();
  const [loggingIn, setLoggingIn] = useState(false);
  // Opens the site logged in as Administrator (a one-hour session).
  async function loginAsAdmin() {
    if (!bench) return;
    const target = siteUrl(bench, name);
    if (!target) return;
    const w = window.open("about:blank", "_blank");
    setLoggingIn(true);
    try {
      const { sid } = await erpnextApi.siteLogin(bench.name, name);
      if (w) w.location.href = `${target}/app?sid=${encodeURIComponent(sid)}`;
      else window.open(`${target}/app?sid=${encodeURIComponent(sid)}`, "_blank");
    } catch (e) {
      w?.close();
      toast.error(e instanceof Error ? e.message : "Could not log in");
    } finally {
      setLoggingIn(false);
    }
  }
  useEffect(() => {
    if ((active === "domains" || active === "overview") && site) void loadDomains();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, site?.name, lastJobs]);

  if (benches && (!bench || !site)) {
    return (
      <div className="flex flex-col min-h-0 flex-1">
        <PageHead crumbs={[
          { label: "Benches", to: "/erpnext/benches" },
          { label: benchName, to: `/erpnext/benches/${encodeURIComponent(benchName)}` },
          { label: "Sites", to: `/erpnext/benches/${encodeURIComponent(benchName)}/sites` },
          { label: name },
        ]} title={name} />
        <ErrorBar error={error ?? (bench && bench.kind === "container" && bench.mode !== "production" ? "Start the bench to open this site." : "No such site on this server.")} />
      </div>
    );
  }

  const url = bench && siteUrl(bench, name);
  const available = installed && bench ? bench.apps.map((a) => a.name).filter((a) => !installed.includes(a)) : [];

  return (
    <div className="flex flex-col min-h-0 flex-1">
      <PageHead
        tabs={bench && site && <Tabs base={base} active={active} tabs={[
              { key: "overview", label: "Overview" },
              { key: "apps", label: "Apps", count: installed?.length },
              { key: "domains", label: "Domains", count: domains?.domains.length },
              { key: "backups", label: "Backups", count: backups ? new Set(backups.map((f) => /^\d{8}_\d{6}/.exec(f.name)?.[0] ?? f.name)).size : undefined },
              { key: "jobs", label: "Jobs", count: siteJobs.length },
              { key: "migration", label: "Migration" },
              { key: "actions", label: "Actions" },
            ]} />}
        crumbs={[
          { label: "Benches", to: "/erpnext/benches" },
          { label: benchName, to: `/erpnext/benches/${encodeURIComponent(benchName)}` },
          { label: "Sites", to: `/erpnext/benches/${encodeURIComponent(benchName)}/sites` },
          { label: name, to: base },
          {
            label: { overview: "Overview", apps: "Apps", backups: "Backups", jobs: "Jobs", migration: "Migration", actions: "Actions", domains: "Domains" }[active] ?? "Overview",
            to: jobId ? `${base}/${active}` : undefined,
          },
          ...(jobId ? [{ label: (() => { const j = jobs.find((x) => x.id === jobId); return j ? jobType(j) : "Job"; })() }] : []),
        ]}
       
        title={name}
        subtitle={bench && `${bench.name} · ${bench.kind === "container" ? "Container" : "Server"}`}
        chips={bench && site && <SiteStatus bench={bench} site={site} />}
        toolbar={
          bench && (
            <>
              {active === "backups" && (
                <>
                  <Select
                    aria-label="Backup schedule"
                    value={String(schedule ?? 0)}
                    disabled={schedule === null || !live}
                    onChange={async (e) => {
                      const hours = Number(e.target.value);
                      const prev = schedule;
                      setSchedule(hours);
                      try {
                        await erpnextApi.action(bench.name, "schedule-backups", { site: name, hours });
                      } catch (err) {
                        setSchedule(prev);
                        toast.error(err instanceof Error ? err.message : "Could not save the schedule");
                      }
                    }}
                    className="px-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-xs"
                  >
                    <option value="0">No scheduled backups</option>
                    <option value="6">Back up every 6 hours</option>
                    <option value="12">Back up every 12 hours</option>
                    <option value="24">Back up daily</option>
                  </Select>
                  <button className={BTN_PRIMARY} disabled={busy || !live} onClick={() => void run(bench, "backup", { site: name })}>
                    Back up now
                  </button>
                </>
              )}
              {active === "apps" && available.length > 0 && (
                <>
                  <Select value={pick} onChange={(e) => setPick(e.target.value)} className="px-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-xs">
                      <option value="">App to install</option>
                      {available.map((a) => (
                        <option key={a} value={a}>
                          {a}
                        </option>
                      ))}
                    </Select>
                    <button
                      className={BTN_PRIMARY}
                      disabled={!pick || busy}
                      onClick={() =>
                        ask(bench, { title: `Install ${pick} on ${name}?`, message: "Installs the app on this site and runs its setup.", label: "Install", action: "install-app", body: { site: name, app: pick } })
                      }
                    >
                      Install app
                    </button>
                </>
              )}
            </>
          )
        }
        actions={
          bench && (
            <>
              {url && (
                <a href={url} target="_blank" rel="noreferrer" className={BTN}>
                  Visit site
                </a>
              )}
              <RowMenu
                label="Site actions"
                items={[{ label: "Login as Administrator", disabled: !live || !url || loggingIn, onClick: () => void loginAsAdmin() }]}
              />
            </>
          )
        }
      />
      <ErrorBar error={error} />
      {!bench || !site ? (
        <div className="flex flex-col gap-4">
          <Skeleton className="h-10 w-full" />
          <SkeletonTable columns={["", ""]} rows={4} />
        </div>
      ) : (
        <>
          <div className="flex-1 min-h-0 overflow-y-auto scrollbar-hide pb-6">
            {active === "overview" && (() => {
              const use = benchUse(res, bench.name);
              const card = "rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900";
              const cardHead = "flex items-center justify-between px-4 py-2.5 border-b border-brand-200 dark:border-brand-700";
              const h = "text-sm font-semibold text-brand-900 dark:text-brand-50";
              const more = "text-xs text-brand-600 dark:text-brand-400 hover:text-brand-900 dark:hover:text-brand-100";
              const row = "flex items-center justify-between gap-3 px-4 py-2.5 text-sm";
              return (
                <div className="flex flex-col gap-4 min-h-full">
                  <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2">
                    <Tile label="Bench">
                      <NavLink to={`/erpnext/benches/${encodeURIComponent(bench.name)}`} className="hover:underline">
                        {bench.name}
                      </NavLink>
                      <span className="ml-1.5 text-xs font-normal text-brand-600 dark:text-brand-400">{bench.kind === "container" ? "Container" : "Server"}</span>
                    </Tile>
                    <Tile label="Inbound IP">
                      {domains === null ? <Skeleton className="h-4 w-24" /> : <span className="font-mono text-[13px]">{domains.inboundIp ?? "Not public"}</span>}
                    </Tile>
                    <Tile label="Outbound IP">
                      {domains === null ? <Skeleton className="h-4 w-24" /> : <span className="font-mono text-[13px]">{domains.outboundIp ?? "—"}</span>}
                    </Tile>
                    <Tile label="Frappe">
                      {bench.frappeVersion ?? "—"} <span className="font-mono text-xs text-brand-600 dark:text-brand-400">{bench.frappeBranch ?? ""}</span>
                    </Tile>
                    <Tile label="Apps">{installed ? installed.length : <Skeleton className="h-4 w-8" />}</Tile>
                    <Tile label="Database">{used ? sz(used.database) : <Skeleton className="h-4 w-16" />}</Tile>
                    <Tile label="Files">{used ? sz(used.files) : <Skeleton className="h-4 w-16" />}</Tile>
                    <Tile label="Last backup">
                      {backups === null ? <Skeleton className="h-4 w-20" /> : backups.length ? ago(backups[0].modified) : "Never"}
                    </Tile>
                  </div>
                  <div className="flex-1 grid grid-cols-1 xl:grid-cols-3 gap-4 items-start">
                    <div className="xl:col-span-2 flex flex-col gap-4">
                      <section className={card}>
                        <div className={cardHead}>
                          <h2 className={h}>Installed apps</h2>
                          <NavLink to={`${base}/apps`} className={more}>
                            Manage
                          </NavLink>
                        </div>
                        {installed === null ? (
                          <div className="p-4">
                            <Skeleton className="h-4 w-full" />
                          </div>
                        ) : (
                          <table className="w-full">
                            <thead>
                              <tr>
                                <th className={TH}>App</th>
                                <th className={TH}>Branch</th>
                                <th className={TH}>Commit</th>
                                <th className={TH}>Version</th>
                                <th className={TH}>Size</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-brand-100 dark:divide-brand-800">
                              {installed.map((a) => {
                                const info = bench.apps.find((x) => x.name === a);
                                return (
                                  <tr key={a}>
                                    <td className={TD + " font-medium"}>{a}</td>
                                    <td className={TD + " font-mono text-xs"}>{info?.branch ?? "—"}</td>
                                    <td className={TD + " font-mono text-xs"}>{info?.commit ?? "—"}</td>
                                    <td className={TD + " text-xs"}>{info?.version ?? "—"}</td>
                                    <td className={SIZE_CELL}>{sz(res?.disk[bench.name]?.apps[a])}</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        )}
                      </section>
                      <section className={card}>
                        <div className={cardHead}>
                          <h2 className={h}>Recent backups</h2>
                          <NavLink to={`${base}/backups`} className={more}>
                            All backups
                          </NavLink>
                        </div>
                        {backups === null ? (
                          <div className="p-4">
                            <Skeleton className="h-4 w-full" />
                          </div>
                        ) : backups.length === 0 ? (
                          <p className="px-4 py-6 text-sm text-center text-brand-600 dark:text-brand-400">No backups yet.</p>
                        ) : (
                          <ul className="divide-y divide-brand-100 dark:divide-brand-800">
                            {backups.slice(0, 6).map((f) => (
                              <li key={f.name} className={row}>
                                <span className="font-mono text-xs truncate text-brand-800 dark:text-brand-200">{f.name}</span>
                                <span className="flex items-center gap-4 shrink-0 text-xs tabular-nums text-brand-600 dark:text-brand-400">
                                  <span>{size(f.size)}</span>
                                  <span className="w-16 text-right">{ago(f.modified)}</span>
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </section>
                    </div>
                    <div className="flex flex-col gap-4">
                      <section className={card}>
                        <div className={cardHead}>
                          <h2 className={h}>Site</h2>
                        </div>
                        <dl className="divide-y divide-brand-100 dark:divide-brand-800">
                          <div className={row}>
                            <dt className="text-brand-600 dark:text-brand-400">Address</dt>
                            <dd className="font-mono text-xs truncate text-brand-900 dark:text-brand-50">
                              {url ? (
                                <a href={url} target="_blank" rel="noreferrer" className="hover:underline">
                                  {url.replace(/^https:\/\//, "")}
                                </a>
                              ) : (
                                "—"
                              )}
                            </dd>
                          </div>
                          <div className={row}>
                            <dt className="text-brand-600 dark:text-brand-400">Status</dt>
                            <dd>
                              <SiteStatus bench={bench} site={site} />
                            </dd>
                          </div>
                          <div className={row}>
                            <dt className="text-brand-600 dark:text-brand-400">Runs on</dt>
                            <dd className="flex items-center gap-2">
                              <StatusChip mode={bench.mode} />
                              <KindChip kind={bench.kind} />
                            </dd>
                          </div>
                          <div className={row}>
                            <dt className="text-brand-600 dark:text-brand-400">Scheduler</dt>
                            <dd className="text-brand-900 dark:text-brand-50">{site.paused ? "Paused" : "On"}</dd>
                          </div>
                          <div className={row}>
                            <dt className="text-brand-600 dark:text-brand-400">Maintenance</dt>
                            <dd className="text-brand-900 dark:text-brand-50">{site.maintenance ? "On" : "Off"}</dd>
                          </div>
                        </dl>
                      </section>
                      <section className={card}>
                        <div className={cardHead}>
                          <h2 className={h}>Bench resources</h2>
                          <NavLink to={`/erpnext/benches/${encodeURIComponent(bench.name)}`} className={more}>
                            Processes
                          </NavLink>
                        </div>
                        <div className="px-4 py-3 flex flex-col gap-3 text-sm">
                          <div className="flex flex-col gap-1.5">
                            <div className="flex justify-between">
                              <span className="text-brand-600 dark:text-brand-400">Memory</span>
                              <span className="tabular-nums text-brand-900 dark:text-brand-50">{res ? size(use.memory) : "…"}</span>
                            </div>
                            <Bar value={use.memory} max={res?.server.memoryTotal ?? 0} />
                          </div>
                          <div className="flex flex-col gap-1.5">
                            <div className="flex justify-between">
                              <span className="text-brand-600 dark:text-brand-400">CPU</span>
                              <span className="tabular-nums text-brand-900 dark:text-brand-50">{res ? `${use.cpu.toFixed(1)}%` : "…"}</span>
                            </div>
                            <Bar value={use.cpu} max={(res?.server.cpus ?? 1) * 100} />
                          </div>
                        </div>
                      </section>
                      <section className={card}>
                        <div className={cardHead}>
                          <h2 className={h}>Recent jobs</h2>
                          <NavLink to={`${base}/jobs`} className={more}>
                            All jobs
                          </NavLink>
                        </div>
                        {siteJobs.length === 0 ? (
                          <p className="px-4 py-6 text-sm text-center text-brand-600 dark:text-brand-400">No jobs yet.</p>
                        ) : (
                          <ul className="divide-y divide-brand-100 dark:divide-brand-800">
                            {siteJobs.slice(0, 5).map((j) => (
                              <li key={j.id}>
                                <button type="button" onClick={() => setOpenJob(j)} className={row + " w-full text-left hover:bg-brand-50 dark:hover:bg-brand-800/40"}>
                                  <span className="truncate text-brand-900 dark:text-brand-50">{j.title}</span>
                                  <span className="flex items-center gap-3 shrink-0">
                                    <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${JOB_CHIP[j.status]}`}>
                                      {j.status === "running" ? "Running" : j.status === "done" ? "Success" : j.status === "cancelled" ? "Cancelled" : "Failure"}
                                    </span>
                                    <span className="text-xs text-brand-600 dark:text-brand-400 w-14 text-right">{ago(j.startedAt)}</span>
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </section>
                    </div>
                  </div>
                </div>
              );
            })()}
            {active === "apps" && (
              <>

                {installed === null ? (
                  <SkeletonTable columns={["App", "Branch", "Commit", "Version", ""]} rows={3} />
                ) : (
                  <ListTable head={["App", "Branch", "Commit", "Version", ""]} empty={installed.length === 0 && "No apps."}>
                    {installed.map((a) => {
                      const info = bench.apps.find((x) => x.name === a);
                      return (
                        <tr key={a}>
                          <td className={TD + " font-medium"}>{a}</td>
                          <td className={TD + " font-mono text-xs"}>{info?.branch ?? "—"}</td>
                          <td className={TD + " font-mono text-xs"}>{info?.commit ?? "—"}</td>
                          <td className={TD + " text-xs"}>{info?.version ?? "—"}</td>
                          <td className="px-4 py-2 text-right">
                            <RowMenu
                              label={`${a} actions`}
                              items={[
                                { label: "View in bench", onClick: () => navigate(`/erpnext/benches/${encodeURIComponent(bench.name)}/apps`) },
                                info?.remote?.startsWith("https://") && { label: "Visit repo", href: info.remote.replace(/\.git$/, "") },
                                a !== "frappe" && {
                                  label: "Uninstall",
                                  danger: true,
                                  disabled: busy || !live,
                                  onClick: () =>
                                    setDialog({
                                      kind: "typed",
                                      bench,
                                      title: `Uninstall ${a} from ${name}?`,
                                      message: `The site is backed up first, then ${a}'s doctypes and their records are removed from ${name}.`,
                                      word: a,
                                      label: "Uninstall",
                                      action: "uninstall-app",
                                      body: { site: name, app: a },
                                    }),
                                },
                              ]}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </ListTable>
                )}
              </>
            )}
            {active === "backups" &&
              (backups === null ? (
                <SkeletonTable columns={["Backup", "Files", "Size", "Taken", ""]} rows={4} />
              ) : (
                (() => {
                  const sets = Object.values(
                    backups.reduce<Record<string, { stamp: string; files: typeof backups; size: number; modified: number }>>((acc, f) => {
                      const stamp = /^\d{8}_\d{6}/.exec(f.name)?.[0] ?? f.name;
                      const g = (acc[stamp] ??= { stamp, files: [], size: 0, modified: 0 });
                      g.files.push(f);
                      g.size += f.size;
                      g.modified = Math.max(g.modified, f.modified);
                      return acc;
                    }, {}),
                  ).sort((x, y) => y.modified - x.modified);
                  const kind = (n: string) =>
                    n.includes("-database") ? "Database" : n.includes("-private-files") ? "Private files" : n.includes("-files") ? "Public files" : n.includes("site_config") ? "Config" : n;
                  return (
                    <ListTable head={["Backup", "Contains", "Size", "Taken", ""]} empty={sets.length === 0 && "No backups yet."}>
                      {sets.map((g) => (
                        <tr key={g.stamp}>
                          <td className={TD + " font-mono text-xs whitespace-nowrap"}>{g.stamp}</td>
                          <td className={TD + " text-xs"}>{g.files.map((f) => kind(f.name)).join(" · ")}</td>
                          <td className={SIZE_CELL}>{size(g.size)}</td>
                          <td className={TD + " text-xs whitespace-nowrap"} title={new Date(g.modified * 1000).toLocaleString()}>
                            {ago(g.modified)}
                          </td>
                          <td className="px-4 py-2 text-right">
                            {/^\d{8}_\d{6}$/.test(g.stamp) && (
                              <RowMenu
                                label={`Backup ${g.stamp} actions`}
                                items={[
                                  {
                                    label: "Restore",
                                    disabled: busy || !live || !g.files.some((f) => f.name.includes("-database")),
                                    onClick: () =>
                                      setDialog({
                                        kind: "danger",
                                        bench,
                                        site: name,
                                        danger: {
                                          title: `Restore ${name} from ${g.stamp}?`,
                                          message: `${name}'s database and files are replaced with this backup, then migrated.`,
                                          label: "Restore",
                                          action: "restore-backup",
                                          body: { backup: g.stamp },
                                        },
                                      }),
                                  },
                                  {
                                    label: "Delete backup",
                                    danger: true,
                                    disabled: busy,
                                    onClick: () =>
                                      setDialog({
                                        kind: "typed",
                                        bench,
                                        title: `Delete backup ${g.stamp}?`,
                                        message: `Its ${g.files.length} files (${size(g.size)}) are removed from ${name}'s backups.`,
                                        word: g.stamp,
                                        label: "Delete",
                                        action: "delete-backup",
                                        body: { site: name, backup: g.stamp },
                                      }),
                                  },
                                ]}
                              />
                            )}
                          </td>
                        </tr>
                      ))}
                    </ListTable>
                  );
                })()
              ))}
            {active === "jobs" && jobId && <JobDetail jobId={jobId} onBack={() => navigate(`${base}/jobs`)} onFinished={() => void load(true)} />}
            {active === "jobs" && !jobId && <JobsList jobs={siteJobs} onOpen={setOpenJob} empty="No jobs for this site yet." />}
            {active === "domains" && (
              <div className="flex flex-col gap-4">
                {domains?.canAdd && (
                  <form
                    className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 px-4 py-3.5 flex flex-wrap items-center gap-3"
                    onSubmit={async (e) => {
                      e.preventDefault();
                      await run(bench, "add-domain", { site: name, domain: newDomain.trim().toLowerCase() });
                      setNewDomain("");
                    }}
                  >
                    <input
                      value={newDomain}
                      onChange={(e) => setNewDomain(e.target.value)}
                      placeholder="erp.example.com"
                      aria-label="Domain"
                      className={INPUT + " font-mono flex-1 min-w-[14rem]"}
                    />
                    <button type="submit" className={BTN_PRIMARY} disabled={busy || !live || !newDomain.trim()}>
                      Add domain
                    </button>
                  </form>
                )}
                {domains === null ? (
                  <SkeletonTable columns={["Domain", "DNS", ""]} rows={2} />
                ) : (
                  <ListTable head={["Domain", "DNS record", "Status", ""]} empty={domains.domains.length === 0 && "No domains."}>
                    {domains.domains.map((dm) => (
                      <tr key={dm.domain}>
                        <td className={TD}>
                          <span className="font-mono text-sm">{dm.domain}</span>
                          {dm.primary && (
                            <span className="ml-2 px-1.5 py-0.5 rounded text-[10px] font-medium bg-brand-100 dark:bg-brand-800 text-brand-700 dark:text-brand-200">Default</span>
                          )}
                        </td>
                        <td className={TD + " font-mono text-xs whitespace-nowrap"}>
                          {dm.primary ? "*.upandecloud.top" : dm.domain} A {dm.expected ?? domains.serverIp ?? "—"}
                        </td>
                        <td className={TD}>
                          {dm.ok ? (
                            <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400">Active</span>
                          ) : (
                            <span
                              className="px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300"
                              title={dm.found.length ? `Points to ${dm.found.join(", ")}` : "Not found"}
                            >
                              {dm.found.length ? `Points to ${dm.found[0]}` : "DNS not set"}
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-2 text-right">
                          <RowMenu
                            label={`${dm.domain} actions`}
                            items={[
                              {
                                label: "Check DNS",
                                disabled: checking,
                                onClick: async () => {
                                  setChecking(true);
                                  await loadDomains();
                                  setChecking(false);
                                },
                              },
                              { label: "Visit", href: `https://${dm.domain}` },
                              !dm.primary && {
                                label: "Remove domain",
                                danger: true,
                                disabled: busy || !live,
                                onClick: () =>
                                  ask(bench, {
                                    title: `Remove ${dm.domain}?`,
                                    message: `${dm.domain} stops opening ${name}. The site itself is not touched.`,
                                    label: "Remove",
                                    destructive: true,
                                    action: "remove-domain",
                                    body: { site: name, domain: dm.domain },
                                  }),
                              },
                            ]}
                          />
                        </td>
                      </tr>
                    ))}
                  </ListTable>
                )}
              </div>
            )}
            {active === "migration" && (
              <JobsList
                jobs={siteJobs.filter((j) => j.title.startsWith("Migrate") || j.title.startsWith("Restore"))}
                onOpen={setOpenJob}
                empty="No migrations yet."
                actions={
                  <button
                    className={BTN_PRIMARY}
                    disabled={busy || !live}
                    onClick={() => {
                      setSkipFailing(false);
                      setMigrateOpen(true);
                    }}
                  >
                    Migrate
                  </button>
                }
              />
            )}
            {migrateOpen && (
              <Modal title={`Migrate ${name}?`} onClose={() => setMigrateOpen(false)}>
                <div className="flex flex-col gap-4">
                  <label className="inline-flex items-center gap-2 text-sm text-brand-800 dark:text-brand-200 cursor-pointer">
                    <input type="checkbox" checked={skipFailing} onChange={(e) => setSkipFailing(e.target.checked)} className="h-4 w-4 accent-lime-600" />
                    Skip failing patches
                  </label>
                  <div className="flex justify-end gap-2">
                    <button type="button" className={BTN} onClick={() => setMigrateOpen(false)}>
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={BTN_PRIMARY}
                      disabled={busy || !live}
                      onClick={() => {
                        setMigrateOpen(false);
                        void run(bench, "migrate", { site: name, skipFailing });
                      }}
                    >
                      Migrate
                    </button>
                  </div>
                </div>
              </Modal>
            )}
            {active === "actions" && (
              <ul className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 divide-y divide-brand-100 dark:divide-brand-800">
                <ActionRow title={site.maintenance ? "Activate site" : "Deactivate site"} state={site.maintenance ? "Inactive · maintenance mode" : "Active"}>
                  <button
                    className={BTN}
                    disabled={busy || !live}
                    onClick={() =>
                      site.maintenance
                        ? void run(bench, "maintenance", { site: name, enabled: false })
                        : ask(bench, { title: `Deactivate ${name}?`, message: "Only Administrator can use the site until it is activated again.", label: "Deactivate", action: "maintenance", body: { site: name, enabled: true } })
                    }
                  >
                    {site.maintenance ? "Activate" : "Deactivate"}
                  </button>
                </ActionRow>
                <ActionRow title="Scheduler" state={site.paused ? "Paused" : "Running"}>
                  <button className={BTN} disabled={busy || !live} onClick={() => void run(bench, "scheduler", { site: name, enabled: site.paused })}>
                    {site.paused ? "Resume" : "Pause"}
                  </button>
                </ActionRow>
                <ActionRow title="Clear cache">
                  <button className={BTN} disabled={busy || !live} onClick={() => void run(bench, "clear-cache", { site: name })}>
                    Clear cache
                  </button>
                </ActionRow>
                <ActionRow title="Reset Administrator password">
                  <button
                    className={BTN}
                    disabled={busy || !live}
                    onClick={() =>
                      ask(bench, {
                        title: `Reset the Administrator password of ${name}?`,
                        message: "A new password is generated and shown once in the job window.",
                        label: "Reset",
                        action: "admin-password",
                        body: { site: name },
                      })
                    }
                  >
                    Reset
                  </button>
                </ActionRow>
                {[
                  {
                    title: "Reset database",
                    button: "Reset",
                    danger: {
                      title: `Reset the database of ${name}?`,
                      message: `Every record on ${name} is wiped, its apps are installed again and migrated, with a new Administrator password. No backup is taken.`,
                      label: "Reset database",
                      action: "reset-db" as BenchAction,
                    },
                  },
                  {
                    title: "Drop site",
                    button: "Drop",
                    danger: {
                      title: `Drop ${name}?`,
                      message: `A full backup is taken first. Then ${name}'s database is dropped and its folder is moved to the bench's archived sites.`,
                      label: "Drop site",
                      action: "drop-site" as BenchAction,
                    },
                  },
                ].map((d) => (
                  <ActionRow key={d.title} title={d.title}>
                    <button
                      className="px-3 py-1.5 rounded text-xs font-medium border border-red-300 dark:border-red-800 text-red-700 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 disabled:opacity-50 transition-colors"
                      disabled={busy || !live}
                      onClick={() => setDialog({ kind: "danger", bench, site: name, danger: d.danger })}
                    >
                      {d.button}
                    </button>
                  </ActionRow>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
      {ui}
    </div>
  );
}

// ---------------------------------------------------------------- section-wide Apps / Deploys / Processes

