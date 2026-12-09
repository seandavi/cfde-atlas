/** Optional sign-in and saved history in the UI (#81). */
import { Button, Empty, Text } from "@cloudflare/kumo";
import { ClockCounterClockwiseIcon, SignInIcon, SignOutIcon, XIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useState } from "react";
import { SIDE_PANEL_CLASS } from "./panel";

export type User = { sub: string; name: string | null; email: string | null };
export type HistoryItem = { id: string; title: string | null; created_at: number; updated_at: number };
type Me = { user: User | null; sessions: HistoryItem[]; signInAvailable: boolean };

export function useMe() {
  const [me, setMe] = useState<Me>({ user: null, sessions: [], signInAvailable: false });
  const load = useCallback(async (init?: RequestInit) => {
    try {
      const res = await fetch("/api/me", init);
      if (res.ok) setMe(await res.json());
    } catch {
      // keep the last state
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  /** Record use of a conversation in the signed-in user's history (no-op when anonymous). */
  const touch = useCallback(
    (id: string, title?: string) => {
      if (!me.user) return;
      void load({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, title }) });
    },
    [me.user, load]
  );
  const hide = useCallback(
    (id: string) =>
      void load({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, hide: true }) }),
    [load]
  );
  return { ...me, touch, hide };
}

export function AccountButton({ user, signInAvailable, session }: { user: User | null; signInAvailable: boolean; session: string }) {
  if (!signInAvailable) return null;
  if (!user)
    return (
      <Button
        variant="secondary"
        size="sm"
        icon={<SignInIcon size={15} />}
        aria-label="Sign in"
        title="Sign in to keep your conversations across visits and devices"
        onClick={() => (location.href = `/auth/login?next=${encodeURIComponent(`/?s=${session}`)}`)}
      >
        <span className="hidden sm:inline">Sign in</span>
      </Button>
    );
  return (
    <Button
      variant="ghost"
      size="sm"
      icon={<SignOutIcon size={15} />}
      title={`Signed in as ${user.name ?? user.email ?? "you"}. Sign out.`}
      onClick={() => (location.href = "/auth/logout")}
    >
      <span className="hidden max-w-[10rem] truncate md:inline">{user.name ?? user.email ?? "Signed in"}</span>
    </Button>
  );
}

function when(ts: number): string {
  const d = new Date(ts);
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

export function HistoryPanel({
  user,
  sessions,
  current,
  onOpen,
  onHide,
  onClose
}: {
  user: User | null;
  sessions: readonly HistoryItem[];
  current: string;
  onOpen: (id: string) => void;
  onHide: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <aside className={SIDE_PANEL_CLASS} aria-label="History" data-side-panel tabIndex={-1}>
      <div className="flex h-[68px] shrink-0 items-center justify-between gap-2 border-b border-kumo-line px-4">
        <Text size="sm" bold>
          Your conversations
        </Text>
        <Button variant="ghost" shape="square" aria-label="Close history" onClick={onClose} icon={<XIcon size={16} />} />
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-2">
        {!user ? (
          <Empty
            icon={<ClockCounterClockwiseIcon size={28} />}
            title="Sign in to keep history"
            description="Anyone can use the atlas without an account. Signing in (Google or GitHub) saves your conversations so you can come back to them on any device."
          />
        ) : sessions.length === 0 ? (
          <Empty icon={<ClockCounterClockwiseIcon size={28} />} title="No saved conversations yet" description="Conversations you start while signed in appear here." />
        ) : (
          <ul className="space-y-0.5">
            {sessions.map((s) => (
              <li key={s.id} className="group flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => onOpen(s.id)}
                  aria-current={s.id === current ? "true" : undefined}
                  className={`min-w-0 flex-1 rounded-lg px-3 py-2 text-left hover:bg-kumo-elevated ${s.id === current ? "bg-kumo-elevated" : ""}`}
                >
                  <span className="block truncate text-sm">{s.title ?? "Untitled conversation"}</span>
                  <span className="block text-[11px] text-kumo-inactive">{when(s.updated_at)}</span>
                </button>
                <Button
                  variant="ghost"
                  shape="square"
                  size="sm"
                  aria-label="Remove from history"
                  className="opacity-0 group-hover:opacity-100 focus:opacity-100"
                  onClick={() => onHide(s.id)}
                  icon={<XIcon size={13} />}
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}
