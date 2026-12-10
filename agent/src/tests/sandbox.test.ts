import { describe, expect, it } from "vitest";
import {
  bashArgs,
  bashCommand,
  capPreviewImages,
  COMMAND_TIMEOUT_DEFAULT_SECONDS,
  COMMAND_TIMEOUT_MAX_SECONDS,
  PREVIEW_IMAGE_MAX_CHARS,
  PREVIEW_MAX_PAGES,
  PREVIEW_TOTAL_MAX_CHARS,
  previewArgs,
  previewCommand,
  pythonArgs,
  recordActivity,
  recordStop,
  SANDBOX_IDLE_MS,
  SANDBOX_USD_PER_SECOND,
  SandboxArgsError,
  sandboxCostUsd,
  shellQuote,
  usageSeconds
} from "../sandbox";

describe("bashArgs and pythonArgs", () => {
  it("default the timeout and cap it", () => {
    expect(bashArgs({ command: "ls" })).toEqual({ command: "ls", timeoutMs: COMMAND_TIMEOUT_DEFAULT_SECONDS * 1000 });
    expect(bashArgs({ command: "ls", timeout_seconds: 9999 }).timeoutMs).toBe(COMMAND_TIMEOUT_MAX_SECONDS * 1000);
    expect(pythonArgs({ code: "print(1)", timeout_seconds: 2.5 })).toEqual({ code: "print(1)", timeoutMs: 3000 });
  });

  it("reject empty commands and bad timeouts", () => {
    expect(() => bashArgs({ command: "  " })).toThrow(SandboxArgsError);
    expect(() => bashArgs({})).toThrow(SandboxArgsError);
    expect(() => pythonArgs({ code: 42 })).toThrow(SandboxArgsError);
    expect(() => bashArgs({ command: "ls", timeout_seconds: 0 })).toThrow(SandboxArgsError);
    expect(() => bashArgs({ command: "ls", timeout_seconds: "60" })).toThrow(SandboxArgsError);
  });
});

describe("bashCommand", () => {
  it("runs the command with bash, quoted as one argument", () => {
    expect(bashCommand("echo $((1+1)) && [[ -d /workspace ]]")).toBe("bash -c 'echo $((1+1)) && [[ -d /workspace ]]'");
    expect(bashCommand("echo 'hi'")).toBe("bash -c 'echo '\\''hi'\\'''");
  });
});

describe("previewArgs", () => {
  it("previews the first pages by default, at most PREVIEW_MAX_PAGES", () => {
    expect(previewArgs({ path: "/workspace/deck.pptx" })).toEqual({
      path: "/workspace/deck.pptx",
      first: 1,
      last: PREVIEW_MAX_PAGES
    });
    expect(previewArgs({ path: "/workspace/uploads/Report.PDF", first_page: 3, last_page: 100 })).toEqual({
      path: "/workspace/uploads/Report.PDF",
      first: 3,
      last: 3 + PREVIEW_MAX_PAGES - 1
    });
    expect(previewArgs({ path: "/workspace/a.docx", first_page: 2, last_page: 2 })).toMatchObject({ first: 2, last: 2 });
  });

  it("accepts only Office and PDF files under /workspace", () => {
    expect(() => previewArgs({ path: "/etc/passwd.pdf" })).toThrow(SandboxArgsError);
    expect(() => previewArgs({ path: "/workspace/../etc/x.pdf" })).toThrow(SandboxArgsError);
    expect(() => previewArgs({ path: "/workspace/report.html" })).toThrow(SandboxArgsError);
    expect(() => previewArgs({ path: "/workspace/book.xlsx" })).not.toThrow();
  });

  it("rejects bad page ranges", () => {
    expect(() => previewArgs({ path: "/workspace/a.pdf", first_page: 0 })).toThrow(SandboxArgsError);
    expect(() => previewArgs({ path: "/workspace/a.pdf", first_page: 1.5 })).toThrow(SandboxArgsError);
    expect(() => previewArgs({ path: "/workspace/a.pdf", first_page: 4, last_page: 2 })).toThrow(SandboxArgsError);
  });
});

