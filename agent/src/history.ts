/**
 * Saved history for signed-in users (#81): one SQLite-backed Durable Object per user (by
 * OIDC `sub`) listing the conversations they started or opened. Conversations themselves
 * stay in their own PiAgent objects; this is only the index.
 */
import { DurableObject } from "cloudflare:workers";

export type HistoryItem = { id: string; title: string | null; created_at: number; updated_at: number };

export class UserHistory extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, title TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, hidden INTEGER NOT NULL DEFAULT 0)"
    );
  }

  list(): HistoryItem[] {
    return this.ctx.storage.sql
      .exec("SELECT id, title, created_at, updated_at FROM sessions WHERE hidden = 0 ORDER BY updated_at DESC LIMIT 200")
      .toArray() as HistoryItem[];
  }

  /** Record that the user used a conversation; the first non-empty title sticks. */
  touch(id: string, title: string | null): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, hidden = 0,
         title = COALESCE(sessions.title, excluded.title)`,
      id,
      title ? title.slice(0, 120) : null,
      now,
      now
    );
  }

  hide(id: string): void {
    this.ctx.storage.sql.exec("UPDATE sessions SET hidden = 1 WHERE id = ?", id);
  }
}
