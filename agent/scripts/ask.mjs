// Usage: node scripts/ask.mjs https://cfde-atlas-agent.cancerdatasci.org <session-name> "<prompt>"
// Minimal client for the cfde-atlas-agent WebSocket protocol: submit, then page entries until answered.
const [,, base, session, prompt] = process.argv;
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
const sub = await send({ type: "submit", input: prompt, operationId: crypto.randomUUID() });
console.error("submit:", JSON.stringify(sub).slice(0, 200));
const t0 = Date.now(); let seen = 0;
while (Date.now() - t0 < 600_000) {
  await new Promise((r) => setTimeout(r, 6000));
  const page = await send({ type: "entries", query: { direction: "backward" }, limit: 60 });
  const items = (page.result?.items ?? []).slice().sort((a, b) => a.id - b.id);
  for (const e of items.slice(seen)) {
    for (const msg of e.model ?? []) {
      if (msg.role === "assistant") for (const c of msg.content) {
        if (c.type === "text") console.log(`\n[assistant] ${c.text}`);
        if (c.type === "toolCall") console.log(`[tool call] ${c.name} ${JSON.stringify(c.arguments).slice(0, 200)}`);
      }
      if (msg.role === "toolResult") console.log(`[result ${msg.toolName}${msg.isError ? " ERROR" : ""}] ${(msg.content?.[0]?.text ?? "").slice(0, 200).replace(/\n/g, " ")}`);
    }
  }
  seen = items.length;
  const last = items.at(-1)?.model?.at(-1);
  if (last?.role === "assistant" && last.stopReason && last.stopReason !== "toolUse") break;
}
ws.close();
