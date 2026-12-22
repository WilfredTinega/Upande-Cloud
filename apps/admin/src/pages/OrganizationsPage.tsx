import { createPortal } from "react-dom";
import type React from "react";
import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type { AdminOrganization, Organization, Quota, User } from "../types";
import { adminApi, type OrgAddon, type QuotaUsageLine } from "../lib/api";
import { PageHeader } from "../components/PageHeader";
import { SearchSelect } from "../components/SearchSelect";
import { Select } from "../components/Select";
import { Skeleton, SkeletonCards } from "../components/Skeleton";
import { ImpersonateDialog } from "../components/ImpersonateDialog";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { useLiveReload } from "../lib/useLiveReload";

// Lifecycle bucket derived from an org's status + subscription + activity.
// "suspended" status always wins; otherwise an expired subscription, then a
// dormant (no recent activity) flag, else active.
type OrgLifecycle = "pending" | "active" | "expired" | "dormant" | "suspended";

// An org is dormant if it hasn't shown activity within this window.
const DORMANT_DAYS = 30;

function classifyOrg(org: Organization, now: number): OrgLifecycle {
  if (org.status === "suspended") return "suspended";
  if (org.status === "pending") return "pending";
  if (org.subscriptionExpiresAt && new Date(org.subscriptionExpiresAt).getTime() < now) {
    return "expired";
  }
  const last = org.lastActiveAt ? new Date(org.lastActiveAt).getTime() : null;
  const dormantBefore = now - DORMANT_DAYS * 24 * 60 * 60 * 1000;
  if (last === null || last < dormantBefore) return "dormant";
  return "active";
}

const LIFECYCLE_META: Record<OrgLifecycle, { label: string; dot: string }> = {
  pending: { label: "Waiting for approval", dot: "bg-amber-400" },
  active: { label: "Active", dot: "bg-green-500" },
  expired: { label: "Expired subscription", dot: "bg-amber-500" },
  dormant: { label: "Dormant", dot: "bg-brand-400" },
  suspended: { label: "Suspended", dot: "bg-red-500" },
};

function StatusBadge({ status }: { status: Organization["status"] }) {
  const base = "inline-block px-2 py-0.5 rounded text-xs font-medium";
  if (status === "pending") {
    return (
      <span className={`${base} bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300`}>
        waiting for approval
      </span>
    );
  }
  if (status === "active") {
    return (
      <span className={`${base} bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400`}>
        active
      </span>
    );
  }
  return (
    <span className={`${base} bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-400`}>
      suspended
    </span>
  );
}

function PlanBadge({ plan }: { plan: Organization["plan"] }) {
  const base = "inline-block px-2 py-0.5 rounded text-xs font-medium";
  if (plan === "pro") {
    return (
      <span className={`${base} bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-400`}>
        pro
      </span>
    );
  }
  return (
    <span className={`${base} bg-brand-100 dark:bg-brand-800 text-brand-600 dark:text-brand-400`}>
      free
    </span>
  );
}

const QUOTA_FIELDS: { key: keyof Omit<Quota, "id" | "organizationId">; label: string }[] = [
  { key: "maxApps", label: "Max Apps" },
  { key: "cpu", label: "CPU (cores)" },
  { key: "memory", label: "Memory (e.g. 512m, 4g)" },
  { key: "disk", label: "Disk (e.g. 10g)" },
  { key: "buildMinutes", label: "Build Minutes" },
  { key: "maxConcurrentDeploys", label: "Max Concurrent Deploys" },
  { key: "maxDnsZones", label: "Max DNS Zones (0 = off)" },
];

// Whole-number fields; cpu/memory/disk are resource strings ("1", "512m", "2g").
const NUMERIC_QUOTA_FIELDS = new Set<string>([
  "maxApps",
  "buildMinutes",
  "maxConcurrentDeploys",
  "maxDnsZones",
]);

