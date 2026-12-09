/**
 * Provenance ledger (#84): every tool call this agent makes is appended to
 * /workspace/.provenance/ledger.jsonl — what was called, with which arguments, when,
 * whether it failed, and a short digest of what came back. Artifacts cite ledger entries
 * (`call_id`) so a reader can see where each number came from.
 */
import type { Workspace } from "@cloudflare/computer";
import { hook, ToolTask, type Extension } from "@earendil-works/pi-durable";

export const LEDGER = "/workspace/.provenance/ledger.jsonl";

/** curated = our MCP data; fetched = the web or other teams' servers; derived = code run here. */
export function sourceKind(tool: string): "curated" | "fetched" | "derived" | "workspace" {
  if (tool.startsWith("cfde_atlas__")) return "curated";
  if (tool === "web_fetch" || tool.includes("__")) return "fetched";
  if (tool === "exec") return "derived";
  return "workspace";
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

export function createProvenanceExtension(workspace: Workspace): Extension {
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
          const entry = {
            call_id: call.id,
            at: new Date().toISOString(),
            tool: call.name,
            source: sourceKind(call.name),
            arguments: call.arguments,
            is_error: result.isError === true,
            result_chars: text.length,
            result_sha256: await sha256(text),
            result_head: text.slice(0, 500)
          };
          try {
            const previous = await workspace.fs.readFile(LEDGER, "utf8").catch(() => "");
            if (!previous) await workspace.fs.mkdir("/workspace/.provenance", { recursive: true });
            await workspace.fs.writeFile(LEDGER, `${previous}${JSON.stringify(entry)}\n`);
          } catch (error) {
            console.warn("provenance ledger write failed", error);
          }
          return undefined;
        }
      })
    ]
  };
}
