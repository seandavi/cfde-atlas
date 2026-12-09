import { DurableObject } from "cloudflare:workers";
import { Workspace, type DurableObjectStorageLike } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { createGitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { routeAgentRequest } from "agents";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { WebSockets } from "agents/websockets";
import { PiSessionSockets } from "./sockets";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { MCP_SERVERS, PREAMBLE } from "./grounding";
import { fileResponse, listFiles, readFileBytes, safePath, type WorkspaceFile } from "./files";
import { createMcpExtensions } from "./mcp";
import { createOfficeTools } from "./office";
import { createProvenanceExtension } from "./provenance";
import { webFetch } from "./web";
import { createWorkspaceTools } from "./workspace";

/** AI Gateway catalog id (unified billing on the account's `default` gateway). */
const DEFAULT_MODEL_ID = "anthropic/claude-opus-5.5";

/** One CFDE Atlas conversation, backed by one Durable Object. */
export class PiAgent extends DurableObject<Env> {
  // Workers AI and AI Gateway over the AI binding, as a pi-ai provider.
  readonly ai = createAI({ binding: this.env.AI });
  // A durable filesystem on the object's SQLite, beside pi's own tables.
  // `exec` runs JavaScript modules in a fresh Dynamic Worker per call, with
  // no network of its own. `git` turns on `workspace.git`, which the `codemode:git`
  // module calls in the host; `allowNetwork` lets it clone, fetch and push.
  readonly workspace = new Workspace({
    storage: this.ctx.storage as unknown as DurableObjectStorageLike,
    git: createGitClient(),
    backends: [
      new CodemodeBackend({
        loader: this.env.LOADER,
        root: "/workspace",
        access: "read-write",
        modules: { "codemode:git": createGitModule({ allowNetwork: true }) }
      })
    ]
  });
  readonly registry = createRegistry();
  readonly harness = new PiHarness({
    harness: async ({ storage, context, onWake }) => {
      // The system prompt, workspace tools and web fetch.
      this.registry.install({
        name: "cfde-atlas",
        sections: [{ key: "preamble", render: () => PREAMBLE, tag: false }],
        tools: [...createWorkspaceTools(this.workspace), webFetch, ...createOfficeTools(this.workspace)]
      });
      this.registry.install(createProvenanceExtension(this.workspace));
      // CFDE MCP servers: our curated data up front, other programs' servers deferred
      // behind tool_search (GlyGen alone has 54 tools).
      for (const ext of await createMcpExtensions(MCP_SERVERS, (server, error) =>
        console.warn(`MCP server ${server} unavailable`, error)
      )) {
        const curated = MCP_SERVERS.find((s) => `mcp:${s.id}` === ext.name)?.curated;
        this.registry.install(
          curated
            ? ext
            : { ...ext, tools: (ext.tools ?? []).map((t) => ({ ...t, deferred: true as const })) }
        );
      }
      this.registry.install(createToolSearchExtension());
      const models = createModels();
      models.setProvider(this.ai.provider);
      return Harness.open(
        storage,
        {
          models,
          registry: this.registry,
          onWake,
          settings: {
            // pi doubles the delay before each retry: 1, 2, 4, 8 and 16 seconds,
            // so a rate-limited model gets about 30 seconds to recover.
            retry: { enabled: true, maxRetries: 5, baseDelayMs: 1000 }
          },
          onReport: (report) => console.warn("pi report", report)
        },
        context
      );
    },
    defaults: { model: this.ai(this.env.MODEL_ID || DEFAULT_MODEL_ID), thinkingLevel: "medium" }
  });

  // App glue, not the harness: how this app puts sessions on a socket.
  readonly sockets = new PiSessionSockets(this.harness, this.registry, (tag) =>
    this.ctx.getWebSockets(tag)
  );
  readonly webSockets = new WebSockets(this.sockets.options());
  readonly lifecycle = Lifecycle.install(this)
    .use(this.webSockets)
    .use(this.harness);

  /** Workspace files, newest first, for the artifact panel. */
  async files(): Promise<WorkspaceFile[]> {
    return listFiles(this.workspace);
  }

  /** One workspace file's bytes, or null when it does not exist. */
  async file(path: string): Promise<Uint8Array | null> {
    try {
      return await readFileBytes(this.workspace, safePath(path));
    } catch {
      return null;
    }
  }

  /** Host startup, after the harness has opened pi. */
  async onStart(): Promise<void> {
    await this.sockets.reattach();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    // Artifact panel: list a session's workspace, and serve its files (sandboxed).
    const list = url.pathname.match(/^\/api\/sessions\/([\w-]{1,100})\/files$/);
    if (list) return Response.json(await env.PiAgent.getByName(list[1]).files());
    const file = url.pathname.match(/^\/files\/([\w-]{1,100})\/(.+)$/);
    if (file) {
      const path = safePath(decodeURIComponent(file[2]));
      const bytes = await env.PiAgent.getByName(file[1]).file(path);
      if (!bytes) return new Response("Not found", { status: 404 });
      return fileResponse(path, bytes, url.searchParams.has("download"));
    }
    if (url.pathname === "/api/session") {
      // A fresh session id for the client to open its WebSocket against.
      return Response.json({ session: crypto.randomUUID() });
    }
    try {
      return (
        (await routeAgentRequest(request, env, { cors: true })) ??
        new Response("Not found", { status: 404 })
      );
    } catch (error) {
      console.error("Pi playground request failed", error);
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 500 }
      );
    }
  }
} satisfies ExportedHandler<Env>;
