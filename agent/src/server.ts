import { DurableObject } from "cloudflare:workers";
import { Workspace, WorkspaceProxy, type DurableObjectStorageLike } from "@cloudflare/computer";
import { CodemodeBackend } from "@cloudflare/computer/backends/codemode";
import { ContainerBackend, WorkspaceContainerAPI } from "@cloudflare/computer/backends/container";
import { createGitClient } from "@cloudflare/computer/git";
import { createGitModule } from "@cloudflare/computer/modules/git";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { routeAgentRequest } from "agents";
import { Browser, browserRun } from "agents/browser";
import { browserTool } from "agents/browser/pi";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { WebSockets } from "agents/websockets";
import { PiSessionSockets } from "./sockets";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { filesHostSection, MCP_SERVERS, PREAMBLE } from "./grounding";
import { currentUser, handleAuth } from "./auth";
import { fileResponse, listFiles, readFileBytes, safePath, servablePath, type WorkspaceFile } from "./files";
import { createMcpExtensions } from "./mcp";
import { createOfficeTools } from "./office";
import { createProvenanceExtension, LEDGER, ledgerInfo, ledgerJsonl } from "./provenance";
import { webFetchTool } from "agents/webfetch/pi";
import { webSearchTool } from "agents/websearch/pi";
import { createPdfTool } from "./pdf";
import {
  ContainerSandbox,
  createSandboxTools,
  SANDBOX_BACKEND,
  SANDBOX_IMAGE,
  SANDBOX_INSTANCE,
  sandboxCostUsd
} from "./sandbox";
import { checkUpload, UPLOAD_MAX_BYTES, UploadError } from "./uploads";
import { createVersionsExtension, fileAt, pushToArtifacts, versionsOf, type Version } from "./versions";
import { createWorkspaceTools } from "./workspace";

/** AI Gateway catalog id (unified billing on the account's `default` gateway). */
const DEFAULT_MODEL_ID = "anthropic/claude-opus-5.5";

