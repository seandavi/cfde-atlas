/**
 * Provenance ledger (#84): every tool call this agent makes is appended to
 * /workspace/.provenance/ledger.jsonl — what was called, with which arguments, when,
 * whether it failed, and a short digest of what came back. Artifacts cite ledger entries
 * (`call_id`) so a reader can see where each number came from.
 */
import { hook, ToolTask, type Extension } from "@earendil-works/pi-durable";

export const LEDGER = "/workspace/.provenance/ledger.jsonl";

/** curated = our MCP data; fetched = the web or other teams' servers; derived = code run here. */
export function sourceKind(tool: string): "curated" | "fetched" | "derived" | "workspace" {
  if (tool.startsWith("cfde_atlas__")) return "curated";
  if (tool === "web_fetch" || tool === "web_search" || tool === "browser" || tool.includes("__")) return "fetched";
  if (tool === "exec" || tool === "bash" || tool === "python") return "derived";
  return "workspace";
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

const TABLE = `CREATE TABLE IF NOT EXISTS atlas_provenance (
  call_id TEXT PRIMARY KEY, at TEXT NOT NULL, tool TEXT NOT NULL, source TEXT NOT NULL,
  arguments TEXT NOT NULL, is_error INTEGER NOT NULL, result_chars INTEGER NOT NULL,
  result_sha256 TEXT NOT NULL, result_head TEXT NOT NULL)`;

/**
 * The ledger lives in the Durable Object's SQLite, not the workspace: inserts are atomic under
 * parallel tool calls, and workspace tools cannot edit it. /workspace/.provenance/ledger.jsonl
 * is a read-only view rendered from the table.
 */
export function createProvenanceExtension(sql: SqlStorage): Extension {
  sql.exec(TABLE);
  return {
    name: "provenance",
    hooks: [
      hook(ToolTask, {
        async afterTool(call, result) {
          // Reading and listing files is bookkeeping, not evidence.
          if (["read", "ls", "find", "grep"].includes(call.name)) return undefined;
          const text = (result.output ?? [])
            .map((part) => (part.type === "text" ? part.text : `[${part.type}]`))
            .join("\n");
          sql.exec(
            "INSERT OR REPLACE INTO atlas_provenance VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            call.id,
            new Date().toISOString(),
            call.name,
            sourceKind(call.name),
            JSON.stringify(call.arguments ?? {}),
            result.isError ? 1 : 0,
            text.length,
            await sha256(text),
            text.slice(0, 500)
          );
          return undefined;
        }
      })
    ]
  };
}

export function ledgerJsonl(sql: SqlStorage): string {
  sql.exec(TABLE);
  return sql
    .exec("SELECT * FROM atlas_provenance ORDER BY at")
    .toArray()
    .map((r) => JSON.stringify({ ...r, arguments: JSON.parse(String(r.arguments)), is_error: r.is_error === 1 }))
    .join("\n");
}

export function ledgerInfo(sql: SqlStorage): { size: number; mtime: number } | null {
  sql.exec(TABLE);
  const row = sql.exec("SELECT count(*) AS n, max(at) AS last FROM atlas_provenance").one() as { n: number; last: string | null };
  return row.n ? { size: row.n * 400, mtime: Date.parse(String(row.last)) } : null;
}
