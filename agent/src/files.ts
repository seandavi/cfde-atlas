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

/** Reject hidden files (.git, dotfiles) and any symlink along the path. */
export async function servablePath(workspace: Workspace, path: string): Promise<string> {
  const parts = path.split("/").filter(Boolean);
  if (parts.some((seg) => seg.startsWith("."))) throw new Error("hidden path");
  let prefix = "";
  for (const seg of parts) {
    prefix += `/${seg}`;
    if ((await workspace.fs.lstat(prefix)).isSymbolicLink) throw new Error("symlink");
  }
  return path;
}

export async function listFiles(workspace: Workspace): Promise<WorkspaceFile[]> {
  let found: Awaited<ReturnType<typeof workspace.fs.find>>;
  try {
    found = await workspace.fs.find("/workspace", undefined, { limit: 2000 });
  } catch {
    return []; // a new conversation has no /workspace yet
  }
  const files = found.filter((e) => e.type === "file" && !e.path.split("/").some((seg) => seg.startsWith(".")));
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
  // Served from a separate host (FILES_HOST) with no cookies. The CSP gives an opaque origin
  // and denies all network access, so an agent-written page can run its own inline script
  // and draw charts but cannot send anything anywhere or open windows.
  const headers = new Headers({
    "content-type": contentType(path),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "content-security-policy":
      "sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors https://cfde-atlas-agent.cancerdatasci.org http://localhost:5173"
  });
  // The app reads CSV, Markdown and XLSX across origins to render them in the panel.
  headers.set("access-control-allow-origin", "https://cfde-atlas-agent.cancerdatasci.org");
  if (download) headers.set("content-disposition", `attachment; filename="${path.split("/").pop()}"`);
  return new Response(bytes as unknown as BodyInit, { headers });
}
