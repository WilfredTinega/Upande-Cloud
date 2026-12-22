import { useCallback, useEffect, useState } from "react";
import { adminApi, type MailPasswordTarget, type MailStatus } from "../lib/api";
import { PasswordInput } from "../components/PasswordInput";
import { useAuth } from "../lib/auth";
import { PageHeader } from "../components/PageHeader";
import { Skeleton } from "../components/Skeleton";
import { useToast } from "../context/ToastContext";

const card = "rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900";
const th = "px-4 py-2 text-left text-xs font-semibold uppercase tracking-wide text-brand-600 dark:text-brand-400";
const td = "px-4 py-2.5 text-sm text-brand-800 dark:text-brand-200 align-top";
const btn =
  "text-sm px-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 font-medium hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors";

function Dot({ ok }: { ok: boolean }) {
  return (
    <span
      className={`inline-block h-2.5 w-2.5 rounded-full ${ok ? "bg-green-500" : "bg-red-500"}`}
      aria-label={ok ? "OK" : "Missing"}
    />
  );
}

const PASSWORDS: { target: MailPasswordTarget; label: string; login: (d: MailStatus) => string; where: (d: MailStatus) => string }[] = [
  { target: "mail-admin", label: "Mail admin", login: (d) => `admin@${d.domain}`, where: (d) => `${d.adminUrl} · ${d.webmailUrl}` },
  { target: "webmail-admin", label: "Webmail admin panel", login: () => "admin", where: (d) => `${d.webmailUrl}/?admin` },
  { target: "recovery", label: "Recovery admin", login: () => "admin", where: (d) => d.adminUrl },
];

function PasswordDialog({
  label,
  onClose,
  onSave,
}: {
  label: string;
  onClose: () => void;
  onSave: (password: string) => Promise<void>;
}) {
  const [pw, setPw] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const input =
    "px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-100 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500";
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pw.length < 8) return setErr("At least 8 characters.");
    if (pw !== confirm) return setErr("The passwords do not match.");
    setBusy(true);
    setErr(null);
    try {
      await onSave(pw);
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : "Could not change the password");
      setBusy(false);
    }
  }
  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={`Change password — ${label}`}>
      <form onSubmit={submit} className="w-full max-w-sm rounded-lg bg-white dark:bg-brand-900 border border-brand-200 dark:border-brand-700 shadow-xl p-6 flex flex-col gap-4">
        <h2 className="text-base font-semibold text-brand-900 dark:text-brand-50">Change password — {label}</h2>
        {err && (
          <div className="px-3 py-2 rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-sm text-red-700 dark:text-red-400">{err}</div>
        )}
        <label className="flex flex-col gap-1 text-sm text-brand-700 dark:text-brand-300">
          New password
          <PasswordInput autoFocus autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1 text-sm text-brand-700 dark:text-brand-300">
          Confirm new password
          <PasswordInput autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className={input} />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className={btn}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={busy}
            className="text-sm px-3 py-1.5 rounded bg-brand-800 dark:bg-brand-200 text-white dark:text-brand-900 font-medium hover:bg-brand-700 dark:hover:bg-brand-300 disabled:opacity-50 transition-colors"
          >
            {busy ? "Saving…" : "Save password"}
          </button>
        </div>
      </form>
    </div>
  );
}

const mb = (b: number | null) => (b == null ? "—" : `${Math.round(b / 1024 / 1024)} MB`);

