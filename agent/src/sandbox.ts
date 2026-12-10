/**
 * The agent's sandbox (#92): `bash`, `python` and `preview_document`, run in a Cloudflare
 * Container mounted on the conversation's /workspace (@cloudflare/computer's ContainerBackend,
 * image in agent/container/). The Workspace pushes its files to the container before each
 * command and pulls the container's changes back after it, so files written here show up in
 * the files panel and in the per-answer git versions like any other.
 *
 * One container per conversation, started on the first command, with no network access. It is
 * stopped after `SANDBOX_IDLE_MS` without a command, and its running time counts toward the
 * conversation's budget at the instance type's list price.
 */
import type { Workspace, WorkspaceRuntimeResult } from "@cloudflare/computer";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { Buffer } from "node:buffer";
import { readFileBytes } from "./files";
import { INLINE_IMAGE_MAX_CHARS, INLINE_IMAGES_TOTAL_MAX_CHARS } from "./uploads";

/** The ContainerBackend's id on the Workspace. */
export const SANDBOX_BACKEND = "sandbox";
/** The images key in wrangler.jsonc's containers block. */
export const SANDBOX_IMAGE = "sandbox";
/** 1/2 vCPU, 4 GiB memory, 8 GB disk: room for LibreOffice and pandas. */
export const SANDBOX_INSTANCE = "standard-1";
/** Stop the container after this long without a command. */
export const SANDBOX_IDLE_MS = 5 * 60_000;

/**
 * Workers Paid list price of a running standard-1 instance, per second, as an upper bound:
 * memory and disk are billed as provisioned, CPU only when busy, and this counts the CPU as
 * always busy. The plan's included monthly usage is ignored. (developers.cloudflare.com
 * /containers/pricing, 2026-12: $0.0000025/GiB-s, $0.000020/vCPU-s, $0.00000007/GB-s.)
 */
export const SANDBOX_USD_PER_SECOND = 4 * 0.0000025 + 0.5 * 0.00002 + 8 * 0.00000007;

export const COMMAND_TIMEOUT_DEFAULT_SECONDS = 120;
export const COMMAND_TIMEOUT_MAX_SECONDS = 600;
/** Kept per stream; the runtime saves longer output to a workspace file and names it. */
const OUTPUT_LIMITS = { maxBytes: 24 * 1024, maxLines: 400 };

export const PREVIEW_TYPES = [".pptx", ".docx", ".xlsx", ".pdf"] as const;
/** Pages per preview_document call. */
export const PREVIEW_MAX_PAGES = 8;
/** Longest edge of a rendered page, in pixels. */
export const PREVIEW_SCALE_TO = 1024;
/**
 * Per-page and per-call caps on the base64 the model gets: the same as the browser's
 * screenshots and the composer's inline images, so one tool result stays well under the
 * 2 MB limit on a transcript entry.
 */
export const PREVIEW_IMAGE_MAX_CHARS = INLINE_IMAGE_MAX_CHARS;
export const PREVIEW_TOTAL_MAX_CHARS = INLINE_IMAGES_TOTAL_MAX_CHARS;

export class SandboxArgsError extends Error {}

function timeoutMs(value: unknown): number {
  if (value === undefined) return COMMAND_TIMEOUT_DEFAULT_SECONDS * 1000;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
    throw new SandboxArgsError("timeout_seconds must be a positive number");
  return Math.min(Math.ceil(value), COMMAND_TIMEOUT_MAX_SECONDS) * 1000;
}

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new SandboxArgsError(`${name} must be a non-empty string`);
  return value;
}

export function bashArgs(args: Record<string, unknown>): { command: string; timeoutMs: number } {
  return { command: nonEmptyString(args.command, "command"), timeoutMs: timeoutMs(args.timeout_seconds) };
}

/** The backend runs commands with /bin/sh (dash); the `bash` tool promises bash. */
export function bashCommand(command: string): string {
  return `bash -c ${shellQuote(command)}`;
}

export function pythonArgs(args: Record<string, unknown>): { code: string; timeoutMs: number } {
  return { code: nonEmptyString(args.code, "code"), timeoutMs: timeoutMs(args.timeout_seconds) };
}

