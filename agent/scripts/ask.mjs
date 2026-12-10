// Usage: node scripts/ask.mjs https://cfde-atlas-agent.cancerdatasci.org <session-name> "<prompt>" [--upload <file>]...
// Minimal client for the cfde-atlas-agent WebSocket protocol: upload files (as the composer does), submit, then page
// entries until answered.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

const [,, base, session, prompt, ...rest] = process.argv;
const files = rest.flatMap((arg, i) => (rest[i - 1] === "--upload" ? [arg] : []));
const uploaded = [];
for (const file of files) {
  const bytes = await readFile(file);
  const res = await fetch(`${base}/api/sessions/${session}/uploads?name=${encodeURIComponent(basename(file))}`, { method: "PUT", body: bytes });
  const body = await res.json();
  console.error(`upload ${file}: ${res.status} ${JSON.stringify(body)}`);
  if (!res.ok) process.exit(1);
  uploaded.push(`- \`${body.path}\` (${(body.size / 1024).toFixed(1)} KB)`);
}
const input = uploaded.length ? `${prompt}\n\nUploaded files:\n${uploaded.join("\n")}` : prompt;

const ws = new WebSocket(`${base.replace(/^http/, "ws")}/agents/pi-agent/${session}`);
let n = 0; const pending = new Map();
const send = (m) => new Promise((res) => { const id = String(++n); pending.set(id, res); ws.send(JSON.stringify({ ...m, id })); });
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.type === "hello") console.error(`hello: ${m.tools.length} tools: ${m.tools.map((t) => t.name).join(", ").slice(0, 400)}`);
  if ((m.type === "result" || m.type === "error") && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.type === "error" && !m.id) console.error("error:", m.message);
};
await new Promise((r) => (ws.onopen = r));
ws.send(JSON.stringify({ type: "watch" }));
const sub = await send({ type: "submit", input, operationId: crypto.randomUUID() });
console.error("submit:", JSON.stringify(sub).slice(0, 200));
const t0 = Date.now(); let lastId = 0; let last;
while (Date.now() - t0 < 900_000) {
  await new Promise((r) => setTimeout(r, 6000));
  const page = await send({ type: "entries", query: { minEntryId: lastId + 1, order: "ascending" }, limit: 100 });
  const items = (page.result?.items ?? []).filter((e) => e.id > lastId).sort((a, b) => a.id - b.id);
  for (const e of items) {
    for (const msg of e.model ?? []) {
      if (msg.role === "assistant") for (const c of msg.content) {
        if (c.type === "text") console.log(`\n[assistant] ${c.text}`);
        if (c.type === "toolCall") console.log(`[tool call] ${c.name} ${JSON.stringify(c.arguments).slice(0, 300)}`);
      }
      if (msg.role === "toolResult") {
        const text = (msg.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join(" ");
        const images = (msg.content ?? []).filter((c) => c.type === "image").map((c) => `[image ${c.mimeType} ${c.data.length} b64 chars]`);
        console.log(`[result ${msg.toolName}${msg.isError ? " ERROR" : ""}] ${[...images, text.slice(0, 200).replace(/\n/g, " ")].join(" ")}`);
      }
    }
  }
  if (items.length) { lastId = items.at(-1).id; last = items.at(-1).model?.at(-1) ?? last; }
  if (last?.role === "assistant" && last.stopReason && last.stopReason !== "toolUse") break;
}
ws.close();
