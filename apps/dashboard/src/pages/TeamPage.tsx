import { FormEvent, useState } from "react";
import { teamApi } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useToast } from "../context/ToastContext";
import { Modal } from "../components/Modal";
import { Select } from "../components/Select";
import { TopBarCrumbs } from "../components/Breadcrumbs";
import { SkeletonTable } from "../components/Skeleton";
import type { TeamMember } from "../types";
import { PasswordInput } from "../components/PasswordInput";
import { useLiveReload } from "../lib/useLiveReload";

const INPUT =
  "px-3 py-2 rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-900 dark:text-brand-50 text-sm placeholder-brand-400 dark:placeholder-brand-500 focus:outline-none focus:ring-2 focus:ring-brand-500 dark:focus:ring-brand-400 transition-colors";
const BTN =
  "text-xs px-3 py-1 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-300 hover:bg-brand-100 dark:hover:bg-brand-800 disabled:opacity-50 transition-colors";

const ROLE_LABEL = { owner: "Owner", admin: "Admin", member: "Member" } as const;

function StatusBadge({ status }: { status: TeamMember["status"] }) {
  const base = "inline-block px-2 py-0.5 rounded text-xs font-medium";
  if (status === "active") return <span className={`${base} bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-400`}>active</span>;
  if (status === "pending") return <span className={`${base} bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300`}>waiting for approval</span>;
  return <span className={`${base} bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-400`}>suspended</span>;
}

