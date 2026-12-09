# 0007 — Agent platform: Pi Durable, with local, Cloudflare and (optionally) GCP components

- **Status:** Accepted
- **Date:** 2026-12-09
- **Deciders:** Sean Davis, Claude
- **Affects:** `app/api/chat/` (the agent loop it replaces), artifact delivery, deployment
- **Related:** #81 (Authentik sign-in), #82 (artifacts), seandavi/cfde-atlas-etl#95 (program users)

## Context

The atlas began as a Gemini/AI SDK tool loop over four fixed tools (`list_tables`, `describe_table`, `run_query`, `render_chart`). Two things changed:

1. **Who it is for, and what they need to do.** The primary users are NIH program officers and Council of Councils working-group members. They want reports like the Users-by-IC analysis that Casey Greene's Claude agent produced on the fly, in December 2026. That agent chose its own sources, wrote code and built tables. The aim is to keep that agentic creativity while grounding it in the curated CFDE data wherever the data covers the question, and keeping provenance wherever it doesn't. Questions such as "how is single-cell technology used across CFDE" cannot be anticipated by a fixed tool menu.
2. **What CFDE needs explained.** Several CFDE programs run MCP servers. A chat interface connected to them, and to our own data, can present the whole ecosystem, not only metrics.

The constraints:
- Many institutions block consumer AI sites and enterprise agent subscriptions, so the service must run on our own domain.
- No dependence on a single model vendor.
- Cloudflare Access is out (too many users across projects); sign-in goes through Authentik.
- The campus firewall blocks Cloudflare Tunnel and Hyperdrive from onclappc02, but not plain outbound or inbound HTTPS.

## Decision

1. **The agent loop is [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable)** (`@earendil-works/pi-durable`), a general-purpose agent harness rather than a fixed tool menu.
   - It keeps conversations, tool calls and forks durable, and the UI reads them through `watch()`.
   - It tracks spend per conversation, and builds each tool call's execution environment through `env`.
   - It ships read, write, edit and bash tools, Code Mode, `tool_search`, and model access through pi-ai, which supports many providers.
   - It is *experimental*: pin versions and keep our code behind thin adapters.
   - The Claude Agent SDK was rejected because it ties us to one model vendor. The embedded Pi coding agent was rejected because it is built for one person at a terminal.