export type PreviewRequest = { path: string; first: number; last: number };

function pageNumber(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1)
    throw new SandboxArgsError(`${name} must be a page number (1 or more)`);
  return value;
}

/** A /workspace document and a page range of at most `PREVIEW_MAX_PAGES` pages. */
export function previewArgs(args: Record<string, unknown>): PreviewRequest {
  const path = nonEmptyString(args.path, "path");
  if (!path.startsWith("/workspace/") || path.split("/").includes(".."))
    throw new SandboxArgsError("path must be a file under /workspace/");
  if (!PREVIEW_TYPES.some((ext) => path.toLowerCase().endsWith(ext)))
    throw new SandboxArgsError(`path must end with ${PREVIEW_TYPES.join(", ")}`);
  const first = pageNumber(args.first_page, "first_page") ?? 1;
  const last = pageNumber(args.last_page, "last_page") ?? first + PREVIEW_MAX_PAGES - 1;
  if (last < first) throw new SandboxArgsError("last_page must not be before first_page");
  return { path, first, last: Math.min(last, first + PREVIEW_MAX_PAGES - 1) };
}

/** POSIX shell single-quoting. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Where preview_document's container command writes page images, one subdirectory per call.
 * Hidden, so the files panel never lists it, and deleted before the tool returns, so the
 * per-answer git versions never see it.
 */
export const PREVIEW_DIR = "/workspace/.preview";

/** The container command for a preview (agent/container/preview-document). */
export function previewCommand(request: PreviewRequest, outDir: string): string {
  return [
    "preview-document",
    shellQuote(request.path),
    `--first ${request.first}`,
    `--last ${request.last}`,
    `--scale-to ${PREVIEW_SCALE_TO}`,
    // Raw bytes, so the base64 (4/3 larger) fits the per-page cap.
    `--max-image-bytes ${Math.floor((PREVIEW_IMAGE_MAX_CHARS * 3) / 4)}`,
    `--out-dir ${shellQuote(outDir)}`
  ].join(" ");
}

export type RenderedPage = { page: number; mime: string; data: string };

const PREVIEW_MIMES = new Set(["image/png", "image/jpeg"]);

/** What preview-document prints on stdout. */
type PreviewManifest = { pages?: number; images?: { page: number; mime: string; path: string }[]; error?: string };

/** The workspace file operations a preview needs. */
export type PreviewFiles = {
  read(path: string): Promise<Uint8Array>;
  removeDir(path: string): Promise<void>;
};

type ToolOutput = { output: (TextContent | ImageContent)[]; isError?: boolean };

/**
 * Render `request` in the container into a fresh directory under `PREVIEW_DIR`, read the page
 * images back through the workspace (the command's stdout is only a small manifest), and
 * delete the directory whatever happens.
 */
export async function runPreview(
  run: (command: string) => Promise<WorkspaceRuntimeResult<"utf8">>,
  files: PreviewFiles,
  request: PreviewRequest,
  outDir = `${PREVIEW_DIR}/${crypto.randomUUID()}`
): Promise<ToolOutput> {
  try {
    const result = await run(previewCommand(request, outDir));
    let manifest: PreviewManifest;
    try {
      manifest = JSON.parse(result.stdout);
    } catch {
      return { output: [text(`preview failed:\n\n${formatResult(result)}`)], isError: true };
    }
    if (manifest.error || result.exitCode !== 0)
      return { output: [text(`preview failed: ${manifest.error ?? formatResult(result)}`)], isError: true };

    const pages: RenderedPage[] = [];
    for (const image of manifest.images ?? []) {
      if (!image.path.startsWith(`${outDir}/`) || image.path.includes("/../") || !PREVIEW_MIMES.has(image.mime))
        return { output: [text(`preview failed: unexpected image ${JSON.stringify(image)}`)], isError: true };
      let bytes: Uint8Array;
      try {
        bytes = await files.read(image.path);
      } catch (error) {
        const sync = result.sync.status === "pending" ? ` (sync pending: ${result.sync.error ?? "unknown"})` : "";
        return {
          output: [text(`preview failed: page ${image.page} did not reach the workspace${sync}: ${String(error)}`)],
          isError: true
        };
      }
      pages.push({ page: image.page, mime: image.mime, data: Buffer.from(bytes).toString("base64") });
    }

    const { kept, omitted } = capPreviewImages(pages);
    const lines = [
      `${request.path}: ${manifest.pages} page(s) in all; showing ${kept.map((p) => p.page).join(", ") || "none"}.`,
      ...omitted.map((o) =>
        o.reason === "too large"
          ? `Page ${o.page} left out: too large to show even as a small JPEG.`
          : `Page ${o.page} left out to keep this result small: ask for it with first_page=${o.page}.`
      )
    ];
    if (manifest.pages && request.last < manifest.pages && omitted.length === 0)
      lines.push(`Pages ${request.last + 1}-${manifest.pages} not shown: ask with first_page=${request.last + 1}.`);
    const images: ImageContent[] = kept.map((p) => ({ type: "image", mimeType: p.mime, data: p.data }));
    return { output: [text(lines.join("\n")), ...images] };
  } finally {
    await files.removeDir(outDir).catch((error) => console.warn("preview cleanup failed", outDir, error));
  }
}