function QuotaForm({
  organizationId,
  organizationName,
  quota,
  onSave,
  onCancel,
}: {
  organizationId: string;
  organizationName: string;
  quota?: Quota | null;
  onSave: (quota: Quota) => void;
  onCancel: () => void;
}) {
  // Start from the org's current quota so the admin edits real values.
  const initial = Object.fromEntries(
    QUOTA_FIELDS.map(({ key }) => [key, quota?.[key] != null ? String(quota[key]) : ""]),
  );
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    // Send only changed fields, each with the type the API validates.
    const partial: Record<string, string | number> = {};
    for (const { key } of QUOTA_FIELDS) {
      const v = values[key]?.trim() ?? "";
      if (v === "" || v === initial[key]) continue;
      partial[key] = NUMERIC_QUOTA_FIELDS.has(key) ? Number(v) : v;
    }
    if (Object.keys(partial).length === 0) {
      onCancel();
      return;
    }
    setSaving(true);
    try {
      const res = await adminApi.setOrganizationQuota(organizationId, partial as Partial<Quota>);
      onSave(res.quota);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save quota");
    } finally {
      setSaving(false);
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCancel();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  return (
    <div
      className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4"
      onMouseDown={onCancel}
    >
    <form
      onSubmit={handleSubmit}
      onMouseDown={(e) => e.stopPropagation()}
      className="w-full max-w-lg rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 p-6 shadow-xl"
    >
      <h2 className="text-lg font-semibold text-brand-800 dark:text-brand-100 mb-4">
        Edit quota · {organizationName}
      </h2>
      {error && (
        <div className="mb-3 px-3 py-2 rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-400">
          {error}
        </div>
      )}
      <div className="grid grid-cols-2 gap-x-4 gap-y-3">
        {QUOTA_FIELDS.map(({ key, label }) => (
          <div key={key}>
            <label className="block text-xs font-medium text-brand-600 dark:text-brand-400 mb-1">
              {label}
            </label>
            <input
              type={NUMERIC_QUOTA_FIELDS.has(key) ? "number" : "text"}
              min={key === "maxApps" || key === "maxConcurrentDeploys" ? 1 : 0}
              step={1}
              value={values[key] ?? ""}
              onChange={(e) =>
                setValues((prev) => ({ ...prev, [key]: e.target.value }))
              }
              className="w-full px-2 py-1.5 text-sm rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-900 text-brand-800 dark:text-brand-200 focus:outline-none focus:ring-2 focus:ring-brand-500 transition-colors"
              placeholder="unchanged"
            />
          </div>
        ))}
      </div>
      <div className="mt-4 flex gap-2">
        <button
          type="submit"
          disabled={saving}
          className="text-xs px-4 py-1.5 rounded bg-brand-800 dark:bg-brand-200 text-white dark:text-brand-900 hover:bg-brand-700 dark:hover:bg-brand-300 disabled:opacity-50 transition-colors"
        >
          {saving ? "Saving..." : "Save"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="text-xs px-4 py-1.5 rounded border border-brand-300 dark:border-brand-600 text-brand-600 dark:text-brand-300 hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors"
        >
          Cancel
        </button>
      </div>
    </form>
    </div>
  );
}

// Admins create the organizations that users then register into (by slug).
function CreateOrganizationForm({ onCreated }: { onCreated: (org: Organization) => void }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const { organization } = await adminApi.createOrganization({
        name,
        slug: slug.trim() || undefined,
      });
      onCreated(organization);
      setName("");
      setSlug("");
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create company");
    } finally {
      setSaving(false);
    }
  }


  const close = () => {
    setOpen(false);
    setError(null);
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="text-xs px-4 py-2 rounded bg-brand-800 dark:bg-brand-200 text-white dark:text-brand-900 font-semibold hover:bg-brand-700 dark:hover:bg-brand-300 transition-colors"
      >
        New Company
      </button>
      {open &&
        createPortal(
        <div
          className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4"
          onMouseDown={close}
          onKeyDown={(e) => e.key === "Escape" && close()}
        >
          <form
            onSubmit={handleSubmit}
            onMouseDown={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 p-6 shadow-xl"
          >
            <h2 className="text-lg font-semibold text-brand-800 dark:text-brand-100 mb-4">New Company</h2>
            {error && (
              <div className="mb-3 px-3 py-2 rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-xs text-red-700 dark:text-red-400">
                {error}
              </div>
            )}
            <div className="flex flex-col gap-3">
              <div>
                <label htmlFor="new-company-name" className="block text-xs font-medium text-brand-600 dark:text-brand-300 mb-1">
                  Name
                </label>
                <input
                  id="new-company-name"
                  required
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Acme Corp"
                  className="w-full px-3 py-2 text-sm rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 placeholder:text-brand-400 dark:placeholder:text-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 transition-colors"
                />
              </div>
              <div>
                <label htmlFor="new-company-slug" className="block text-xs font-medium text-brand-600 dark:text-brand-300 mb-1">
                  Slug (optional)
                </label>
                <input
                  id="new-company-slug"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="acme-corp"
                  className="w-full px-3 py-2 text-sm rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 placeholder:text-brand-400 dark:placeholder:text-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 transition-colors font-mono"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={close}
                className="text-sm px-4 py-2 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="text-sm px-4 py-2 rounded bg-brand-800 dark:bg-brand-200 text-white dark:text-brand-900 font-semibold hover:bg-brand-700 dark:hover:bg-brand-300 disabled:opacity-50 transition-colors"
              >
                {saving ? "Creating..." : "Create"}
              </button>
            </div>
          </form>
        </div>,
        document.body,
      )}
    </>
  );
}

// A labelled key/value row in the detail pane. Empty numeric values render as
// "0"; other empty values fall back to the supplied placeholder.
const TILE = "rounded-lg border border-brand-200 dark:border-brand-700 bg-brand-50/60 dark:bg-brand-800/40 px-3 py-2";

function StatTile({ label, value }: { label: string; value: number }) {
  return (
    <div className={`${TILE} text-center`}>
      <div className="text-base font-semibold text-brand-900 dark:text-brand-50 tabular-nums">{value}</div>
      <div className="text-[10px] uppercase tracking-wide text-brand-600 dark:text-brand-400">{label}</div>
    </div>
  );
}

function InfoTile({ label, value, mono }: { label: string; value: React.ReactNode; mono?: boolean }) {
  return (
    <div className={`${TILE} min-w-0`}>
      <div className="text-[10px] uppercase tracking-wide text-brand-600 dark:text-brand-400">{label}</div>
      <div className={`mt-0.5 break-words text-sm text-brand-800 dark:text-brand-200 ${mono ? "font-mono text-xs" : ""}`}>
        {value ?? <span className="text-brand-600 dark:text-brand-400">—</span>}
      </div>
    </div>
  );
}

function formatQuota(v: number, unit: QuotaUsageLine["unit"]): string {
  if (unit === "bytes") {
    if (v >= 1024 ** 3) return `${(v / 1024 ** 3).toFixed(v >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
    if (v >= 1024 ** 2) return `${Math.round(v / 1024 ** 2)} MB`;
    return v > 0 ? `${Math.max(1, Math.round(v / 1024))} KB` : "0";
  }
  if (unit === "cores") return v >= 10 ? v.toFixed(0) : String(Math.round(v * 100) / 100);
  if (unit === "minutes") return String(Math.round(v));
  return String(v);
}

// Allocated quota with what is used and how much is left, as tiles.
function QuotaTiles({ orgId, dnsOff }: { orgId: string; dnsOff: boolean }) {
  const [lines, setLines] = useState<QuotaUsageLine[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setLines(null);
    setError(null);
    adminApi
      .getOrganizationUsage(orgId)
      .then((r) => setLines(r.usage))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load usage"));
  }, [orgId]);

  return (
    <div>
      <h3 className="text-xs font-semibold text-brand-600 dark:text-brand-400 uppercase tracking-wider mb-2">Quota</h3>
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <div className="grid grid-cols-2 gap-2">
        {!lines && !error &&
          Array.from({ length: 6 }, (_, i) => <div key={i} className={`${TILE} h-[4.5rem] animate-pulse`} />)}
        {lines?.map((l) => {
          const pct = l.limit ? Math.min(100, (l.used / l.limit) * 100) : 0;
          const left = l.limit ? Math.max(0, 100 - pct) : null;
          const bar = pct >= 90 ? "bg-red-500" : pct >= 70 ? "bg-amber-500" : "bg-lime-500";
          return (
            <div key={l.key} className={`${TILE} min-w-0`} title={l.limit ? `${Math.round(pct)}% used` : undefined}>
              <div className="text-[10px] uppercase leading-tight tracking-wide text-brand-600 dark:text-brand-400">{l.label}</div>
              <div className="mt-0.5 flex flex-wrap items-baseline justify-between gap-x-2 text-sm text-brand-800 dark:text-brand-200 tabular-nums">
                <span>
                  {formatQuota(l.used, l.unit)}
                  <span className="text-brand-600 dark:text-brand-400"> / {l.limit ? formatQuota(l.limit, l.unit) : "∞"}</span>
                </span>
                {left !== null && (
                  <span className={`text-[10px] font-semibold ${pct >= 90 ? "text-red-600 dark:text-red-400" : "text-brand-600 dark:text-brand-400"}`}>
                    {Math.round(left)}% left
                  </span>
                )}
              </div>
              <div className="mt-1.5 h-1.5 rounded-full bg-brand-200 dark:bg-brand-700 overflow-hidden">
                <div className={`h-full rounded-full ${bar}`} style={{ width: `${l.limit ? Math.max(pct, l.used > 0 ? 2 : 0) : 0}%` }} />
              </div>
            </div>
          );
        })}
        {lines && dnsOff && (
          <div className={`${TILE} min-w-0`}>
            <div className="text-[10px] uppercase tracking-wide text-brand-600 dark:text-brand-400">DNS hosting</div>
            <div className="mt-0.5 text-sm text-brand-600 dark:text-brand-400">Off</div>
          </div>
        )}
      </div>
    </div>
  );
}

// Right-hand pane: shows the selected organization's details, or a placeholder.
function OrganizationDetailPane({
  org,
  members,
  onClose,
  onImpersonate,
  onApproved,
  onAddonsChanged,
}: {
  org: AdminOrganization | null;
  members: User[];
  onClose: () => void;
  onImpersonate: (user: User) => void;
  onApproved: (orgId: string) => void;
  onAddonsChanged: (orgId: string, enabled: { key: string; name: string }[]) => void;
}) {
  const [approving, setApproving] = useState(false);
  const [approveError, setApproveError] = useState<string | null>(null);
  async function approve(id: string) {
    setApproving(true);
    setApproveError(null);
    try {
      await adminApi.approveOrganization(id);
      onApproved(id);
    } catch (e) {
      setApproveError(e instanceof Error ? e.message : "Approval failed");
    } finally {
      setApproving(false);
    }
  }
  if (!org) {
    return (
      <div className="flex h-full min-h-[20rem] flex-col items-center justify-center px-6 text-center">
        <svg
          className="w-10 h-10 text-brand-300 dark:text-brand-600 mb-3"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6.75h16.5M3.75 12h16.5m-16.5 5.25h16.5" />
        </svg>
        <p className="text-sm text-brand-600 dark:text-brand-400">
          Select a company to see its details
        </p>
      </div>
    );
  }
  const q = org.quota;
  return (
    <div>
      {/* Pinned header: stays put while the detail rows scroll beneath it. */}
      <div className="sticky top-0 z-10 flex items-start justify-between gap-3 bg-white dark:bg-brand-900 px-5 pt-5 pb-4 border-b border-brand-100 dark:border-brand-800">
        <div>
          <h2 className="text-lg font-semibold text-brand-900 dark:text-brand-50">{org.name}</h2>
          <div className="mt-1 flex items-center gap-2">
            <PlanBadge plan={org.plan} />
            <StatusBadge status={org.status} />
          </div>
          {org.status === "pending" && (
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                disabled={approving}
                onClick={() => approve(org.id)}
                className="text-xs px-3 py-1.5 rounded border border-green-600 bg-green-600 text-white font-semibold hover:bg-green-700 disabled:opacity-50 transition-colors"
              >
                {approving ? "Approving…" : "Approve company"}
              </button>
              {approveError && <span className="text-xs text-red-600 dark:text-red-400">{approveError}</span>}
            </div>
          )}
        </div>
        <button
          onClick={onClose}
          aria-label="Close details"
          className="text-brand-600 dark:text-brand-400 hover:text-brand-700 dark:hover:text-brand-200 transition-colors"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      <div className="px-5 pt-4 pb-5 flex flex-col gap-4">
        <div className="grid grid-cols-3 gap-2">
          <StatTile label="Users" value={org.counts?.users ?? 0} />
          <StatTile label="Projects" value={org.counts?.projects ?? 0} />
          <StatTile label="Apps" value={org.counts?.apps ?? 0} />
        </div>
        <QuotaTiles orgId={org.id} dnsOff={!q?.maxDnsZones} />
        <div className="grid grid-cols-2 gap-2">
          <InfoTile label="Slug" value={org.slug} mono />
          <InfoTile label="Lifecycle" value={LIFECYCLE_META[classifyOrg(org, Date.now())].label} />
          <InfoTile label="Created" value={new Date(org.createdAt).toLocaleDateString()} />
          <InfoTile label="Last active" value={org.lastActiveAt ? new Date(org.lastActiveAt).toLocaleDateString() : null} />
          <InfoTile
            label="Subscription ends"
            value={org.subscriptionExpiresAt ? new Date(org.subscriptionExpiresAt).toLocaleDateString() : null}
          />
          <InfoTile label="Company ID" value={org.id} mono />
        </div>
      </div>
      <AddonsSection orgId={org.id} orgName={org.name} onChanged={(enabled) => onAddonsChanged(org.id, enabled)} />
      <div className="px-5 pb-5">
        <h3 className="text-xs font-semibold text-brand-600 dark:text-brand-400 uppercase tracking-wider mb-2">
          Members
        </h3>
        {members.length === 0 ? (
          <p className="text-sm text-brand-600 dark:text-brand-400">No members.</p>
        ) : (
          <ul className="divide-y divide-brand-100 dark:divide-brand-800">
            {members.map((m) => (
              <li key={m.id} className="py-2 flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-brand-800 dark:text-brand-200 break-words">{m.username}</p>
                  <p className="text-xs text-brand-600 dark:text-brand-400 break-all">
                    {m.email} · {m.role}
                    {m.status !== "active" && ` · ${m.status}`}
                  </p>
                </div>
                {m.role !== "superadmin" && m.status === "active" && (
                  <button
                    onClick={() => onImpersonate(m)}
                    className="shrink-0 text-xs px-3 py-1 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-300 hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors"
                  >
                    Impersonate
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

// "Add-ons" tag on an organization's card; hovering lists what is enabled.
function AddonsTag({ addons }: { addons: { key: string; name: string }[] }) {
  // The list opens in a layer above the page (portal, fixed position), so a
  // card, table or scroll box never clips it or draws over it.
  const ref = useRef<HTMLSpanElement>(null);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const show = () => {
    const r = ref.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 6, right: Math.max(8, window.innerWidth - r.right) });
  };
  const hide = () => setPos(null);
  useEffect(() => {
    if (!pos) return;
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
    };
  }, [pos]);

  return (
    <span
      ref={ref}
      className="inline-flex"
      tabIndex={0}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      aria-label={`Add-ons: ${addons.map((a) => a.name).join(", ")}`}
    >
      <span className="inline-block whitespace-nowrap px-2 py-0.5 rounded text-xs font-medium bg-lime-100 dark:bg-lime-900/40 text-lime-800 dark:text-lime-300">
        Add-ons{addons.length > 1 ? ` · ${addons.length}` : ""}
      </span>
      {pos &&
        createPortal(
          <span
            role="tooltip"
            style={{ position: "fixed", top: pos.top, right: pos.right }}
            className="pointer-events-none z-[200] block whitespace-nowrap rounded-md border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 px-3 py-2 shadow-lg"
          >
            <span className="block text-[10px] uppercase tracking-wide text-brand-600 dark:text-brand-400 mb-1">Enabled</span>
            {addons.map((a) => (
              <span key={a.key} className="flex items-center gap-1.5 text-xs text-brand-800 dark:text-brand-200">
                <span className="h-1.5 w-1.5 rounded-full bg-lime-500" />
                {a.name}
              </span>
            ))}
          </span>,
          document.body,
        )}
    </span>
  );
}

// Add-ons switched on/off for one organization (e.g. Node-RED admin).
function AddonsSection({
  orgId,
  orgName,
  onChanged,
}: {
  orgId: string;
  orgName: string;
  onChanged: (enabled: { key: string; name: string }[]) => void;
}) {
  const [addons, setAddons] = useState<OrgAddon[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Turning an add-on off is confirmed first.
  const [confirmOff, setConfirmOff] = useState<OrgAddon | null>(null);
  // Collapsed until opened.
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setAddons(null);
    setError(null);
    adminApi
      .getOrganizationAddons(orgId)
      .then((r) => setAddons(r.addons))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Failed to load add-ons"));
  }, [orgId]);

  async function toggle(a: OrgAddon) {
    setBusy(a.key);
    setError(null);
    try {
      const res = await adminApi.setOrganizationAddon(orgId, a.key, !a.enabled);
      const next = addons?.map((x) => (x.key === a.key ? { ...x, enabled: res.enabled } : x)) ?? null;
      setAddons(next);
      onChanged((next ?? []).filter((x) => x.enabled).map((x) => ({ key: x.key, name: x.name })));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Change failed");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="px-5 pb-5">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center gap-2 py-1 text-left"
      >
        <h3 className="text-xs font-semibold text-brand-600 dark:text-brand-400 uppercase tracking-wider">Add-ons</h3>
        {addons && (
          <span className="text-xs text-brand-600 dark:text-brand-400 tabular-nums">
            {addons.filter((a) => a.enabled).length}/{addons.length} on
          </span>
        )}
        <svg
          viewBox="0 0 20 20"
          fill="currentColor"
          aria-hidden="true"
          className={`ml-auto h-4 w-4 text-brand-600 dark:text-brand-400 transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 0 1 1.06.02L10 11.17l3.71-3.94a.75.75 0 1 1 1.08 1.04l-4.25 4.5a.75.75 0 0 1-1.08 0l-4.25-4.5a.75.75 0 0 1 .02-1.06Z" clipRule="evenodd" />
        </svg>
      </button>
      {open && !addons && !error && (
        <div className="mt-1 flex flex-col gap-2 py-1" aria-busy="true">
          {[0, 1].map((i) => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton className="h-4 flex-1" />
              <Skeleton className="h-6 w-11 rounded-full" />
            </div>
          ))}
        </div>
      )}
      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {confirmOff && (
        <ConfirmDialog
          title={`Disable ${confirmOff.name}?`}
          message={`Are you sure you want to disable ${confirmOff.name} for ${orgName}?`}
          confirmLabel="Yes, disable"
          cancelLabel="No"
          destructive
          onConfirm={() => {
            const a = confirmOff;
            setConfirmOff(null);
            void toggle(a);
          }}
          onCancel={() => setConfirmOff(null)}
        />
      )}
      {open && (
      <ul className="mt-1 divide-y divide-brand-100 dark:divide-brand-800">
        {addons?.map((a) => (
          <li key={a.key} className="py-2 flex items-center gap-3">
            <p className="min-w-0 flex-1 text-sm text-brand-800 dark:text-brand-200">{a.name}</p>
            <button
              type="button"
              role="switch"
              aria-checked={a.enabled}
              aria-label={a.name}
              disabled={busy !== null}
              onClick={() => (a.enabled ? setConfirmOff(a) : toggle(a))}
              className={`relative shrink-0 h-6 w-11 rounded-full transition-colors disabled:opacity-50 ${
                a.enabled ? "bg-lime-600" : "bg-brand-300 dark:bg-brand-600"
              }`}
            >
              <span
                className={`absolute top-0.5 h-5 w-5 rounded-full bg-white shadow transition-all ${
                  a.enabled ? "left-[1.375rem]" : "left-0.5"
                }`}
              />
            </button>
          </li>
        ))}
      </ul>
      )}
    </div>
  );
}

