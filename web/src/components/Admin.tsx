import { useEffect, useState } from "react";
import { api, errMsg } from "../lib/api";
import { relTime } from "../lib/util";
import type { User } from "../types";
import { Badge, Button, Dialog, Input, Spinner } from "./ui";
import { useHub } from "../lib/hub";

export default function Admin() {
  const hub = useHub();
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [create, setCreate] = useState(false);
  const [reset, setReset] = useState<User | null>(null);
  const [form, setForm] = useState({ username: "", email: "", password: "", role: "user" });
  const [newPassword, setNewPassword] = useState("");
  const [saving, setSaving] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.get<{ users: User[] }>("/users");
      setUsers(Array.isArray(res?.users) ? res.users : []);
      setError(null);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  async function withBusy(fn: () => Promise<void>) {
    setSaving(true);
    try {
      await fn();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  }

  if (hub.user.role !== "admin") {
    return (
      <div className="p-6">
        <p className="text-sm">Administrator access required.</p>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 overflow-y-auto p-4">
      <header className="flex flex-wrap items-center gap-2">
        <h1 className="text-base font-semibold">Users</h1>
        <Button variant="primary" size="sm" onClick={() => setCreate(true)}>
          Create user
        </Button>
        <Button size="sm" disabled={loading} onClick={() => void load()}>
          {loading ? <Spinner /> : null} Refresh
        </Button>
      </header>
      {error ? <p className="text-xs text-red-500">{error}</p> : null}

      <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
        <table className="w-full text-left text-[13px]">
          <thead className="bg-zinc-100 text-[11px] uppercase text-zinc-500 dark:bg-zinc-800/70">
            <tr>
              <th className="px-2 py-1.5">User</th>
              <th className="px-2 py-1.5">Role</th>
              <th className="px-2 py-1.5">State</th>
              <th className="px-2 py-1.5">Created</th>
              <th className="px-2 py-1.5" />
            </tr>
          </thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="border-t border-zinc-200 dark:border-zinc-800">
                <td className="px-2 py-1.5">
                  {u.username}
                  <div className="mono text-[10px] text-zinc-500">
                    {u.email} · {u.id}
                  </div>
                </td>
                <td className="px-2 py-1.5">
                  <select
                    className="h-7 rounded border border-zinc-300 bg-white px-1 text-xs dark:border-zinc-700 dark:bg-zinc-900"
                    value={u.role}
                    disabled={saving || u.id === hub.user.id}
                    onChange={(e) =>
                      void withBusy(async () => {
                        await api.patchUser(u.id, { role: e.target.value });
                        await load();
                      })
                    }
                  >
                    <option value="user">user</option>
                    <option value="admin">admin</option>
                  </select>
                </td>
                <td className="px-2 py-1.5">
                  <Badge tone={u.disabled ? "red" : "green"}>{u.disabled ? "disabled" : "enabled"}</Badge>
                </td>
                <td className="px-2 py-1.5">{relTime(u.created_at)}</td>
                <td className="px-2 py-1.5">
                  <div className="flex justify-end gap-1.5">
                    <Button size="sm" disabled={saving} onClick={() => setReset(u)}>
                      Reset password
                    </Button>
                    <Button
                      size="sm"
                      variant={u.disabled ? "outline" : "danger"}
                      disabled={saving || u.id === hub.user.id}
                      tooltip={u.id === hub.user.id ? "You cannot disable yourself" : undefined}
                      onClick={() =>
                        void withBusy(async () => {
                          await api.patchUser(u.id, { disabled: !u.disabled });
                          await load();
                        })
                      }
                    >
                      {u.disabled ? "Enable" : "Disable"}
                    </Button>
                  </div>
                </td>
              </tr>
            ))}
            {!loading && users.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-2 py-3 text-xs text-zinc-500">
                  No users.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>

      <Dialog
        open={create}
        onClose={() => setCreate(false)}
        title="Create user"
        footer={
          <>
            <Button onClick={() => setCreate(false)}>Cancel</Button>
            <Button
              variant="primary"
              disabled={saving || !form.username || !form.email || !form.password}
              onClick={() =>
                void withBusy(async () => {
                  await api.createUser(form);
                  setCreate(false);
                  setForm({ username: "", email: "", password: "", role: "user" });
                  await load();
                })
              }
            >
              {saving ? <Spinner /> : null} Create
            </Button>
          </>
        }
      >
        <Input
          label="Username"
          autoFocus
          value={form.username}
          onChange={(e) => setForm({ ...form, username: e.target.value })}
        />
        <Input
          label="Email"
          type="email"
          value={form.email}
          onChange={(e) => setForm({ ...form, email: e.target.value })}
        />
        <Input
          label="Password"
          type="password"
          hint="at least 10 characters"
          value={form.password}
          onChange={(e) => setForm({ ...form, password: e.target.value })}
        />
        <Input
          label="Role"
          value={form.role}
          onChange={(e) => setForm({ ...form, role: e.target.value })}
          list="roles"
        />
        <datalist id="roles">
          <option value="user" />
          <option value="admin" />
        </datalist>
      </Dialog>

      <Dialog
        open={!!reset}
        onClose={() => {
          setReset(null);
          setNewPassword("");
        }}
        title={`Reset password — ${reset?.username ?? ""}`}
        footer={
          <>
            <Button
              onClick={() => {
                setReset(null);
                setNewPassword("");
              }}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={saving || !newPassword}
              onClick={() =>
                void withBusy(async () => {
                  if (!reset) return;
                  await api.patchUser(reset.id, { password: newPassword });
                  setReset(null);
                  setNewPassword("");
                  await load();
                })
              }
            >
              {saving ? <Spinner /> : null} Set password
            </Button>
          </>
        }
      >
        <Input
          label="New password"
          type="password"
          autoFocus
          value={newPassword}
          onChange={(e) => setNewPassword(e.target.value)}
        />
      </Dialog>
    </div>
  );
}
