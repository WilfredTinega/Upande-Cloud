import { useEffect, useState } from "react";
import { mailApi, type MemberMail } from "../lib/api";
import { useToast } from "../context/ToastContext";

const th = "px-4 py-2 text-left text-xs font-semibold uppercase tracking-wide text-brand-600 dark:text-brand-400";
const td = "px-4 py-2.5 text-sm text-brand-800 dark:text-brand-200";

export function MailPage() {
  const toast = useToast();
  const [data, setData] = useState<MemberMail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mailApi
      .get()
      .then(setData)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Could not load mail"));
  }, []);

  const copy = (v: string) => navigator.clipboard.writeText(v).then(() => toast.success("Copied"));

  return (
    <div className="flex flex-col min-h-0 flex-1 overflow-auto">
      <div className="mb-4 shrink-0 flex items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold text-brand-900 dark:text-brand-50">Mail</h1>
          {data && <p className="text-sm text-brand-600 dark:text-brand-400 mt-0.5 font-mono">{data.domain}</p>}
        </div>
        {data && (
          <div className="flex items-center gap-2">
            <a
              href={data.accountUrl}
              target="_blank"
              rel="noopener"
              className="text-sm px-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 font-medium hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors"
            >
              My mail account
            </a>
            <a
              href={data.webmailUrl}
              target="_blank"
              rel="noopener"
              className="text-sm px-3 py-1.5 rounded bg-brand-800 dark:bg-brand-200 text-white dark:text-brand-900 font-medium hover:bg-brand-700 dark:hover:bg-brand-300 transition-colors"
            >
              Open webmail
            </a>
          </div>
        )}
      </div>

      {error && (
        <div className="px-4 py-3 rounded border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 text-sm text-red-700 dark:text-red-400">
          {error}
        </div>
      )}

      {data && (
        <div className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900">
          <h2 className="px-4 pt-3 pb-2 text-sm font-semibold text-brand-900 dark:text-brand-50">Mail app settings</h2>
          <table className="w-full">
            <thead>
              <tr className="border-y border-brand-200 dark:border-brand-700">
                <th className={th}>Service</th>
                <th className={th}>Server</th>
                <th className={th}>Port</th>
                <th className={th}>Security</th>
              </tr>
            </thead>
            <tbody>
              {data.settings.map((s) => (
                <tr key={`${s.label}-${s.port}`} className="border-b last:border-0 border-brand-100 dark:border-brand-800">
                  <td className={td}>{s.label}</td>
                  <td className={`${td} font-mono`}>
                    <button onClick={() => copy(s.host)} className="hover:underline" title="Copy">
                      {s.host}
                    </button>
                  </td>
                  <td className={`${td} font-mono`}>{s.port}</td>
                  <td className={td}>{s.security}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
