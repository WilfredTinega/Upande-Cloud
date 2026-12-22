import { FormEvent, useEffect, useState } from "react";
import { useAuth } from "../lib/auth";
import { authApi, clearToken, githubApi } from "../lib/api";
import { PasswordInput } from "../components/PasswordInput";
import { Skeleton } from "../components/Skeleton";

// Each person links their own GitHub account; their apps deploy from it.
function GithubCard() {
  const [status, setStatus] = useState<{ connected: boolean; login?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    githubApi
      .status()
      .then(setStatus)
      .catch(() => setStatus({ connected: false }));
  }, []);

  async function connect() {
    setBusy(true);
    setError(null);
    try {
      const { url } = await githubApi.authorize();
      window.location.assign(url);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect GitHub");
      setBusy(false);
    }
  }

  async function disconnect() {
    setBusy(true);
    setError(null);
    try {
      await githubApi.disconnect();
      setStatus({ connected: false });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not disconnect GitHub");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 p-6 mb-6">
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="h-6 w-6 shrink-0 text-brand-800 dark:text-brand-100">
            <path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.87-1.37-3.87-1.37-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.28 1.19-3.09-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.78 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.83 1.19 3.09 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z" />
          </svg>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-brand-900 dark:text-brand-50">GitHub</h2>
            {status === null ? (
              <Skeleton className="mt-1 h-4 w-32" />
            ) : (
              <p className="text-sm text-brand-600 dark:text-brand-400 break-all">
                {status.connected ? `Connected as ${status.login ?? "your account"}` : "Not connected"}
              </p>
            )}
          </div>
        </div>
        {status === null && <Skeleton className="h-9 w-36 shrink-0" />}
        {status &&
          (status.connected ? (
            <button
              type="button"
              disabled={busy}
              onClick={disconnect}
              className="shrink-0 px-4 py-2 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-200 text-sm font-semibold hover:bg-brand-50 dark:hover:bg-brand-800 disabled:opacity-50 transition-colors"
            >
              {busy ? "Disconnecting…" : "Disconnect"}
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={connect}
              className="shrink-0 px-4 py-2 rounded bg-brand-700 dark:bg-brand-200 text-white dark:text-brand-900 text-sm font-semibold hover:bg-brand-800 dark:hover:bg-brand-100 disabled:opacity-50 transition-colors"
            >
              {busy ? "Redirecting…" : "Connect GitHub"}
            </button>
          ))}
      </div>
      {error && <p className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}

function ChangePasswordCard() {
  const { user, adoptToken } = useAuth();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const input =
    "px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setDone(false);
    if (next !== confirm) {
      setError("The new passwords don't match.");
      return;
    }
    setBusy(true);
    try {
      const res = await authApi.changePassword(current, next);
      await adoptToken(res.token);
      setCurrent("");
      setNext("");
      setConfirm("");
      setDone(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change the password");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-lg border border-brand-200 dark:border-brand-700 bg-white dark:bg-brand-900 p-6 mb-6">
      <h2 className="text-lg font-semibold text-brand-900 dark:text-brand-50 mb-4">
        {user?.mustChangePassword ? "Set your own password" : "Change password"}
      </h2>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          {user?.mustChangePassword ? "Temporary password" : "Current password"}
          <PasswordInput required autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          New password
          <PasswordInput required minLength={8} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          Confirm new password
          <PasswordInput required minLength={8} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className={input} />
        </label>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        {done && <p className="text-sm text-green-700 dark:text-green-400">Password changed.</p>}
        <div>
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 rounded bg-brand-700 dark:bg-brand-200 text-white dark:text-brand-900 text-sm font-semibold hover:bg-brand-800 dark:hover:bg-brand-100 disabled:opacity-50 transition-colors"
          >
            {busy ? "Saving…" : "Change password"}
          </button>
        </div>
      </form>
    </div>
  );
}

export function AccountPage() {
  const { user, logout } = useAuth();
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleDelete(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      await authApi.deleteAccount(password);
      // Account is gone — drop the now-useless token and return to login.
      clearToken();
      logout();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete account");
      setBusy(false);
    }
  }

  return (
    <div className="max-w-xl">
      <h1 className="text-2xl font-semibold text-brand-800 dark:text-brand-100 mb-2">Account</h1>
      <p className="text-sm text-brand-600 dark:text-brand-400 mb-8">
        Signed in as <span className="font-medium text-brand-700 dark:text-brand-300">{user?.email}</span>.
      </p>

      <GithubCard />
      <ChangePasswordCard />

      {/* Danger zone */}
      <div className="rounded-lg border border-red-300 dark:border-red-800 bg-red-50/50 dark:bg-red-950/20 p-6">
        <h2 className="text-lg font-semibold text-red-700 dark:text-red-400 mb-1">Delete account</h2>
        <p className="text-sm text-brand-600 dark:text-brand-400 mb-4">
          Permanently delete your account and everything in it — projects, apps, deployments and
          running sites. This cannot be undone.
        </p>

        {!confirming ? (
          <button
            onClick={() => setConfirming(true)}
            className="px-4 py-2 rounded bg-red-600 text-white text-sm font-semibold hover:bg-red-700 transition-colors"
          >
            Delete my account
          </button>
        ) : (
          <form onSubmit={handleDelete} className="flex flex-col gap-3">
            <label className="text-sm font-medium text-brand-700 dark:text-brand-300">
              Confirm your password to continue
            </label>
            <PasswordInput
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoFocus
              autoComplete="current-password"
              placeholder="Current password"
              className="px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm focus:outline-none focus:ring-2 focus:ring-red-500 transition-colors"
            />
            {error && (
              <p className="text-sm text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/30 rounded px-3 py-2 border border-red-200 dark:border-red-800">
                {error}
              </p>
            )}
            <div className="flex items-center gap-2">
              <button
                type="submit"
                disabled={busy || !password}
                className="px-4 py-2 rounded bg-red-600 text-white text-sm font-semibold hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {busy ? "Deleting..." : "Permanently delete"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setConfirming(false);
                  setPassword("");
                  setError(null);
                }}
                className="px-4 py-2 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-300 text-sm font-medium hover:bg-brand-100 dark:hover:bg-brand-800 transition-colors"
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
