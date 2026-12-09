/** Workspace files over HTTP, for the artifact side panel (#82). */
import type { Workspace } from "@cloudflare/computer";

export type WorkspaceFile = { path: string; size: number; mtime: number };

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  json: "application/json; charset=utf-8",
  jsonl: "application/x-ndjson; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8"
};

export function contentType(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return TYPES[ext] ?? "application/octet-stream";
}

export function safePath(path: string): string {
  const clean = `/workspace/${path.replace(/^\/+/, "").replace(/^workspace\//, "")}`;
  if (clean.split("/").some((seg) => seg === "..")) throw new Error("bad path");
  return clean;
}

export async function listFiles(workspace: Workspace): Promise<WorkspaceFile[]> {
  const found = await workspace.fs.find("/workspace", undefined, { limit: 2000 });
  const files = found.filter((e) => e.type === "file" && !e.path.includes("/.git/"));
  const out = await Promise.all(
    files.map(async (e) => {
      const st = await workspace.fs.stat(e.path);
      return { path: e.path, size: st.size, mtime: st.mtime };
    })
  );
  return out.sort((a, b) => b.mtime - a.mtime);
}

export async function readFileBytes(workspace: Workspace, path: string): Promise<Uint8Array> {
  const stream = await workspace.fs.readFile(path);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Serve a workspace file. HTML is sandboxed by CSP (opaque origin: no cookies, no storage,
 * no access to the app), so agent-written pages can run scripts but nothing else.
 */
export function fileResponse(path: string, bytes: Uint8Array, download: boolean): Response {
  const headers = new Headers({
    "content-type": contentType(path),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy":
      "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads; default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval' https:; frame-ancestors 'self'"
  });
  if (download) headers.set("content-disposition", `attachment; filename="${path.split("/").pop()}"`);
  return new Response(bytes as unknown as BodyInit, { headers });
}