/**
 * The pages that go to the model: in page order, each under the per-page cap, until the
 * per-call total is reached. The rest are listed so the model can ask for them again.
 */
export function capPreviewImages(
  pages: readonly RenderedPage[],
  caps: { perImage: number; total: number } = { perImage: PREVIEW_IMAGE_MAX_CHARS, total: PREVIEW_TOTAL_MAX_CHARS }
): { kept: RenderedPage[]; omitted: { page: number; reason: "too large" | "over the total" }[] } {
  const kept: RenderedPage[] = [];
  const omitted: { page: number; reason: "too large" | "over the total" }[] = [];
  let total = 0;
  for (const page of pages) {
    if (page.data.length > caps.perImage) omitted.push({ page: page.page, reason: "too large" });
    else if (total + page.data.length > caps.total) omitted.push({ page: page.page, reason: "over the total" });
    else {
      kept.push(page);
      total += page.data.length;
    }
  }
  return { kept, omitted };
}

/**
 * Container running time, kept in the Durable Object's storage. `current` is the container
 * running now, if any; a container that stopped without us seeing it (a deploy, a crash) is
 * counted up to `SANDBOX_IDLE_MS` after its last command, when it would have been stopped.
 */
export type SandboxUsage = {
  readonly seconds: number;
  readonly current?: { readonly startedAt: number; readonly lastActivityAt: number };
};

export function usageSeconds(usage: SandboxUsage, now: number, idleMs = SANDBOX_IDLE_MS): number {
  if (!usage.current) return usage.seconds;
  const end = Math.min(now, usage.current.lastActivityAt + idleMs);
  return usage.seconds + Math.max(0, end - usage.current.startedAt) / 1000;
}

/** Usage after a command at `now`: a container idle longer than `idleMs` was stopped, so this one is new. */
export function recordActivity(usage: SandboxUsage, now: number, idleMs = SANDBOX_IDLE_MS): SandboxUsage {
  if (usage.current && now - usage.current.lastActivityAt <= idleMs)
    return { seconds: usage.seconds, current: { ...usage.current, lastActivityAt: now } };
  return { seconds: usageSeconds(usage, now, idleMs), current: { startedAt: now, lastActivityAt: now } };
}

/** Usage after the container was stopped at `now`. */
export function recordStop(usage: SandboxUsage, now: number, idleMs = SANDBOX_IDLE_MS): SandboxUsage {
  return { seconds: usageSeconds(usage, now, idleMs) };
}

export function sandboxCostUsd(seconds: number): number {
  return seconds * SANDBOX_USD_PER_SECOND;
}

const USAGE_KEY = "sandbox_usage";

/**
 * Runs commands in the conversation's container, one at a time, and stops the container once
 * it has been idle for `SANDBOX_IDLE_MS`. The idle timer lives in memory: the backend's
 * WebSocket to the container keeps the Durable Object in memory while the container runs.
 * If the object goes away anyway (a deploy), the platform's inactivity timeout, set to the
 * same length, stops the container.
 */