describe("previewCommand", () => {
  it("quotes the path, so a name cannot run anything", () => {
    const command = previewCommand({ path: "/workspace/uploads/it's $(rm -rf x).pptx", first: 1, last: 8 });
    expect(command).toContain(`'/workspace/uploads/it'\\''s $(rm -rf x).pptx'`);
    expect(command).toMatch(/--first 1 --last 8 --scale-to \d+ --max-image-bytes \d+$/);
  });

  it("asks for pages whose base64 fits the per-page cap", () => {
    const bytes = Number(previewCommand({ path: "/workspace/a.pdf", first: 1, last: 1 }).match(/--max-image-bytes (\d+)/)?.[1]);
    expect(Math.ceil(bytes / 3) * 4).toBeLessThanOrEqual(PREVIEW_IMAGE_MAX_CHARS);
  });

  it("shellQuote round-trips through sh quoting rules", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});

describe("capPreviewImages", () => {
  const page = (n: number, chars: number) => ({ page: n, mime: "image/png", data: "x".repeat(chars) });

  it("keeps pages in order until the total cap, and names the rest", () => {
    const { kept, omitted } = capPreviewImages([page(1, 400), page(2, 400), page(3, 400)], { perImage: 500, total: 900 });
    expect(kept.map((p) => p.page)).toEqual([1, 2]);
    expect(omitted).toEqual([{ page: 3, reason: "over the total" }]);
  });

  it("drops a page over the per-page cap but keeps later ones that fit", () => {
    const { kept, omitted } = capPreviewImages([page(1, 600), page(2, 100)], { perImage: 500, total: 900 });
    expect(kept.map((p) => p.page)).toEqual([2]);
    expect(omitted).toEqual([{ page: 1, reason: "too large" }]);
  });

  it("defaults to caps under the 2 MB transcript entry limit", () => {
    expect(PREVIEW_TOTAL_MAX_CHARS).toBeLessThan(2 * 1024 * 1024);
    const eight = Array.from({ length: 8 }, (_, i) => page(i + 1, 300_000));
    const { kept } = capPreviewImages(eight);
    expect(kept.reduce((n, p) => n + p.data.length, 0)).toBeLessThanOrEqual(PREVIEW_TOTAL_MAX_CHARS);
  });
});

describe("sandbox usage", () => {
  const t0 = 1_000_000;

  it("counts a running container from its first command", () => {
    const usage = recordActivity({ seconds: 0 }, t0);
    expect(usageSeconds(usage, t0 + 30_000)).toBe(30);
    const later = recordActivity(usage, t0 + 60_000);
    expect(later.current?.startedAt).toBe(t0);
    expect(recordStop(later, t0 + 60_000 + SANDBOX_IDLE_MS)).toEqual({ seconds: 60 + SANDBOX_IDLE_MS / 1000 });
  });

  it("caps a container it lost track of at the idle timeout, and starts a new one after", () => {
    const usage = recordActivity({ seconds: 10 }, t0);
    const muchLater = t0 + 10 * SANDBOX_IDLE_MS;
    expect(usageSeconds(usage, muchLater)).toBe(10 + SANDBOX_IDLE_MS / 1000);
    const next = recordActivity(usage, muchLater);
    expect(next).toEqual({ seconds: 10 + SANDBOX_IDLE_MS / 1000, current: { startedAt: muchLater, lastActivityAt: muchLater } });
  });

  it("prices an hour of standard-1 at about seven cents", () => {
    expect(SANDBOX_USD_PER_SECOND).toBeCloseTo(0.00002056, 8);
    expect(sandboxCostUsd(3600)).toBeCloseTo(0.074, 3);
  });
});