// A status row in the summary: coloured dot + label on the left, count right.
function SummaryStat({
  label,
  count,
  dotClass,
}: {
  label: string;
  count: number;
  dotClass?: string;
}) {
  return (
    <div className="flex items-center justify-between py-1.5">
      <span className="flex items-center gap-2 text-sm text-brand-600 dark:text-brand-300">
        {dotClass && <span className={`inline-block w-2 h-2 rounded-full ${dotClass}`} />}
        {label}
      </span>
      <span className="text-sm font-semibold tabular-nums text-brand-900 dark:text-brand-50">
        {count}
      </span>
    </div>
  );
}

// Right-hand pane shown when no org is selected: a lifecycle rollup of all
// organizations (active / expired subscription / dormant / suspended).
function SummaryPane({ orgs }: { orgs: AdminOrganization[] }) {
  const buckets = useMemo(() => {
    const now = Date.now();
    const b: Record<OrgLifecycle, number> = { pending: 0, active: 0, expired: 0, dormant: 0, suspended: 0 };
    for (const o of orgs) b[classifyOrg(o, now)]++;
    return b;
  }, [orgs]);

  return (
    <div>
      <div className="sticky top-0 z-10 bg-white dark:bg-brand-900 px-5 pt-5 pb-3 border-b border-brand-100 dark:border-brand-800">
        <h2 className="text-lg font-semibold text-brand-900 dark:text-brand-50">Summary</h2>
        <p className="text-xs text-brand-600 dark:text-brand-400 mt-0.5">
          Company overview · select one for details
        </p>
      </div>
      <div className="px-5 pb-5">
        <div className="py-4">
          <div className="flex items-baseline justify-between">
            <h3 className="text-xs uppercase tracking-wide text-brand-600 dark:text-brand-400">
              Companies
            </h3>
            <span className="text-2xl font-bold tabular-nums text-brand-900 dark:text-brand-50">
              {orgs.length}
            </span>
          </div>
          <div className="mt-2">
            {buckets.pending > 0 && (
              <SummaryStat label={LIFECYCLE_META.pending.label} count={buckets.pending} dotClass={LIFECYCLE_META.pending.dot} />
            )}
            <SummaryStat label={LIFECYCLE_META.active.label} count={buckets.active} dotClass={LIFECYCLE_META.active.dot} />
            <SummaryStat label={LIFECYCLE_META.expired.label} count={buckets.expired} dotClass={LIFECYCLE_META.expired.dot} />
            <SummaryStat label={LIFECYCLE_META.dormant.label} count={buckets.dormant} dotClass={LIFECYCLE_META.dormant.dot} />
            <SummaryStat label={LIFECYCLE_META.suspended.label} count={buckets.suspended} dotClass={LIFECYCLE_META.suspended.dot} />
          </div>
          <p className="mt-3 text-[11px] leading-relaxed text-brand-600 dark:text-brand-400">
            Dormant = no activity in {DORMANT_DAYS} days. Expired = subscription end date in the past.
          </p>
        </div>
      </div>
    </div>
  );
}