export class ContainerSandbox {
  #queue: Promise<unknown> = Promise.resolve();
  #idle: ReturnType<typeof setTimeout> | undefined;
  #inactivityTimeoutSet = false;

  constructor(
    private readonly workspace: Workspace,
    private readonly storage: DurableObjectStorage,
    private readonly container: () => Container | undefined
  ) {}

  /** Run a shell command in /workspace. Calls queue behind each other. */
  run(command: string, options: { stdin?: string; timeoutMs: number; signal?: AbortSignal }): Promise<WorkspaceRuntimeResult<"utf8">> {
    const run = this.#queue.then(() => this.#run(command, options));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #run(
    command: string,
    { stdin, timeoutMs, signal }: { stdin?: string; timeoutMs: number; signal?: AbortSignal }
  ): Promise<WorkspaceRuntimeResult<"utf8">> {
    clearTimeout(this.#idle);
    await this.#touch();
    try {
      signal?.throwIfAborted();
      const handle = await this.workspace.runtime.exec(command, {
        backend: SANDBOX_BACKEND,
        cwd: "/workspace",
        encoding: "utf8",
        timeoutMs,
        output: OUTPUT_LIMITS,
        ...(stdin === undefined ? {} : { stdin })
      });
      const kill = () => void handle.kill("SIGKILL").catch(() => undefined);
      signal?.addEventListener("abort", kill, { once: true });
      try {
        if (!this.#inactivityTimeoutSet) {
          await this.container()?.setInactivityTimeout(SANDBOX_IDLE_MS);
          this.#inactivityTimeoutSet = true;
        }
        return await handle.result();
      } finally {
        signal?.removeEventListener("abort", kill);
        handle[Symbol.dispose]();
      }
    } finally {
      await this.#touch();
      this.#idle = setTimeout(() => void this.stop().catch((error) => console.warn("sandbox stop failed", error)), SANDBOX_IDLE_MS);
    }
  }

  async #touch(): Promise<void> {
    const usage = ((await this.storage.get(USAGE_KEY)) as SandboxUsage | undefined) ?? { seconds: 0 };
    await this.storage.put(USAGE_KEY, recordActivity(usage, Date.now()));
  }