export function MailPage() {
  const { success } = useToast();
  const [data, setData] = useState<MailStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [editing, setEditing] = useState<MailPasswordTarget | null>(null);
  const { user } = useAuth();
  const superadmin = user?.role === "superadmin";

  const load = useCallback(() => {
    setChecking(true);
    adminApi
      .getMail()
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load mail status"))
      .finally(() => setChecking(false));
  }, []);
  useEffect(load, [load]);

  const copy = (v: string) => navigator.clipboard.writeText(v).then(() => success("Copied"));

  return (
    <div className="h-full flex flex-col overflow-auto">
      <PageHeader
        title="Mail"
        actions={
          data && (
            <div className="flex items-center gap-2">
              <button onClick={load} disabled={checking} className={`${btn} disabled:opacity-50`}>
                {checking ? "Checking…" : "Check again"}
              </button>
              <a href={data.webmailUrl} target="_blank" rel="noopener" className={btn}>
                Webmail
              </a>
              <a
                href={data.adminUrl}
                target="_blank"
                rel="noopener"
                className="text-sm px-3 py-1.5 rounded bg-brand-800 dark:bg-brand-200 text-white dark:text-brand-900 font-medium hover:bg-brand-700 dark:hover:bg-brand-300 transition-colors"
              >
                Mail admin
              </a>
            </div>
          )
        }
      />

      {error && (
        <div className="mt-6 px-4 py-3 rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-sm text-red-700 dark:text-red-400">
          {error}
        </div>
      )}

      {!data ? (
        !error && (
          <div role="status" aria-label="Loading" className="mt-6 flex flex-col gap-4">
            <div className="grid grid-cols-4 gap-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-20 rounded-lg" />
              ))}
            </div>
            <Skeleton className="h-72 rounded-lg" />
          </div>
        )
      ) : (
        <div className="mt-6 flex flex-col gap-6">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              { label: "Domain", value: data.domain },
              { label: "Mail host", value: data.host },
              { label: "Public IP", value: data.publicIp ?? "—" },
              {
                label: "DNS",
                value: `${data.dns.filter((c) => c.ok).length} / ${data.dns.length} OK`,
              },
            ].map((t) => (
              <div key={t.label} className={`${card} px-4 py-3`}>
                <p className="text-xs text-brand-600 dark:text-brand-400">{t.label}</p>
                <p className="mt-1 text-base font-semibold text-brand-900 dark:text-brand-50 font-mono truncate" title={t.value}>
                  {t.value}
                </p>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className={card}>
              <h2 className="px-4 pt-3 pb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Services</h2>
              <table className="w-full">
                <thead>
                  <tr className="border-y border-brand-200 dark:border-brand-700">
                    <th className={th}>Service</th>
                    <th className={th}>Status</th>
                    <th className={th}>Memory</th>
                  </tr>
                </thead>
                <tbody>
                  {data.containers.map((c) => (
                    <tr key={c.key} className="border-b last:border-0 border-brand-100 dark:border-brand-800">
                      <td className={td}>{c.label}</td>
                      <td className={td}>
                        <span className="inline-flex items-center gap-2">
                          <Dot ok={c.running} />
                          {c.running ? (c.health === "unhealthy" ? "Unhealthy" : "Running") : "Stopped"}
                        </span>
                      </td>
                      <td className={td}>{mb(c.memoryBytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className={card}>
              <h2 className="px-4 pt-3 pb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Ports</h2>
              <table className="w-full">
                <thead>
                  <tr className="border-y border-brand-200 dark:border-brand-700">
                    <th className={th}>Port</th>
                    <th className={th}>Server</th>
                    <th className={th}>Public</th>
                  </tr>
                </thead>
                <tbody>
                  {data.ports.map((p) => (
                    <tr key={p.port} className="border-b last:border-0 border-brand-100 dark:border-brand-800">
                      <td className={td}>
                        <span className="font-mono">{p.port}</span>{" "}
                        <span className="text-brand-500 dark:text-brand-400">{p.label}</span>
                      </td>
                      <td className={td}>
                        <span className="inline-flex items-center gap-2">
                          <Dot ok={p.listening} />
                          {p.listening ? "Listening" : "Closed"}
                        </span>
                      </td>
                      <td className={td}>
                        <span className="inline-flex items-center gap-2">
                          <Dot ok={p.public} />
                          {p.public ? "Reachable" : "Not reachable"}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {superadmin && (
            <div className={card}>
              <h2 className="px-4 pt-3 pb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Passwords</h2>
              <table className="w-full">
                <thead>
                  <tr className="border-y border-brand-200 dark:border-brand-700">
                    <th className={th}>Account</th>
                    <th className={th}>Login</th>
                    <th className={th}>Used at</th>
                    <th className={th} />
                  </tr>
                </thead>
                <tbody>
                  {PASSWORDS.map((p) => (
                    <tr key={p.target} className="border-b last:border-0 border-brand-100 dark:border-brand-800">
                      <td className={td}>{p.label}</td>
                      <td className={`${td} font-mono`}>{p.login(data)}</td>
                      <td className={`${td} font-mono text-xs`}>{p.where(data)}</td>
                      <td className={`${td} text-right`}>
                        <button onClick={() => setEditing(p.target)} className={btn}>
                          Change password
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className={card}>
            <h2 className="px-4 pt-3 pb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">DNS records</h2>
            <table className="w-full table-fixed">
              <thead>
                <tr className="border-y border-brand-200 dark:border-brand-700">
                  <th className={`${th} w-40`}>Record</th>
                  <th className={`${th} w-16`}>Type</th>
                  <th className={`${th} w-72`}>Name</th>
                  <th className={th}>Value</th>
                  <th className={`${th} w-28`}>Status</th>
                </tr>
              </thead>
              <tbody>
                {data.dns.map((c) => (
                  <tr key={c.key} className="border-b last:border-0 border-brand-100 dark:border-brand-800">
                    <td className={td}>{c.label}</td>
                    <td className={`${td} font-mono`}>{c.type ?? "—"}</td>
                    <td className={`${td} font-mono break-all`}>
                      {c.name ? (
                        <button onClick={() => copy(c.name!)} className="text-left hover:underline" title="Copy">
                          {c.name}
                        </button>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className={`${td} font-mono text-xs break-all`}>
                      {c.expected ? (
                        <button onClick={() => copy(c.expected!)} className="text-left hover:underline" title="Copy">
                          {c.expected}
                        </button>
                      ) : (
                        "—"
                      )}
                      {!c.ok && c.found.length > 0 && (
                        <p className="mt-1 text-red-600 dark:text-red-400">Found: {c.found.join(" · ")}</p>
                      )}
                    </td>
                    <td className={td}>
                      <span className="inline-flex items-center gap-2">
                        <Dot ok={c.ok} />
                        {c.ok ? "OK" : c.found.length ? "Wrong" : "Missing"}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {editing && data && (
        <PasswordDialog
          label={PASSWORDS.find((p) => p.target === editing)!.label}
          onClose={() => setEditing(null)}
          onSave={async (pw) => {
            await adminApi.setMailPassword(editing, pw);
            success(`${PASSWORDS.find((p) => p.target === editing)!.label} password changed`);
            setEditing(null);
          }}
        />
      )}
    </div>
  );
}