export function OrganizationsPage() {
  const [organizations, setOrganizations] = useState<AdminOrganization[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [impersonating, setImpersonating] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editingOrganizationId, setEditingOrganizationId] = useState<string | null>(null);
  // Id of the org whose details are shown in the right pane, or null.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Cards or a table; remembered in this browser.
  const [view, setView] = useState<"grid" | "list">(() =>
    localStorage.getItem("upande.admin.companiesView") === "list" ? "list" : "grid",
  );
  const pickView = (v: "grid" | "list") => {
    setView(v);
    localStorage.setItem("upande.admin.companiesView", v);
  };
  // Top-bar filters: a specific organization, and/or a lifecycle bucket.
  const [filterOrgId, setFilterOrgId] = useState("");
  const [filterLifecycle, setFilterLifecycle] = useState("");

  useLiveReload((silent) => {
    adminApi
      .getOrganizations()
      .then(({ organizations: o }) => setOrganizations(o))
      .catch((err: unknown) => {
        !silent && setError(err instanceof Error ? err.message : "Failed to load companies");
      })
      .finally(() => setLoading(false));
    // Members for the detail pane. Non-fatal: the page works without them.
    adminApi
      .getUsers()
      .then(({ users: u }) => setUsers(u))
      .catch(() => undefined);
  }, ["companies", "users"]);

  // Apply the top-bar filters to the card grid. The summary pane always counts
  // the full, unfiltered set.
  const visibleOrgs = useMemo(() => {
    const now = Date.now();
    return organizations.filter((o) => {
      if (filterOrgId && o.id !== filterOrgId) return false;
      if (filterLifecycle && classifyOrg(o, now) !== filterLifecycle) return false;
      return true;
    });
  }, [organizations, filterOrgId, filterLifecycle]);

  if (loading) {
    return (
      <div className="flex flex-col flex-1 min-h-0">
        <PageHeader title="Companies" />
        <SkeletonCards
          count={6}
          className="mt-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-3"
          cardClassName="h-40"
        />
      </div>
    );
  }

  if (error) {
    return (
      <div className="px-4 py-3 rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-sm text-red-700 dark:text-red-400">
        {error}
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 min-h-0">
      <PageHeader
        title="Companies"
        actions={
          <>
            <div className="w-56">
              <SearchSelect
                options={organizations.map((o) => ({ value: o.id, label: o.name }))}
                value={filterOrgId}
                onChange={setFilterOrgId}
                placeholder="All companies"
                allLabel="All companies"
              />
            </div>
            <Select
              value={filterLifecycle}
              onChange={(e) => setFilterLifecycle(e.target.value)}
              className="px-3 py-2 text-sm rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-900 text-brand-700 dark:text-brand-200 focus:outline-none focus:ring-2 focus:ring-brand-500 transition-colors"
            >
              <option value="">All statuses</option>
              <option value="active">{LIFECYCLE_META.active.label}</option>
              <option value="expired">{LIFECYCLE_META.expired.label}</option>
              <option value="dormant">{LIFECYCLE_META.dormant.label}</option>
              <option value="suspended">{LIFECYCLE_META.suspended.label}</option>
              <option value="pending">{LIFECYCLE_META.pending.label}</option>
            </Select>
            <div role="group" aria-label="View" className="inline-flex rounded border border-brand-300 dark:border-brand-600 overflow-hidden">
              {(["grid", "list"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  onClick={() => pickView(v)}
                  aria-pressed={view === v}
                  aria-label={v === "grid" ? "Grid view" : "List view"}
                  title={v === "grid" ? "Grid view" : "List view"}
                  className={`inline-flex h-[2.125rem] w-9 items-center justify-center transition-colors ${
                    view === v
                      ? "bg-brand-800 text-white dark:bg-brand-200 dark:text-brand-900"
                      : "bg-white dark:bg-brand-900 text-brand-600 dark:text-brand-400 hover:bg-brand-100 dark:hover:bg-brand-800"
                  }`}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="h-4 w-4">
                    {v === "grid" ? (
                      <>
                        <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
                        <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
                        <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
                        <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
                      </>
                    ) : (
                      <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />
                    )}
                  </svg>
                </button>
              ))}
            </div>
            <CreateOrganizationForm
              onCreated={(org) => setOrganizations((prev) => [org, ...prev])}
            />
          </>
        }
      />

      {/* flex-1 + min-h-0 fills the remaining height of <main> (a flex column)
          so the page never scrolls; each column scrolls within its own box. */}
      <div className="mt-6 flex flex-col lg:flex-row gap-6 items-stretch flex-1 min-h-0 overflow-hidden">
      <div className="flex-1 min-w-0 overflow-y-auto hide-scrollbar">
        {visibleOrgs.length === 0 ? (
          <div className="px-4 py-12 text-center text-brand-600 dark:text-brand-400 rounded-lg border border-brand-200 dark:border-brand-700">
            {organizations.length === 0
              ? "No companies found."
              : "No companies match the current filters."}
          </div>
        ) : (
          view === "list" ? (
            <div className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 overflow-x-auto">
              <table className="w-full text-sm text-brand-800 dark:text-brand-100">
                <thead className="text-left text-xs text-brand-600 dark:text-brand-400 border-b border-brand-200 dark:border-brand-700">
                  <tr>
                    <th className="px-3 py-2 font-medium">Company</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Plan</th>
                    <th className="px-3 py-2 font-medium text-right">Users</th>
                    <th className="px-3 py-2 font-medium text-right">Projects</th>
                    <th className="px-3 py-2 font-medium text-right">Apps</th>
                    <th className="px-3 py-2"></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-brand-100 dark:divide-brand-800">
                  {visibleOrgs.map((org) => (
                    <tr
                      key={org.id}
                      onClick={() => setSelectedId(org.id)}
                      aria-selected={selectedId === org.id}
                      className={`cursor-pointer transition-colors ${
                        selectedId === org.id
                          ? "bg-brand-100 dark:bg-brand-800 shadow-[inset_3px_0_0_0_theme(colors.lime.500)]"
                          : "hover:bg-brand-50 dark:hover:bg-brand-800/40"
                      }`}
                    >
                      <td className="px-3 py-2.5">
                        <p className="font-semibold text-brand-900 dark:text-brand-50">{org.name}</p>
                        <p className="font-mono text-xs text-brand-600 dark:text-brand-400">{org.id}</p>
                      </td>
                      <td className="px-3 py-2.5"><StatusBadge status={org.status} /></td>
                      <td className="px-3 py-2.5"><PlanBadge plan={org.plan} /></td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-brand-800 dark:text-brand-100">{org.counts?.users ?? 0}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-brand-800 dark:text-brand-100">{org.counts?.projects ?? 0}</td>
                      <td className="px-3 py-2.5 text-right tabular-nums text-brand-800 dark:text-brand-100">{org.counts?.apps ?? 0}</td>
                      <td className="px-3 py-2.5" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center justify-end gap-2">
                          {org.addons && org.addons.length > 0 && <AddonsTag addons={org.addons} />}
                          <button
                            onClick={() => setEditingOrganizationId(org.id)}
                            className="text-xs px-3 py-1 rounded border border-brand-300 dark:border-brand-600 text-brand-600 dark:text-brand-300 hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors whitespace-nowrap"
                          >
                            Edit Quota
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
            {visibleOrgs.map((org) => {
              const selected = selectedId === org.id;
              return (
                <div
                  key={org.id}
                  onClick={() => setSelectedId(org.id)}
                  className={`flex flex-col rounded-lg border p-4 cursor-pointer transition-colors ${
                    selected
                      ? "border-brand-400 dark:border-brand-500 bg-brand-50 dark:bg-brand-800/60 ring-1 ring-brand-400 dark:ring-brand-500"
                      : "border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 hover:bg-brand-50 dark:hover:bg-brand-800/40"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold text-brand-900 dark:text-brand-50 break-words">
                        {org.name}
                      </h3>
                      <p className="mt-0.5 font-mono text-xs text-brand-600 dark:text-brand-400 break-all">
                        {org.id}
                      </p>
                    </div>
                    <StatusBadge status={org.status} />
                  </div>

                  <div className="mt-3 flex items-center gap-2">
                    <PlanBadge plan={org.plan} />
                    <span className="text-xs text-brand-600 dark:text-brand-400 tabular-nums">
                      {new Date(org.createdAt).toLocaleDateString()}
                    </span>
                  </div>

                  <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                    {[
                      { label: "Users", value: org.counts?.users ?? 0 },
                      { label: "Projects", value: org.counts?.projects ?? 0 },
                      { label: "Apps", value: org.counts?.apps ?? 0 },
                    ].map((stat) => (
                      <div
                        key={stat.label}
                        className="rounded border border-brand-100 dark:border-brand-800 py-1.5"
                      >
                        <div className="text-sm font-semibold text-brand-800 dark:text-brand-200 tabular-nums">
                          {stat.value}
                        </div>
                        <div className="text-[10px] uppercase tracking-wide text-brand-600 dark:text-brand-400">
                          {stat.label}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="mt-4 flex items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
                    <button
                      onClick={() => setEditingOrganizationId(org.id)}
                      className="text-xs px-3 py-1 rounded border border-brand-300 dark:border-brand-600 text-brand-600 dark:text-brand-300 hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors"
                    >
                      Edit Quota
                    </button>
                    {org.addons && org.addons.length > 0 && <AddonsTag addons={org.addons} />}
                  </div>
                </div>
              );
            })}
          </div>
          )
        )}
      </div>

        {editingOrganizationId && (() => {
          const org = organizations.find((o) => o.id === editingOrganizationId);
          return org ? (
            <QuotaForm
              organizationId={org.id}
              organizationName={org.name}
              quota={org.quota}
              onSave={(saved) => {
                setOrganizations((prev) => prev.map((o) => (o.id === org.id ? { ...o, quota: saved } : o)));
                setEditingOrganizationId(null);
              }}
              onCancel={() => setEditingOrganizationId(null)}
            />
          ) : null;
        })()}

        {/* Right pane: lifecycle summary until an org is selected, then details.
            Scrolls internally so long content never scrolls the page. */}
        <aside
          key={selectedId ?? "summary"}
          className="w-full lg:w-96 lg:flex-shrink-0 h-full overflow-y-auto hide-scrollbar rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900">
          {selectedId ? (
            <OrganizationDetailPane
              org={organizations.find((o) => o.id === selectedId) ?? null}
              members={users.filter((u) => u.organizationId === selectedId)}
              onClose={() => setSelectedId(null)}
              onImpersonate={setImpersonating}
              onAddonsChanged={(id, enabled) =>
                setOrganizations((list) => list.map((o) => (o.id === id ? { ...o, addons: enabled } : o)))
              }
              onApproved={(id) => {
                setOrganizations((list) => list.map((o) => (o.id === id ? { ...o, status: "active" } : o)));
                setUsers((list) =>
                  list.map((u) => (u.organizationId === id && u.status === "pending" ? { ...u, status: "active" } : u)),
                );
              }}
            />
          ) : (
            <SummaryPane orgs={organizations} />
          )}
        </aside>
      </div>

      <ImpersonateDialog target={impersonating} onClose={() => setImpersonating(null)} />
    </div>
  );
}