// The organization's users, for its owners and admins.
export function TeamPage() {
  const { user } = useAuth();
  const toast = useToast();
  const [members, setMembers] = useState<TeamMember[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  useLiveReload((silent) => {
    teamApi
      .list()
      .then((r) => setMembers(r.members))
      .catch((e: unknown) => !silent && setError(e instanceof Error ? e.message : "Failed to load users"));
  }, ["team"]);

  async function act(id: string, run: () => Promise<{ member: TeamMember }>, done: string) {
    setBusy(id);
    try {
      const { member } = await run();
      setMembers((list) => list?.map((m) => (m.id === id ? member : m)) ?? null);
      toast.success(done);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col min-h-0 flex-1">
      <TopBarCrumbs items={[{ label: "Team" }]} />
      <div className="mb-3 shrink-0 flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold text-brand-900 dark:text-brand-50">Team</h1>
        <button
          type="button"
          onClick={() => setAdding(true)}
          className="px-3 py-1.5 rounded bg-brand-700 dark:bg-brand-200 text-white dark:text-brand-900 text-sm font-semibold hover:bg-brand-800 dark:hover:bg-brand-100 transition-colors"
        >
          Add user
        </button>
      </div>

      {error && <p className="mb-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      {!members && !error ? (
        <SkeletonTable columns={["User", "Role", "Status", ""]} rows={4} className="bg-white dark:bg-brand-900" />
      ) : (
        members && (
          <div className="bg-white dark:bg-brand-900 rounded-lg border border-brand-200 dark:border-brand-700 overflow-y-auto min-h-0">
            <table className="w-full text-sm">
              <thead className="sticky top-0 bg-white dark:bg-brand-900 text-left text-xs text-brand-600 dark:text-brand-400 border-b border-brand-200 dark:border-brand-700">
                <tr>
                  <th className="px-4 py-2 font-medium">User</th>
                  <th className="px-4 py-2 font-medium">Role</th>
                  <th className="px-4 py-2 font-medium">Status</th>
                  <th className="px-4 py-2"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-brand-100 dark:divide-brand-800">
                {members.map((m) => {
                  const fixed = m.orgRole === "owner" || m.role === "superadmin" || m.id === user?.id;
                  const isBusy = busy === m.id;
                  return (
                    <tr key={m.id}>
                      <td className="px-4 py-2.5">
                        <p className="text-brand-900 dark:text-brand-50">
                          {m.username}
                          {m.id === user?.id && <span className="ml-1.5 text-xs text-brand-600 dark:text-brand-400">(you)</span>}
                        </p>
                        <p className="text-xs text-brand-600 dark:text-brand-400">{m.email}</p>
                      </td>
                      <td className="px-4 py-2.5">
                        {fixed ? (
                          <span className="text-brand-700 dark:text-brand-300">{ROLE_LABEL[m.orgRole]}</span>
                        ) : (
                          <Select
                            value={m.orgRole}
                            disabled={isBusy}
                            aria-label={`Role of ${m.username}`}
                            onChange={(e) =>
                              act(m.id, () => teamApi.update(m.id, { orgRole: e.target.value as "admin" | "member" }), `${m.username} is now ${ROLE_LABEL[e.target.value as "admin" | "member"].toLowerCase()}`)
                            }
                            className="text-sm rounded border border-brand-300 dark:border-brand-600 bg-white dark:bg-brand-800 text-brand-700 dark:text-brand-300 px-2 py-1"
                          >
                            <option value="member">Member</option>
                            <option value="admin">Admin</option>
                          </Select>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <StatusBadge status={m.status} />
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        {!fixed && m.status === "pending" && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => act(m.id, () => teamApi.approve(m.id), `${m.username} approved`)}
                            className="text-xs px-3 py-1 rounded border border-green-600 bg-green-600 text-white hover:bg-green-700 disabled:opacity-50 transition-colors"
                          >
                            Approve
                          </button>
                        )}
                        {!fixed && m.status === "active" && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => act(m.id, () => teamApi.update(m.id, { status: "suspended" }), `${m.username} suspended`)}
                            className="text-xs px-3 py-1 rounded border border-red-300 dark:border-red-700 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 disabled:opacity-50 transition-colors"
                          >
                            Suspend
                          </button>
                        )}
                        {!fixed && m.status === "suspended" && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => act(m.id, () => teamApi.update(m.id, { status: "active" }), `${m.username} reactivated`)}
                            className={BTN}
                          >
                            Reactivate
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )
      )}

      {adding && (
        <AddUserDialog
          onClose={() => setAdding(false)}
          onAdded={(m) => {
            setMembers((list) => [...(list ?? []), m]);
            setAdding(false);
            toast.success(`${m.username} added`);
          }}
        />
      )}
    </div>
  );
}

function AddUserDialog({ onClose, onAdded }: { onClose: () => void; onAdded: (m: TeamMember) => void }) {
  const [username, setUsername] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [orgRole, setOrgRole] = useState<"admin" | "member">("member");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const { member } = await teamApi.add({ username: username.trim(), email: email.trim(), password, orgRole });
      onAdded(member);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add user");
      setSaving(false);
    }
  }

  return (
    <Modal title="Add user" onClose={onClose}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <label className="flex flex-col gap-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          Username
          <input className={INPUT} required pattern="[a-z0-9_-]{3,30}" value={username} onChange={(e) => setUsername(e.target.value)} placeholder="jdoe" autoFocus />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          Email
          <input className={INPUT} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="jdoe@example.com" />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          Temporary password
          <PasswordInput className={INPUT} required minLength={8} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1.5 text-sm font-medium text-brand-700 dark:text-brand-300">
          Role
          <Select value={orgRole} onChange={(e) => setOrgRole(e.target.value as "admin" | "member")} className={INPUT}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </Select>
        </label>
        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 rounded border border-brand-300 dark:border-brand-600 text-brand-700 dark:text-brand-300 text-sm hover:bg-brand-50 dark:hover:bg-brand-800 transition-colors">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="px-3 py-1.5 rounded bg-brand-700 dark:bg-brand-200 text-white dark:text-brand-900 text-sm font-semibold hover:bg-brand-800 dark:hover:bg-brand-100 disabled:opacity-50 transition-colors">
            {saving ? "Adding…" : "Add user"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
