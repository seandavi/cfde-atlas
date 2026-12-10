# CFDE Atlas agent

The next-generation atlas: a general-purpose agent on [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) in Cloudflare Durable Objects, grounded in curated CFDE data and recording where everything came from. Design and alternatives are in [`../docs/decisions/0007-agent-platform.md`](../docs/decisions/0007-agent-platform.md); issue #84.

It started from Cloudflare's Pi harness example (`cloudflare/agents` `examples/next/harnesses/pi`). [`NOTES.md`](NOTES.md) is that example's design notes, kept for reference.

- **Live:** https://cfde-atlas-agent.cancerdatasci.org. No auth yet (#81).
- **One conversation = one Durable Object.** The object holds pi's transcript and tasks, plus a durable `/workspace` filesystem (`@cloudflare/computer`) on its SQLite store. `exec` runs JavaScript in a sandboxed Dynamic Worker.
- **Model:** `MODEL_ID` (wrangler var, default `anthropic/claude-opus-5.5`) through the AI Gateway `default` with unified billing, over the `AI` binding.

## What the agent has

| Piece | Where |
|---|---|
| System prompt: CFDE grounding, provenance rules, deliverables as files | `src/grounding.ts` |
| MCP bridge: CFDE servers through the gateway `cfde-mcp.cancerdatasci.org`. `cfde_atlas__*` (curated data, seandavi/cfde-atlas-etl#96) is offered up front; GlyGen, PerturbSeqr and PWB are deferred behind `tool_search` | `src/mcp.ts`, `MCP_SERVERS` in `src/grounding.ts` |
| `web_search` (Cloudflare Web Search via the cfde-atlas AI Gateway) and `web_fetch` (public hosts only, redirects re-checked, Markdown conversion), from `agents/websearch/pi` and `agents/webfetch/pi` | `src/server.ts` |
| `render_pdf` (Browser Rendering, offline) | `src/pdf.ts` |
| `browser` (Agents SDK `browserTool` on Browser Run): CDP from a Dynamic Worker, one tab per conversation, screenshots back to the model as images. The prompt has the agent screenshot its HTML reports at their files-host URL and fix what it sees | `src/server.ts`, `src/grounding.ts` |
| Uploads: composer button and drag-and-drop, `PUT /api/sessions/:id/uploads?name=…` into `/workspace/uploads/` (25 MB, allowlisted types, checked server-side); images also go to the model inline | `src/uploads.ts`, `src/attachments.ts` |
| Provenance ledger: every tool call appended to `/workspace/.provenance/ledger.jsonl` with source kind and result digest | `src/provenance.ts` |
| Workspace tools: read, write, edit, ls, find, grep, delete, exec (JS + git) | `src/workspace.ts` |
| Versions: a git commit of `/workspace` after every answered run (message = the prompt), a per-file version picker in the panel (`/api/sessions/:id/versions`, `?rev=` on files), and for conversations a signed-in user saves, a push to a Cloudflare Artifacts repo `atlas-<session>` in namespace `cfde-atlas` | `src/versions.ts` |

## Develop and deploy

```sh
pnpm install
pnpm start          # vite dev; uses the remote AI binding (Workers AI / AI Gateway usage applies)
pnpm test && pnpm typecheck

# deploy (wrangler; the `cf` CLI migration doesn't carry the bindings over yet)
export CLOUDFLARE_API_TOKEN=$(gcloud secrets versions access latest --secret cdsci-cloudflare-workers-token --project cdsci-infra)
pnpm run deploy

# smoke test against the live Worker
node scripts/ask.mjs https://cfde-atlas-agent.cancerdatasci.org my-session "How many CFDE grants are in the curated data?"
# with an upload
node scripts/ask.mjs https://cfde-atlas-agent.cancerdatasci.org my-session "Summarize this table" --upload data.csv
```
