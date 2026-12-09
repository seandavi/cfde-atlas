/**
 * web_fetch: read a public web page or file as text (#84). Search is not wired yet.
 */
import type { ToolRegistration } from "@earendil-works/pi-durable";

const MAX_BYTES = 3_000_000;
const MAX_CHARS = 60_000;

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

export const webFetch: ToolRegistration = {
  name: "web_fetch",
  description:
    "Fetch a public URL (HTML page, JSON, CSV or plain text) and return its text. HTML is reduced to readable text. " +
    "Use it to read program websites, documentation, papers and APIs. Long pages are cut at 60,000 characters; " +
    "pass `offset` to read further. The fetch is recorded in the provenance ledger.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string", description: "http(s) URL" },
      offset: { type: "integer", minimum: 0, description: "Character offset to start from (default 0)" }
    },
    required: ["url"]
  } as never,
  replay: "safe",
  async execute(args) {
    const { url, offset = 0 } = args as { url: string; offset?: number };
    if (!/^https?:\/\//i.test(url)) return { output: [{ type: "text", text: "Only http(s) URLs." }], isError: true };
    const res = await fetch(url, {
      headers: { "user-agent": "cfde-atlas-agent/0.1 (+https://cfde-atlas.cancerdatasci.org)" },
      redirect: "follow",
      signal: AbortSignal.timeout(20_000)
    });
    const type = res.headers.get("content-type") ?? "";
    const buf = await res.arrayBuffer();
    if (buf.byteLength > MAX_BYTES)
      return { output: [{ type: "text", text: `Response too large (${buf.byteLength} bytes).` }], isError: true };
    let text = new TextDecoder().decode(buf);
    if (type.includes("html")) text = htmlToText(text);
    const slice = text.slice(offset, offset + MAX_CHARS);
    const more = offset + MAX_CHARS < text.length ? `\n\n[... ${text.length - offset - MAX_CHARS} more characters; call again with offset=${offset + MAX_CHARS}]` : "";
    return {
      output: [{ type: "text", text: `HTTP ${res.status} ${res.url} (${type || "unknown type"})\n\n${slice}${more}` }],
      isError: !res.ok
    };
  }
};
