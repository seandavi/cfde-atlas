/**
 * MCP bridge: remote MCP servers' tools as pi-durable tools (#84).
 *
 * A deliberately small streamable-HTTP client (JSON-RPC over POST, JSON or SSE replies,
 * `mcp-session-id` when the server issues one) so it runs in a Worker with no Node shims.
 * Each server becomes one pi extension; its tools are named `<server>__<tool>`.
 */
import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";

export type McpServerConfig = {
  /** Short id, used as the tool-name prefix: `cfde_atlas__run_query`. */
  readonly id: string;
  readonly url: string;
  /** One line for the model: what this server is for. */
  readonly description: string;
  /** Hint the model should prefer this server when it covers the question. */
  readonly curated?: boolean;
};

type McpTool = {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; title?: string };
};

type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [key: string]: unknown };

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "cfde-atlas-agent", version: "0.1.0" };

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const MAX_RESPONSE_BYTES = 4_000_000;

export class McpClient {
  #session: string | undefined;
  #id = 0;
  #ready: Promise<void> | undefined;

  constructor(
    readonly url: string,
    readonly timeoutMs = 60_000
  ) {}

  async #rpc(method: string, params?: unknown, notify = false, signal?: AbortSignal): Promise<unknown> {
    const id = notify ? undefined : ++this.#id;
    const body = notify ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params };
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION
    };
    const sentSession = this.#session;
    if (sentSession) headers["mcp-session-id"] = sentSession;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const res = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    const session = res.headers.get("mcp-session-id");
    if (session) this.#session = session;
    if (notify) {
      await res.body?.cancel();
      return undefined;
    }
    if (!res.ok) {
      const text = (await res.text()).slice(0, 300);
      // The server forgot our session: drop it (if no other call replaced it already).
      if (res.status === 404 && sentSession && this.#session === sentSession) {
        this.#session = undefined;
        this.#ready = undefined;
      }
      throw new HttpError(res.status, `${method}: HTTP ${res.status} ${text}`);
    }
    const message = (res.headers.get("content-type") ?? "").includes("text/event-stream")
      ? await readSseResponse(res, id as number)
      : await readJson(res);
    if (message?.id !== undefined && message.id !== id) throw new Error(`${method}: response id mismatch`);
    if (message?.error) throw new Error(`${method}: ${message.error.message ?? JSON.stringify(message.error)}`);
    return message?.result;
  }

  ready(): Promise<void> {
    this.#ready ??= (async () => {
      const init = (await this.#rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO
      })) as { protocolVersion?: string } | undefined;
      if (!init?.protocolVersion) throw new Error("initialize: no protocolVersion in the reply");
      await this.#rpc("notifications/initialized", undefined, true);
    })().catch((error) => {
      this.#ready = undefined;
      throw error;
    });
    return this.#ready;
  }

  async listTools(): Promise<McpTool[]> {
    await this.ready();
    const tools: McpTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = (await this.#rpc("tools/list", cursor ? { cursor } : {})) as { tools: McpTool[]; nextCursor?: string };
      tools.push(...result.tools);
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return tools;
  }

  /**
   * Call a tool. After a session-expired 404, re-initialize and retry once, but only for
   * read-only tools: a mutation may already have run.
   */
  async callTool(
    name: string,
    args: unknown,
    readOnly: boolean,
    signal?: AbortSignal
  ): Promise<{ content: McpContent[]; isError?: boolean; structuredContent?: unknown }> {
    await this.ready();
    try {
      return (await this.#rpc("tools/call", { name, arguments: args ?? {} }, false, signal)) as never;
    } catch (error) {
      if (readOnly && error instanceof HttpError && error.status === 404) {
        await this.ready();
        return (await this.#rpc("tools/call", { name, arguments: args ?? {} }, false, signal)) as never;
      }
      throw error;
    }
  }
}

type RpcMessage = { id?: number; result?: unknown; error?: { message?: string } };

async function readJson(res: Response): Promise<RpcMessage> {
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > MAX_RESPONSE_BYTES) throw new Error(`response too large (${len} bytes)`);
  return JSON.parse(await res.text()) as RpcMessage;
}

/** Read SSE frames until the response for `id` arrives, then stop (the stream may stay open). */
async function readSseResponse(res: Response, id: number): Promise<RpcMessage> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) {
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new Error("response too large");
        buffer += decoder.decode(value, { stream: true });
      }
      let cut: number;
      while ((cut = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, "");
        const data = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (!data) continue;
        try {
          const message = JSON.parse(data) as RpcMessage;
          if (message.id === id) return message;
        } catch {
          // keep-alives and non-JSON frames
        }
      }
      if (done) throw new Error("event stream ended without a JSON-RPC response");
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

const toolName = (server: string, tool: string) =>
  `${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);

function toOutput(content: McpContent[]) {
  return content.map((part) => {
    if (part.type === "text") return { type: "text" as const, text: (part as { text: string }).text };
    if (part.type === "image")
      return {
        type: "image" as const,
        data: (part as { data: string }).data,
        mimeType: (part as { mimeType: string }).mimeType
      };
    return { type: "text" as const, text: JSON.stringify(part) };
  });
}

/** One extension per server. Servers that fail to answer are skipped and reported. */
export async function createMcpExtensions(
  servers: readonly McpServerConfig[],
  report: (server: string, error: unknown) => void = () => {}
): Promise<Extension[]> {
  const settled = await Promise.allSettled(
    servers.map(async (server) => {
      const client = new McpClient(server.url);
      const tools = await Promise.race([
        client.listTools(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("tools/list timed out")), 8000))
      ]);
      const registrations = tools.map(
        (tool): ToolRegistration => ({
          name: toolName(server.id, tool.name),
          description: `[${server.id}${server.curated ? ", curated CFDE data" : ""}] ${tool.description ?? tool.name}`,
          parameters: (tool.inputSchema ?? { type: "object", properties: {} }) as never,
          replay: tool.annotations?.readOnlyHint ? "safe" : "unsafe",
          async execute(args, _api, context) {
            const result = await client.callTool(tool.name, args, tool.annotations?.readOnlyHint === true, context.abortSignal);
            return { output: toOutput(result.content ?? []), isError: result.isError === true };
          }
        })
      );
      return {
        name: `mcp:${server.id}`,
        namespace: { name: server.id, description: server.description },
        tools: registrations
      } satisfies Extension;
    })
  );
  const out: Extension[] = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") out.push(result.value);
    else report(servers[i].id, result.reason);
  });
  return out;
}