2. **"Lean on our data" is guidance, not restriction.** A CFDE extension (system-prompt section plus skill) describes what the curated resources cover and when to prefer them. The agent may still search the web, fetch, compute and call any connected MCP server.
3. **Provenance is recorded by the harness.** A hook on every tool call writes a ledger into the session workspace: queries, fetched URLs with snapshots, SQL, MCP calls and code. Artifacts cite ledger entries, and claims are labeled curated / fetched / derived / model-judged.
4. **Artifacts are files in a per-session workspace** (HTML, slides, PDF, CSV/XLSX, Markdown). They are shown as cards in the transcript and open in a side panel with version history (#82).
5. **Components are mixed across local, Cloudflare and, when a trigger fires, GCP**, using the comparison below. Everything talks HTTPS/MCP, so each piece can be swapped.

## Component comparison

Checked against vendor docs on 2026-12-09; † marks claims from memory that were not re-checked.

| Component | Cloudflare | GCP Agent Platform | Local (onclappc02) | Edge |
|---|---|---|---|---|
| **Agent loop host** (Pi Durable) | One Durable Object per conversation through the Agents SDK `PiHarness`. Supported in Cloudflare's docs, with Durable Object SQLite storage and hibernation | Agent Runtime accepts any framework in a container (listen on HTTP port 8080). But container disk is ephemeral, so Pi Durable needs separate storage, e.g. Cloud SQL with the single-maintainer community Postgres backend | Node + one SQLite file per conversation | **Cloudflare**: the only host where Pi Durable's storage comes free |
| **Sessions / memory services** | Not needed: Pi Durable keeps its own state | Sessions and Memory Bank, shaped for Google's agent framework (ADK); Pi Durable would not use them | — | Not a differentiator |
| **Sandboxes** | Sandboxes on Containers (SDK 1.0). Billed per 10 ms, with some usage included in Workers Paid; pairs with Durable Objects | Code-execution sandbox: under 1 s start, state kept up to 14 days, 100 MB file I/O per request, about $0.085/vCPU-hr; HIPAA, CMEK, VPC Service Controls; custom-container sandboxes | Docker/gVisor, but untrusted code would run next to Postgres, Authentik and secrets | **GCP more mature and compliance-ready; Cloudflare better integrated.** Either fits behind Pi Durable's `env` |
| **Artifact storage** | Artifacts: git-compatible, one repo per session, commit history (beta, Workers Paid). R2 for blobs, no egress fees | Cloud Storage: mature, but no git-native equivalent; egress is charged | Filesystem/git | **Cloudflare** |
| **Serving artifacts** (sandboxed origin on our domain) | Workers on a wildcard subdomain | Cloud Run + load balancer/CDN | Traefik | **Cloudflare** |
| **HTML → PDF** | Browser Rendering † | Chromium in Cloud Run | Chromium | Cloudflare easiest; all work |
| **Model access** | AI Gateway (routing, logging, caching, rate limits †) in front of any provider | Vertex: Gemini and Claude on GCP billing, with quotas | LiteLLM | **GCP for billing and purchasing.** AI Gateway can front Vertex † |
| **MCP registry / governance** | Can host MCP servers on Workers † | Agent Registry (catalog of MCP servers and agents) + Agent Gateway (enterprise policy) | agentgateway at `cfde-mcp.cancerdatasci.org`, already running, with telemetry into ClickHouse | **Local**: already built, and its telemetry is itself a CFDE metric |
| **Our data** (Postgres, ETL, graph) | No direct path (Tunnel and Hyperdrive are blocked); reached as MCP over public HTTPS | Same: MCP over HTTPS | Native | **Local**, exposed through a Python MCP server (seandavi/cfde-atlas-etl#96) |
| **Serving copy for agent SQL** (deferred) | A PlanetScale database (managed, public) reached through Hyperdrive, filled by an ETL publish step (`analytics.*` as tables, `graph.*`, mentions) | Cloud SQL | — | Deferred; see revisit triggers |
| **Auth** | — (Access ruled out) | Identity Platform / IAP † | Authentik (`id.cancerdatasci.org`) | **Local** |
| **Web frontend** | Workers via OpenNext (`deploy/cloudflare/` placeholder) | Cloud Run | Next.js behind Traefik (today) | Any; stays local for now |
| **Observability** | Workers logs, AI Gateway logs | Cloud Logging / Trace (OpenTelemetry) | Vector → ClickHouse (platform standard) | Pi Durable emits OpenTelemetry; **send it to ClickHouse** from any host |
| **Cost model** | $5/month Workers Paid plus usage; very cheap at our scale | Pay as you go; can bill to grant projects (cdsci-infra, bioc-u24) and credits | Owned hardware; operator time | Cloudflare cheapest; GCP easiest for grants |
| **Compliance** | Adequate for public data | Strongest: HIPAA, VPC Service Controls, CMEK | Campus policies | Matters only if controlled-access data enters |

Other options considered:
- **Vercel** (Workflows, Sandbox, AI Gateway). Its durability layer is the AI SDK's `WorkflowAgent`, so adopting it means dropping Pi.
- **AWS Bedrock AgentCore**. No advantage over GCP given where our infrastructure is.
- **Sandbox-only vendors** (E2B, Modal, Daytona). They can plug into `env` from any host.
- **Self-hosting the loop on onclappc02 with Hatchet**, which has a Pi Durable cookbook. A credible fallback, but sandboxes would still have to live elsewhere.
- **Model vendors' hosted agents**. Rejected: they tie us to one vendor.

## Working architecture

- **Local:**
  - Postgres, ETL and the `graph` schema;
  - MCP servers for our data: a Python/FastMCP container with no auth for now (seandavi/cfde-atlas-etl#96);
  - agentgateway, fronting our servers and other CFDE teams';
  - Authentik, ClickHouse telemetry, and the Next.js frontend for now.
- **Cloudflare:**
  - Pi Durable in Durable Objects;
  - Artifacts, with R2 behind the same `ReportStore`/workspace interface;
  - artifact serving and PDF rendering;
  - light sandboxes.
- **GCP, only on a trigger** (see below): Vertex for model access, and its sandbox for heavy Python/R.

### Swap points

| Seam | Chooses |
|---|---|
| Pi Durable `env` | Sandbox (Cloudflare, GCP, E2B/Modal, local) |
| Workspace / `ReportStore` interface | Artifact storage (Artifacts, R2, GCS) |
| pi-ai provider configuration | Model route (direct, AI Gateway, Vertex, LiteLLM) |
| MCP over HTTPS | Where the data and tools live |

## Consequences

- We stack several young components: Pi Durable (experimental), Artifacts (beta) and Sandboxes 1.0. Mitigation: pinned versions and the seams above.
- The current `app/api/chat` tool loop is retired. Its four tools become one MCP server among several.
- Two platforms to operate at first (local + Cloudflare), not three.

## Revisit triggers

Add GCP, or change hosts, when any of these holds:
1. Model billing is easier through a grant's GCP project, or an institution requires Vertex.
2. A sandbox workload (Quarto/R notebooks, large Python jobs) exceeds what Cloudflare Sandboxes handle well.
3. Controlled-access data or a compliance requirement (HIPAA, VPC Service Controls) enters scope.
4. Agent round trips to onclappc02 become a latency or availability problem. Then publish a serving copy to PlanetScale and reach it through Hyperdrive; the MCP server can then run as a Worker without changing its tools. First check that PlanetScale runs Postgres, not MySQL/Vitess, and that onclappc02 can make outbound connections to its database port.
5. Pi Durable's API churn costs more than its durability saves; the fallback is the Hatchet self-hosted path or AI SDK `WorkflowAgent` on Vercel.