  /** Stop the container now; the next command starts a new one from the image. */
  async stop(): Promise<void> {
    clearTimeout(this.#idle);
    const container = this.container();
    if (container?.running) await container.destroy();
    this.#inactivityTimeoutSet = false;
    const usage = (await this.storage.get(USAGE_KEY)) as SandboxUsage | undefined;
    if (usage) await this.storage.put(USAGE_KEY, recordStop(usage, Date.now()));
  }

  /** Container seconds so far, for the budget. */
  async seconds(): Promise<number> {
    const usage = (await this.storage.get(USAGE_KEY)) as SandboxUsage | undefined;
    return usage ? usageSeconds(usage, Date.now()) : 0;
  }
}

function text(value: string): TextContent {
  return { type: "text", text: value };
}

/** A command's result as the model reads it: exit code, then each stream, then sync problems. */
export function formatResult(result: WorkspaceRuntimeResult<"utf8">): string {
  const parts = [`exit code ${result.exitCode}${result.status === "completed" ? "" : ` (${result.status})`}`];
  if (result.stdout) parts.push(`stdout:\n${result.stdout}`);
  if (result.stderr) parts.push(`stderr:\n${result.stderr}`);
  for (const stream of ["stdout", "stderr"] as const) {
    const cut = result.truncated?.[stream];
    if (cut) parts.push(`(${stream} was cut to its last lines; all of it is in ${(cut as { path?: string }).path ?? "a workspace file"})`);
  }
  if (result.sync.status === "pending")
    parts.push(`warning: the container's file changes have not all reached the workspace yet (${result.sync.error ?? "sync pending"})`);
  if (result.sync.skipped.length)
    parts.push(`warning: ${result.sync.skipped.length} file(s) were not synced back: ${result.sync.skipped.slice(0, 5).map((s) => JSON.stringify(s)).join(", ")}`);
  return parts.join("\n\n");
}

const TIMEOUT_PARAM = {
  type: "number",
  description: `Seconds before the command is killed. Default ${COMMAND_TIMEOUT_DEFAULT_SECONDS}, at most ${COMMAND_TIMEOUT_MAX_SECONDS}.`
};

const SANDBOX_ABOUT =
  "Runs in this conversation's Linux sandbox (a container, Debian with Python 3.12), with /workspace as the working " +
  "directory and the same files the workspace tools see. Files written under /workspace appear in the user's files panel. " +
  "The sandbox has no network access: fetch data with tools first and save it under /workspace. The first command after " +
  "a few idle minutes takes several seconds longer while the container starts; files persist, processes and /tmp do not.";

export function createSandboxTools(sandbox: ContainerSandbox, workspace: Workspace): ToolRegistration[] {
  async function runTool(command: string, options: { stdin?: string; timeoutMs: number }, signal: AbortSignal | undefined) {
    const result = await sandbox.run(command, { ...options, signal });
    return { output: [text(formatResult(result))], isError: result.exitCode !== 0 };
  }

  const bash: ToolRegistration = {
    name: "bash",
    description:
      `Run a bash command. ${SANDBOX_ABOUT} Installed: python3 with polars, pandas, pyarrow, numpy, scipy, statsmodels, ` +
      "matplotlib, plotly (+kaleido for static images), python-pptx, python-docx, openpyxl, pdfplumber; LibreOffice " +
      "(soffice --headless --convert-to ...); poppler-utils (pdftotext, pdftoppm, pdfinfo). No pip install.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Run with bash -c in /workspace." }, timeout_seconds: TIMEOUT_PARAM },
      required: ["command"]
    } as never,
    replay: "unsafe",
    executionMode: "sequential",
    async execute(args, _api, context) {
      const { command, timeoutMs } = bashArgs(args as Record<string, unknown>);
      return runTool(bashCommand(command), { timeoutMs }, context.abortSignal);
    }
  };

  const python: ToolRegistration = {
    name: "python",
    description:
      `Run a Python 3.12 script. ${SANDBOX_ABOUT} Use it for data analysis, charts (matplotlib: savefig to a /workspace ` +
      "path; plotly: write_image or write_html), and Office files (python-pptx, python-docx, openpyxl). Print what you need " +
      "to see; nothing is returned but stdout and stderr.",
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "The script, run with python3 in /workspace." }, timeout_seconds: TIMEOUT_PARAM },
      required: ["code"]
    } as never,
    replay: "unsafe",
    executionMode: "sequential",
    async execute(args, _api, context) {
      const { code, timeoutMs } = pythonArgs(args as Record<string, unknown>);
      return runTool("python3 -", { stdin: code, timeoutMs }, context.abortSignal);
    }
  };

  const previewDocument: ToolRegistration = {
    name: "preview_document",
    description:
      "See a document as its reader will: renders pages of a .pptx, .docx, .xlsx (through LibreOffice) or .pdf in /workspace " +
      `as images, at most ${PREVIEW_MAX_PAGES} pages per call (page them with first_page and last_page). Use it to check ` +
      "slides and documents you made before handing them over (text overflowing its box or the slide, overlaps, clipped " +
      "charts, empty placeholders, unreadable tables) and to read uploaded Office or PDF files that have charts or layout.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "e.g. /workspace/deck.pptx" },
        first_page: { type: "integer", description: "Default 1" },
        last_page: { type: "integer", description: `Default first_page + ${PREVIEW_MAX_PAGES - 1}` }
      },
      required: ["path"]
    } as never,
    replay: "safe",
    executionMode: "sequential",
    async execute(args, _api, context) {
      const request = previewArgs(args as Record<string, unknown>);
      return runPreview(
        (command) => sandbox.run(command, { timeoutMs: 300_000, signal: context.abortSignal }),
        {
          read: (path) => readFileBytes(workspace, path),
          removeDir: (path) => workspace.fs.rm(path, { recursive: true, force: true })
        },
        request
      );
    }
  };

  return [bash, python, previewDocument];
}
