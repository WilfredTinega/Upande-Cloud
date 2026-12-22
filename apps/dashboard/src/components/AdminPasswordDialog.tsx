import { FormEvent, useEffect, useState } from "react";
import { Modal } from "./Modal";
import { appsApi, type AdminCredentials } from "../lib/api";
import { useToast } from "../context/ToastContext";
import { PasswordInput } from "./PasswordInput";

const INPUT =
  "w-full px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400";

// Administrator login of a deployed app. Saved encrypted on the platform so
// "Login as administrator" can sign straight in; when the app reads its admin
// password from an env var, saving also sets that and redeploys.
export function AdminPasswordDialog({
  appId,
  appName,
  onClose,
  onSaved,
}: {
  appId: string;
  appName: string;
  onClose: () => void;
  /** Called after a successful save; redeploying = a deploy was started. */
  onSaved: (redeploying: boolean) => void;
}) {
  const toast = useToast();
  const toastError = toast.error; // stable (useCallback); the toast object itself is not
  const [info, setInfo] = useState<AdminCredentials | null>(null);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    appsApi
      .adminCredentials(appId)
      .then((c) => {
        setInfo(c);
        setUsername(c.username ?? "");
      })
      .catch((err: unknown) => toastError(err instanceof Error ? err.message : "Failed to load"));
  }, [appId, toastError]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const res = await appsApi.setAdminCredentials(appId, {
        ...(info?.kind === "managed" ? { username: username.trim() } : {}),
        password,
      });
      toast.success(
        res.redeploying ? "Admin password saved. Redeploying to apply it." : "Admin password saved.",
      );
      onSaved(res.redeploying);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={`Admin password — ${appName}`} onClose={() => !saving && onClose()}>
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        {info?.kind === "managed" && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor="admin-username" className="text-sm font-medium text-brand-700 dark:text-brand-300">
              Username
            </label>
            <input
              id="admin-username"
              className={INPUT}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="off"
              required
            />
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <label htmlFor="admin-password" className="text-sm font-medium text-brand-700 dark:text-brand-300">
            Password
            {info?.envKey && (
              <span className="ml-2 font-mono text-xs font-normal text-brand-600 dark:text-brand-400">
                {info.envKey}
              </span>
            )}
          </label>
          <PasswordInput
            id="admin-password"
            className={INPUT}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            minLength={8}
            required
          />
        </div>
        <div className="flex gap-3">
          <button
            type="submit"
            disabled={saving || !info}
            className="px-4 py-2 rounded bg-brand-700 dark:bg-brand-200 text-white dark:text-brand-900 text-sm font-semibold hover:bg-brand-800 dark:hover:bg-brand-100 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {saving ? "Saving..." : "Save"}
          </button>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-4 py-2 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 text-sm font-medium hover:bg-brand-50 dark:hover:bg-brand-800 transition-colors"
          >
            Cancel
          </button>
        </div>
      </form>
    </Modal>
  );
}