/** One CFDE Atlas conversation, backed by one Durable Object. */
export class PiAgent extends DurableObject<Env> {
  // Workers AI and AI Gateway over the AI binding, as a pi-ai provider.
  readonly ai = createAI({ binding: this.env.AI, gateway: this.env.AI_GATEWAY || "cfde-atlas" });
  #containerApi: WorkspaceContainerAPI | undefined;
  // The sandbox (#92): a Cloudflare Container this object starts on the first bash, python or
  // preview_document call, running computerd with /workspace mounted (image: agent/container/).
  // `egress: none` starts it with enableInternet off; the only host it can reach is the
  // computerd sync channel back to this object.
  readonly sandboxBackend = new ContainerBackend({
    id: SANDBOX_BACKEND,
    container: () => ({ getWorkspaceContainer: () => (this.#containerApi ??= new WorkspaceContainerAPI(this.ctx)) }),
    workspace: { binding: "PiAgent", id: this.ctx.id.toString() },
    egress: { mode: "none" },
    name: SANDBOX_IMAGE,
    instance: SANDBOX_INSTANCE,
    // A cold start pulls the image and mounts the workspace.
    connectTimeoutMs: 90_000
  });
  // A durable filesystem on the object's SQLite, beside pi's own tables.
  // `exec` runs JavaScript modules in a fresh Dynamic Worker per call, with
  // no network of its own. `git` turns on `workspace.git`, which the `codemode:git`
  // module calls in the host; `allowNetwork` lets it clone, fetch and push.
  // The codemode backend comes first, so it stays the default for `exec`.
  readonly workspace = new Workspace({
    storage: this.ctx.storage as unknown as DurableObjectStorageLike,
    git: createGitClient(),
    backends: [
      new CodemodeBackend({
        loader: this.env.LOADER,
        root: "/workspace",
        access: "read-write",
        modules: { "codemode:git": createGitModule({ allowNetwork: false }) }
      }),
      this.sandboxBackend
    ]
  });
  readonly sandbox = new ContainerSandbox(this.workspace, this.ctx.storage, () => this.ctx.container);
  // A persistent Chrome on Browser Run for the `browser` tool (#91). Installed on the
  // Lifecycle, which keeps its record across hibernation; each pi conversation gets its own tab.
  readonly browser = new Browser({ provider: browserRun(this.env.BROWSER) });
  readonly registry = createRegistry();
  readonly harness = new PiHarness({
    harness: async ({ storage, context, onWake }) => {
      // The system prompt, workspace tools and web fetch.
      const session = this.ctx.id.name;
      this.registry.install({
        name: "cfde-atlas",
        sections: [
          { key: "preamble", render: () => PREAMBLE, tag: false },
          ...(session
            ? [{ key: "files_host", render: () => filesHostSection(`https://${this.env.FILES_HOST}`, session) }]
            : [])
        ],
        tools: [
          ...createWorkspaceTools(this.workspace),
          ...createOfficeTools(this.workspace),
          createPdfTool(this.workspace, this.env.BROWSER),
          // bash, python and preview_document in the container sandbox.
          ...createSandboxTools(this.sandbox, this.workspace),
          // Cloudflare's web tools: search through the AI Gateway (billed to it), and fetch
          // with a public-hosts-only URL policy, re-checked redirects, a size cap, and
          // Markdown conversion. Fetched content arrives wrapped as untrusted.
          webSearchTool({ binding: this.env.AI, gateway: this.env.AI_GATEWAY || "cfde-atlas" }),
          webFetchTool({ binding: this.env.AI, userAgent: "cfde-atlas-agent/0.1 (+https://cfde-atlas-agent.cancerdatasci.org)" }),
          // CDP in a Dynamic Worker; screenshots come back to the model as images.
          browserTool({ browser: this.browser, loader: this.env.LOADER })
        ]
      });
      this.registry.install(createProvenanceExtension(this.ctx.storage.sql));
      this.registry.install(createVersionsExtension(this.workspace, () => this.#pushVersions()));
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
  readonly sockets = new PiSessionSockets(
    this.harness,
    this.registry,
    (tag) => this.ctx.getWebSockets(tag),
    () => this.#budgetRefusal()
  );

  /** Spend of this conversation so far, in USD: model usage plus the sandbox's running time. */
  async spend(): Promise<number> {
    const usage = await (await this.harness.pi()).usage(BACKGROUND_CONTEXT);
    const models = Object.values(usage.models).reduce(
      (sum, u) => sum + ((u as { cost?: { total?: number } }).cost?.total ?? 0),
      0
    );
    return models + sandboxCostUsd(await this.sandbox.seconds());
  }

  async #budgetRefusal(): Promise<string | null> {
    const cap = Number(this.env.SESSION_BUDGET_USD || "5");
    const spent = await this.spend();
    return spent >= cap
      ? `This conversation has reached its budget ($${cap.toFixed(2)} of model and sandbox usage). Start a new conversation to continue.`
      : null;
  }
  readonly webSockets = new WebSockets(this.sockets.options());
  readonly lifecycle = Lifecycle.install(this)
    .use(this.webSockets)
    .use(this.browser)
    .use(this.harness);

  /**
   * Write one uploaded file to /workspace/uploads/ (#91). Checked again here, behind the
   * Worker's check, and refused once the conversation is over budget. The file is versioned
   * with the rest of the workspace at the next answer's commit.
   */
  async upload(name: string, bytes: Uint8Array): Promise<{ path: string; size: number } | { error: string; status: number }> {
    const refusal = await this.#budgetRefusal();
    if (refusal) return { error: refusal, status: 402 };
    let path: string;
    try {
      path = checkUpload(name, bytes);
    } catch (error) {
      if (error instanceof UploadError) return { error: error.message, status: error.status };
      throw error;
    }
    await this.workspace.fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    await this.workspace.fs.writeFile(path, bytes);
    return { path, size: bytes.byteLength };
  }

  /** Workspace files, newest first, for the artifact panel. */
  async files(): Promise<WorkspaceFile[]> {
    const files = await listFiles(this.workspace);
    const ledger = ledgerInfo(this.ctx.storage.sql);
    return ledger ? [...files, { path: LEDGER, ...ledger }] : files;
  }

  /** One workspace file's bytes, or null when it does not exist or is not servable. */
  async file(path: string): Promise<Uint8Array | null> {
    if (path === LEDGER) return new TextEncoder().encode(ledgerJsonl(this.ctx.storage.sql));
    try {
      return await readFileBytes(this.workspace, await servablePath(this.workspace, safePath(path)));
    } catch {
      return null;
    }
  }

  /** Versions of one workspace file (path relative to /workspace), newest first. */
  async versions(path: string): Promise<Version[]> {
    return versionsOf(this.workspace, path.replace(/^\/?workspace\//, ""));
  }

  /** A workspace file as of commit `oid`. */
  async fileVersion(oid: string, path: string): Promise<Uint8Array | null> {
    return fileAt(this.workspace, oid, path.replace(/^\/?workspace\//, ""));
  }

  /**
   * Keep this conversation's history in Cloudflare Artifacts from now on. Called when a
   * signed-in user saves the conversation; anonymous conversations stay local only.
   */
  async enableArtifacts(): Promise<void> {
    await this.ctx.storage.put("artifacts_enabled", true);
    await this.#pushVersions();
  }

  /** Where this conversation's history lives in Artifacts, if anywhere. */
  async artifactsInfo(): Promise<{ enabled: boolean; remote: string | null; error: string | null }> {
    return {
      enabled: Boolean(await this.ctx.storage.get("artifacts_enabled")),
      remote: ((await this.ctx.storage.get("artifacts_remote")) as string | undefined) ?? null,
      error: ((await this.ctx.storage.get("artifacts_error")) as string | undefined) ?? null
    };
  }

  async #pushVersions(): Promise<void> {
    if (!this.env.ARTIFACTS || !(await this.ctx.storage.get("artifacts_enabled"))) return;
    try {
      const name = `atlas-${(this.ctx.id.name ?? this.ctx.id.toString()).replace(/[^\w.-]/g, "-")}`.slice(0, 100);
      const pushed = await pushToArtifacts(this.workspace, this.env.ARTIFACTS, name);
      if (pushed) await this.ctx.storage.put("artifacts_remote", pushed.remote);
      await this.ctx.storage.delete("artifacts_error");
    } catch (error) {
      console.warn("artifacts push failed", error);
      await this.ctx.storage.put("artifacts_error", String(error).slice(0, 500));
    }
  }

  /**
   * computerd's sync channel (`http://computer.internal/api`, routed here by WorkspaceProxy) goes
   * to the sandbox backend, which checks its bearer secret; everything else to the Lifecycle.
   * Defining `fetch` here keeps the Lifecycle from installing its own.
   */
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).hostname === "computer.internal") return this.sandboxBackend.handleFetch(request);
    return this.lifecycle.fetch(request);
  }

  /** Host startup, after the harness has opened pi. */
  async onStart(): Promise<void> {
    await this.sockets.reattach();
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // Artifacts are served only from the separate files host, never from the app's origin.
    if (url.hostname === env.FILES_HOST) {
      const file = url.pathname.match(/^\/files\/([\w-]{1,100})\/(.+)$/);
      if (!file) return new Response("Not found", { status: 404 });
      let path: string;
      try {
        path = safePath(decodeURIComponent(file[2]));
      } catch {
        return new Response("Bad path", { status: 400 });
      }
      // `rev` = a workspace commit (version list in the panel); `v` is only a cache-buster.
      const rev = url.searchParams.get("rev");
      const agent = env.PiAgent.getByName(file[1]);
      const bytes = rev && /^[0-9a-f]{7,40}$/.test(rev) ? await agent.fileVersion(rev, path) : await agent.file(path);
      if (!bytes) return new Response("Not found", { status: 404 });
      return fileResponse(path, bytes, url.searchParams.has("download"));
    }
    // WebSockets only from our own pages (cookies ride along on upgrades).
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const origin = request.headers.get("origin");
      if (origin && new URL(origin).host !== url.host) return new Response("Forbidden origin", { status: 403 });
    }
    const auth = await handleAuth(request, env);
    if (auth) return auth;
    // Signed-in user and their history (#81). Anonymous callers get { user: null }.
    if (url.pathname === "/api/me") {
      const user = await currentUser(request, env);
      if (!user) return Response.json({ user: null, sessions: [], signInAvailable: Boolean(env.OIDC_CLIENT_SECRET) });
      const history = env.UserHistory.getByName(user.sub);
      if (request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as { id?: string; title?: string; hide?: boolean };
        if (!body.id || !/^[\w-]{1,100}$/.test(body.id)) return Response.json({ error: "bad id" }, { status: 400 });
        if (body.hide) await history.hide(body.id);
        else {
          await history.touch(body.id, body.title ?? null);
          // A signed-in user's conversation keeps its history in Artifacts.
          ctx.waitUntil(env.PiAgent.getByName(body.id).enableArtifacts().catch(() => {}));
        }
      }
      return Response.json({ user, sessions: await history.list(), signInAvailable: true });
    }
    // Artifact panel: list a session's workspace, and serve its files (sandboxed).
    const list = url.pathname.match(/^\/api\/sessions\/([\w-]{1,100})\/files$/);
    if (list) return Response.json(await env.PiAgent.getByName(list[1]).files());
    // Operator route: keep a conversation in Artifacts without a signed-in user
    // (authorized with the session-signing secret; used for checks and for saving demos).
    const keep = url.pathname.match(/^\/api\/sessions\/([\w-]{1,100})\/artifacts$/);
    if (keep && request.method === "POST") {
      if (!env.SESSION_SECRET || request.headers.get("authorization") !== `Bearer ${env.SESSION_SECRET}`)
        return new Response("Forbidden", { status: 403 });
      await env.PiAgent.getByName(keep[1]).enableArtifacts();
      return Response.json(await env.PiAgent.getByName(keep[1]).artifactsInfo());
    }
    const vers = url.pathname.match(/^\/api\/sessions\/([\w-]{1,100})\/versions$/);
    if (vers) {
      const path = url.searchParams.get("path") ?? "";
      if (!path || path.split("/").some((seg) => seg === ".." || seg.startsWith(".")))
        return Response.json({ error: "bad path" }, { status: 400 });
      return Response.json(await env.PiAgent.getByName(vers[1]).versions(path));
    }
    // Uploads (#91): the raw file as the body, its name in `?name=`.
    const upload = url.pathname.match(/^\/api\/sessions\/([\w-]{1,100})\/uploads$/);
    if (upload) {
      if (request.method !== "PUT") return new Response("Method not allowed", { status: 405 });
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return new Response("Forbidden origin", { status: 403 });
      if (Number(request.headers.get("content-length") ?? 0) > UPLOAD_MAX_BYTES)
        return Response.json({ error: `Files are limited to ${UPLOAD_MAX_BYTES / 1024 / 1024} MB` }, { status: 413 });
      const name = url.searchParams.get("name") ?? "";
      const bytes = new Uint8Array(await request.arrayBuffer());
      try {
        checkUpload(name, bytes);
      } catch (error) {
        if (error instanceof UploadError) return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
      const written = await env.PiAgent.getByName(upload[1]).upload(name, bytes);
      return "error" in written
        ? Response.json({ error: written.error }, { status: written.status })
        : Response.json(written);
    }
    if (url.pathname === "/api/config") return Response.json({ filesOrigin: `https://${env.FILES_HOST}` });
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

export { UserHistory } from "./history";
// The container's loopback to its Durable Object (`ctx.exports.WorkspaceProxy`).
export { WorkspaceProxy };
