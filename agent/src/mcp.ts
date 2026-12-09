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

export class McpClient {
  #session: string | undefined;
  #id = 0;
  #ready: Promise<void> | undefined;

  constructor(
    readonly url: string,
    readonly timeoutMs = 60_000
  ) {}

  async #rpc(method: string, params?: unknown, notify = false): Promise<unknown> {
    const body = notify
      ? { jsonrpc: "2.0", method, params }
      : { jsonrpc: "2.0", id: ++this.#id, method, params };
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION
    };
    if (this.#session) headers["mcp-session-id"] = this.#session;
    const res = await fetch(this.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
    const session = res.headers.get("mcp-session-id");
    if (session) this.#session = session;
    if (notify) return undefined;
    if (!res.ok) throw new Error(`${method}: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
    const text = await res.text();
    const message = (res.headers.get("content-type") ?? "").includes("text/event-stream")
      ? lastSseMessage(text, (body as { id: number }).id)
      : JSON.parse(text);
    if (message?.error) throw new Error(`${method}: ${message.error.message ?? JSON.stringify(message.error)}`);
    return message?.result;
  }

  ready(): Promise<void> {
    this.#ready ??= (async () => {
      await this.#rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO
      });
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
    do {
      const page = (await this.#rpc("tools/list", cursor ? { cursor } : {})) as {
        tools: McpTool[];
        nextCursor?: string;
      };
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(
    name: string,
    args: unknown
  ): Promise<{ content: McpContent[]; isError?: boolean; structuredContent?: unknown }> {
    await this.ready();
    try {
      return (await this.#rpc("tools/call", { name, arguments: args ?? {} })) as never;
    } catch (error) {
      // A server that dropped our session answers 404/400; start a new one and retry once.
      if (this.#session && /HTTP 40[04]/.test(String(error))) {
        this.#session = undefined;
        this.#ready = undefined;
        await this.ready();
        return (await this.#rpc("tools/call", { name, arguments: args ?? {} })) as never;
      }
      throw error;
    }
  }
}

function lastSseMessage(text: string, id: number): { result?: unknown; error?: { message?: string } } {
  let found: { result?: unknown; error?: { message?: string } } | undefined;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    try {
      const message = JSON.parse(data);
      if (message.id === id) found = message;
    } catch {
      // keep-alives and partial frames
    }
  }
  if (!found) throw new Error("no JSON-RPC response in the event stream");
  return found;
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
          async execute(args) {
            const result = await client.callTool(tool.name, args);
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
