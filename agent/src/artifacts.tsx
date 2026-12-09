/**
 * Reports & files panel (#82): the session's workspace files, and a viewer for the open one.
 * HTML and SVG render in a sandboxed iframe served from /files (CSP sandbox, opaque
 * origin); Markdown, CSV, JSON and text render here; XLSX previews its first sheets;
 * PDF, PPTX and DOCX open in a new tab or download (a sandboxed iframe cannot show a PDF).
 */
import { Badge, Button, Empty, Text } from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ArrowSquareOutIcon,
  CaretLeftIcon,
  DownloadSimpleIcon,
  FileCsvIcon,
  FileHtmlIcon,
  FileIcon,
  FileTextIcon,
  FilePdfIcon,
  FileXlsIcon,
  FilePptIcon,
  ImageIcon,
  ShieldCheckIcon,
  XIcon
} from "@phosphor-icons/react";
import { code } from "@streamdown/code";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Streamdown } from "streamdown";
import { SIDE_PANEL_CLASS } from "./panel";

export type WorkspaceFile = { path: string; size: number; mtime: number };

const LEDGER = "/workspace/.provenance/ledger.jsonl";

export function extOf(path: string): string {
  return path.split(".").pop()?.toLowerCase() ?? "";
}

export function displayName(path: string): string {
  return path.replace(/^\/workspace\//, "");
}

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

/** File kinds in the order the panel lists them: the web report first. */
const KINDS: ReadonlyArray<{ exts: readonly string[]; label: string }> = [
  { exts: ["html", "htm"], label: "Web report" },
  { exts: ["pdf"], label: "PDF" },
  { exts: ["pptx"], label: "Slides" },
  { exts: ["xlsx"], label: "Excel workbook" },
  { exts: ["docx"], label: "Word document" },
  { exts: ["md"], label: "Markdown" },
  { exts: ["csv"], label: "CSV data" },
  { exts: ["tsv"], label: "TSV data" },
  { exts: ["png", "jpg", "jpeg", "gif", "webp", "svg"], label: "Image" },
  { exts: ["json", "jsonl"], label: "JSON data" },
  { exts: ["txt"], label: "Text" }
];

function kindIndex(path: string): number {
  const ext = extOf(path);
  const index = KINDS.findIndex((kind) => kind.exts.includes(ext));
  return index === -1 ? KINDS.length : index;
}

/** A plain-language label for a file's type, such as "Web report" or "Excel workbook". */
export function fileKind(path: string): string {
  if (path === LEDGER) return "Provenance ledger";
  return KINDS[kindIndex(path)]?.label ?? (extOf(path) ? `${extOf(path).toUpperCase()} file` : "File");
}

/** Paths ordered for people: web reports first, then by kind and name. */
export function sortDeliverables<T>(items: readonly T[], pathOf: (item: T) => string): T[] {
  return [...items].sort(
    (a, b) => kindIndex(pathOf(a)) - kindIndex(pathOf(b)) || pathOf(a).localeCompare(pathOf(b))
  );
}

/** Whether a file is a deliverable the panel lists, rather than provenance bookkeeping. */
export function isDeliverable(path: string): boolean {
  return !path.includes("/.provenance/");
}

/** Artifacts are served from a separate, cookieless host (set from /api/config at startup). */
let filesOrigin = "";
export function setFilesOrigin(origin: string) {
  filesOrigin = origin;
}

export function fileUrl(session: string, path: string, download = false, rev?: string | null): string {
  const rel = path.replace(/^\/workspace\//, "").split("/").map(encodeURIComponent).join("/");
  const q = [rev ? `rev=${rev}` : "", download ? "download" : ""].filter(Boolean).join("&");
  return `${filesOrigin}/files/${session}/${rel}${q ? `?${q}` : ""}`;
}

export type Version = { oid: string; message: string; at: number };

/** The committed versions of one file (one per answer that changed it), newest first. */
function useVersions(session: string, path: string | undefined, mtime: number | undefined) {
  const [versions, setVersions] = useState<Version[]>([]);
  useEffect(() => {
    setVersions([]);
    if (!path) return;
    let cancelled = false;
    const rel = path.replace(/^\/workspace\//, "");
    fetch(`/api/sessions/${session}/versions?path=${encodeURIComponent(rel)}`)
      .then((r): Promise<Version[]> | Version[] => (r.ok ? (r.json() as Promise<Version[]>) : []))
      .then((v) => {
        if (!cancelled) setVersions(v);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session, path, mtime]);
  return versions;
}

export function fileIcon(path: string, size = 16): ReactNode {
  if (path === LEDGER) return <ShieldCheckIcon size={size} />;
  switch (extOf(path)) {
    case "html":
    case "htm":
      return <FileHtmlIcon size={size} />;
    case "csv":
    case "tsv":
      return <FileCsvIcon size={size} />;
    case "pdf":
      return <FilePdfIcon size={size} />;
    case "xlsx":
      return <FileXlsIcon size={size} />;
    case "pptx":
      return <FilePptIcon size={size} />;
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "svg":
      return <ImageIcon size={size} />;
    case "md":
    case "txt":
    case "json":
    case "jsonl":
      return <FileTextIcon size={size} />;
    default:
      return <FileIcon size={size} />;
  }
}

function humanSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** The session's files, refreshed on demand and while a run is going. */
export function useWorkspaceFiles(session: string, running: boolean) {
  // Kept with the session they belong to, so another session never sees them.
  const [listed, setListed] = useState<{ session: string; files: WorkspaceFile[] }>({ session, files: [] });
  const refresh = useCallback(async () => {
    try {
      const res = await fetch(`/api/sessions/${session}/files`);
      if (res.ok) setListed({ session, files: await res.json() });
    } catch {
      // offline; keep the last list
    }
  }, [session]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (!running) {
      void refresh();
      return;
    }
    const timer = setInterval(() => void refresh(), 4000);
    return () => clearInterval(timer);
  }, [running, refresh]);
  const files = listed.session === session ? listed.files : [];
  return { files, refresh };
}

function parseCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function DataTable({ rows, note }: { rows: string[][]; note?: string }) {
  const [header, ...body] = rows;
  const shown = body.slice(0, 500);
  return (
    <div className="space-y-2">
      <div className="overflow-auto rounded-lg ring ring-kumo-line">
        <table className="min-w-full text-xs">
          <thead className="sticky top-0 bg-kumo-elevated">
            <tr>
              {(header ?? []).map((h, i) => (
                <th key={i} className="whitespace-nowrap border-b border-kumo-line px-2.5 py-1.5 text-left font-semibold">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((r, i) => (
              <tr key={i} className="odd:bg-kumo-base even:bg-kumo-elevated/40">
                {r.map((c, j) => (
                  <td key={j} className="whitespace-nowrap px-2.5 py-1 align-top">
                    {c}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-kumo-inactive">
        {body.length.toLocaleString()} rows{body.length > shown.length ? `, first ${shown.length} shown` : ""}
        {note ? ` · ${note}` : ""}
      </p>
    </div>
  );
}

type Loaded =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "text"; text: string }
  | { kind: "sheets"; sheets: { name: string; rows: string[][] }[] };

function Viewer({ session, file, rev }: { session: string; file: WorkspaceFile; rev: string | null }) {
  const ext = extOf(file.path);
  const url = fileUrl(session, file.path, false, rev);
  const bust = `${url.includes("?") ? "&" : "?"}v=${rev ?? file.mtime}`;
  const framed = ["html", "htm", "svg"].includes(ext);
  const image = ["png", "jpg", "jpeg", "gif", "webp"].includes(ext);
  const binary = ["pdf", "pptx", "docx", "zip"].includes(ext);
  const [loaded, setLoaded] = useState<Loaded>({ kind: "loading" });
  const [sheet, setSheet] = useState(0);

  useEffect(() => {
    if (framed || image || binary) return;
    let cancelled = false;
    setLoaded({ kind: "loading" });
    (async () => {
      try {
        const res = await fetch(`${url}${bust}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (ext === "xlsx") {
          const XLSX = await import("xlsx");
          const wb = XLSX.read(new Uint8Array(await res.arrayBuffer()), { type: "array" });
          const sheets = wb.SheetNames.map((name) => ({
            name,
            rows: XLSX.utils.sheet_to_json<string[]>(wb.Sheets[name], { header: 1, raw: false, defval: "" })
          }));
          if (!cancelled) setLoaded({ kind: "sheets", sheets });
        } else {
          const text = await res.text();
          if (!cancelled) setLoaded({ kind: "text", text });
        }
      } catch (error) {
        if (!cancelled) setLoaded({ kind: "error", message: String(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [url, bust, ext, framed, image, binary]);

  if (framed)
    return (
      <iframe
        key={`${file.path}-${rev ?? file.mtime}`}
        title={displayName(file.path)}
        src={`${url}${bust}`}
        sandbox="allow-scripts allow-downloads"
        className="h-full w-full rounded-lg bg-white ring ring-kumo-line"
      />
    );
  if (image)
    return <img src={`${url}${bust}`} alt={displayName(file.path)} className="max-w-full rounded-lg" />;
  if (binary)
    return (
      <Empty
        icon={fileIcon(file.path, 32)}
        title={displayName(file.path)}
        description={`${humanSize(file.size)} · ${
          ext === "pdf"
            ? "opens in your browser's PDF viewer"
            : ext === "pptx"
              ? "opens in PowerPoint, Keynote or Google Slides"
              : ext === "docx"
                ? "opens in Word or Google Docs"
                : "download to open"
        }`}
        contents={
          <div className="flex flex-wrap justify-center gap-2">
            {ext === "pdf" ? (
              <Button
                variant="primary"
                icon={<ArrowSquareOutIcon size={16} />}
                onClick={() => window.open(fileUrl(session, file.path), "_blank", "noopener")}
              >
                Open in new tab
              </Button>
            ) : null}
            <Button
              variant={ext === "pdf" ? "secondary" : "primary"}
              icon={<DownloadSimpleIcon size={16} />}
              onClick={() => window.open(fileUrl(session, file.path, true))}
            >
              Download
            </Button>
          </div>
        }
      />
    );
  if (loaded.kind === "loading") return <p className="text-sm text-kumo-subtle">Loading…</p>;
  if (loaded.kind === "error") return <p className="text-sm text-kumo-danger">Could not load: {loaded.message}</p>;
  if (loaded.kind === "sheets") {
    const current = loaded.sheets[Math.min(sheet, loaded.sheets.length - 1)];
    return (
      <div className="space-y-3">
        {loaded.sheets.length > 1 ? (
          <div className="flex flex-wrap gap-1.5">
            {loaded.sheets.map((s, i) => (
              <Button key={s.name} size="sm" variant={i === sheet ? "primary" : "secondary"} onClick={() => setSheet(i)}>
                {s.name}
              </Button>
            ))}
          </div>
        ) : null}
        {current ? <DataTable rows={current.rows} /> : null}
      </div>
    );
  }
  const text = loaded.text;
  if (ext === "md") return <Streamdown plugins={{ code }} className="sd-theme text-sm leading-6">{text}</Streamdown>;
  if (ext === "csv" || ext === "tsv") return <DataTable rows={parseCsv(text, ext === "tsv" ? "\t" : ",")} />;
  if (file.path === LEDGER) return <Ledger text={text} />;
  let pretty = text;
  if (ext === "json") {
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // show as is
    }
  }
  return <pre className="overflow-auto whitespace-pre-wrap break-words rounded-lg bg-kumo-elevated p-3 text-xs leading-5">{pretty}</pre>;
}

const SOURCE_LABEL: Record<string, string> = {
  curated: "curated CFDE data",
  fetched: "external source",
  derived: "computed here",
  workspace: "workspace"
};

/** The provenance ledger as a readable list: what was called, against which source, when. */
function Ledger({ text }: { text: string }) {
  const entries = useMemo(
    () =>
      text
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as {
              call_id: string;
              at: string;
              tool: string;
              source: string;
              arguments: unknown;
              is_error: boolean;
              result_head: string;
            };
          } catch {
            return null;
          }
        })
        .filter((e) => e !== null)
        .reverse(),
    [text]
  );
  return (
    <div className="space-y-2">
      <p className="text-xs text-kumo-subtle">
        Every tool call the agent made in this session, newest first. Reports cite these by <code>call_id</code>.
      </p>
      {entries.map((e) => (
        <details key={e.call_id} className="rounded-lg border border-kumo-line bg-kumo-base px-3 py-2">
          <summary className="flex cursor-pointer list-none items-center gap-2 text-xs">
            <Badge variant={e.is_error ? "destructive" : e.source === "curated" ? "success" : "secondary"}>
              {e.is_error ? "Failed · " : ""}
              {SOURCE_LABEL[e.source] ?? e.source}
            </Badge>
            <code className="font-semibold">{e.tool}</code>
            <span className="ml-auto text-kumo-inactive">{new Date(e.at).toLocaleTimeString()}</span>
          </summary>
          <div className="mt-2 space-y-1.5 text-[11px]">
            <p className="text-kumo-inactive">call_id {e.call_id}</p>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-kumo-elevated p-2">
              {JSON.stringify(e.arguments, null, 2)}
            </pre>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded bg-kumo-elevated p-2 text-kumo-subtle">
              {e.result_head}
            </pre>
          </div>
        </details>
      ))}
    </div>
  );
}

export function ArtifactPanel({
  session,
  files,
  openPath,
  onOpen,
  onRefresh,
  onClose
}: {
  session: string;
  files: readonly WorkspaceFile[];
  openPath: string | null;
  onOpen: (path: string | null) => void;
  onRefresh: () => void;
  onClose: () => void;
}) {
  const open = openPath ? files.find((f) => f.path === openPath) : undefined;
  const versions = useVersions(session, open?.path, open?.mtime);
  const [rev, setRev] = useState<string | null>(null);
  useEffect(() => setRev(null), [openPath]);
  const visible = sortDeliverables(
    files.filter((f) => isDeliverable(f.path)),
    (f) => f.path
  );
  const ledger = files.find((f) => f.path === LEDGER);
  const panelRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // Switching between the list and a file unmounts the button that had focus:
  // keep keyboard users in the panel by moving focus to its heading. Not on
  // mount: App decides where focus goes when the panel opens.
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    const active = document.activeElement;
    if (active === document.body || (active && panelRef.current?.contains(active))) {
      headingRef.current?.focus();
    }
  }, [openPath]);
  return (
    <aside
      ref={panelRef}
      className={SIDE_PANEL_CLASS}
      aria-label="Reports & files"
      data-side-panel
      tabIndex={-1}
    >
      <div className="shrink-0 border-b border-kumo-line">
        <div className="flex h-14 items-center gap-1.5 px-3 sm:h-[68px]">
          {open ? (
            <>
              <Button
                variant="ghost"
                size="sm"
                aria-label="Back to all files"
                onClick={() => onOpen(null)}
                icon={<CaretLeftIcon size={16} />}
              >
                Back
              </Button>
              <div className="flex-1" />
              <Button
                variant="ghost"
                size="sm"
                title="Open in a new tab"
                onClick={() => window.open(fileUrl(session, open.path, false, rev), "_blank", "noopener")}
                icon={<ArrowSquareOutIcon size={16} />}
              >
                Open
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => window.open(fileUrl(session, open.path, true, rev))}
                icon={<DownloadSimpleIcon size={16} />}
              >
                Download
              </Button>
            </>
          ) : (
            <>
              <h2 ref={headingRef} tabIndex={-1} className="min-w-0 flex-1 truncate px-1 text-sm font-semibold outline-none">
                Reports &amp; files
              </h2>
              <Button variant="ghost" shape="square" aria-label="Refresh" onClick={onRefresh} icon={<ArrowClockwiseIcon size={16} />} />
            </>
          )}
          <Button variant="ghost" size="sm" aria-label="Close reports and files" onClick={onClose} icon={<XIcon size={16} />}>
            Close
          </Button>
        </div>
        {open ? (
          <div className="flex items-center gap-2.5 px-4 pb-2.5">
            <span className="shrink-0 text-kumo-subtle">{fileIcon(open.path, 18)}</span>
            <div className="min-w-0 flex-1">
              <h2 ref={headingRef} tabIndex={-1} className="truncate text-sm font-semibold outline-none">
                {fileKind(open.path)}
              </h2>
              <p className="truncate text-xs text-kumo-subtle">
                {displayName(open.path)} · {humanSize(open.size)} · updated {new Date(open.mtime).toLocaleTimeString()}
              </p>
            </div>
            {versions.length > 1 ? (
              <label className="flex shrink-0 items-center gap-1.5 text-xs text-kumo-subtle">
                <span className="hidden sm:inline">Version</span>
                <select
                  className="max-w-[13rem] rounded-md border border-kumo-line bg-kumo-base px-2 py-1 text-xs text-kumo-default"
                  value={rev ?? ""}
                  onChange={(e) => setRev(e.target.value || null)}
                  aria-label="Version of this file"
                >
                  <option value="">Latest</option>
                  {versions.map((v, i) => (
                    <option key={v.oid} value={v.oid}>
                      {`${i === 0 ? "Newest" : `v${versions.length - i}`} · ${new Date(v.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · ${v.message.replace(/^Answer to: /, "").slice(0, 48)}`}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className="min-h-0 min-w-0 flex-1 overflow-auto p-3">
        {open ? (
          <div className="h-full min-w-0">
            <Viewer session={session} file={open} rev={rev} />
          </div>
        ) : visible.length === 0 && !ledger ? (
          <Empty
            icon={<FileIcon size={28} />}
            title="No reports or files yet"
            description="Web reports, spreadsheets, slides and data the agent writes appear here."
          />
        ) : (
          <ul className="space-y-1">
            {visible.map((f) => (
              <li key={f.path}>
                <button
                  type="button"
                  onClick={() => onOpen(f.path)}
                  className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-kumo-elevated"
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-kumo-elevated text-kumo-subtle">
                    {fileIcon(f.path, 17)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{fileKind(f.path)}</span>
                    <span className="block truncate text-xs text-kumo-subtle">{displayName(f.path)}</span>
                  </span>
                  <span className="shrink-0 text-xs text-kumo-subtle">{humanSize(f.size)}</span>
                </button>
              </li>
            ))}
            {ledger ? (
              <li className="border-t border-kumo-line pt-1">
                <button
                  type="button"
                  onClick={() => onOpen(ledger.path)}
                  className="flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left hover:bg-kumo-elevated"
                >
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-kumo-elevated text-kumo-success">
                    {fileIcon(ledger.path, 17)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">Provenance ledger</span>
                    <span className="block truncate text-xs text-kumo-subtle">Where every number came from</span>
                  </span>
                </button>
              </li>
            ) : null}
          </ul>
        )}
      </div>
    </aside>
  );
}

/** Tool calls that produce a file: the transcript shows these as artifact cards. */
export function artifactPathOf(toolName: string, args: unknown): string | null {
  if (!["write", "edit", "write_xlsx", "write_pptx", "render_pdf"].includes(toolName)) return null;
  const a = args as { path?: unknown; output_path?: unknown; pdf_path?: unknown } | null;
  const p = a?.pdf_path ?? a?.output_path ?? a?.path;
  return typeof p === "string" && p.startsWith("/workspace/") && !p.includes("/.provenance/") ? p : null;
}

export function ArtifactCard({ path, onOpen }: { path: string; onOpen: (path: string) => void }) {
  return (
    <button
      type="button"
      onClick={() => onOpen(path)}
      className="flex w-full max-w-md items-center gap-3 rounded-xl border border-kumo-line bg-kumo-base px-3.5 py-3 text-left shadow-sm transition hover:border-kumo-accent hover:shadow"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-kumo-elevated text-kumo-accent">
        {fileIcon(path, 18)}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold">{fileKind(path)}</span>
        <span className="block truncate text-xs text-kumo-subtle">{baseName(path)} · Open</span>
      </span>
    </button>
  );
}
