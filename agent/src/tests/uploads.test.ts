import { describe, expect, it } from "vitest";
import {
  checkInlineImages,
  checkUpload,
  INLINE_IMAGE_MAX_CHARS,
  UPLOAD_ACCEPT,
  UPLOAD_DIR,
  UPLOAD_MAX_BYTES,
  uploadPath,
  UploadError
} from "../uploads";

const text = (s: string) => new TextEncoder().encode(s);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const PDF = text("%PDF-1.7\n%âãÏÓ\n");
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 20, 0, 0, 0]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

function uploadError(fn: () => unknown): UploadError {
  try {
    fn();
  } catch (error) {
    if (error instanceof UploadError) return error;
    throw error;
  }
  throw new Error("expected an UploadError");
}

describe("uploadPath", () => {
  it("puts a plain name in /workspace/uploads", () => {
    expect(uploadPath("grants.csv")).toBe(`${UPLOAD_DIR}/grants.csv`);
    expect(uploadPath("My Report (v2).PDF")).toBe(`${UPLOAD_DIR}/My Report (v2).pdf`);
  });

  it("keeps only the last path segment, so a name cannot leave /workspace/uploads", () => {
    expect(uploadPath("../../etc/passwd.txt")).toBe(`${UPLOAD_DIR}/passwd.txt`);
    expect(uploadPath("/workspace/.provenance/ledger.json")).toBe(`${UPLOAD_DIR}/ledger.json`);
    expect(uploadPath("..\\..\\windows\\data.csv")).toBe(`${UPLOAD_DIR}/data.csv`);
    expect(uploadPath("C:\\Users\\me\\Desktop\\table.tsv")).toBe(`${UPLOAD_DIR}/table.tsv`);
  });

  it("never makes a hidden file or a path segment of dots", () => {
    expect(uploadPath(".env.txt")).toBe(`${UPLOAD_DIR}/env.txt`);
    expect(uploadPath("...notes.md")).toBe(`${UPLOAD_DIR}/notes.md`);
    expect(uploadError(() => uploadPath("..")).status).toBe(400);
    expect(uploadError(() => uploadPath(".csv")).status).toBe(400);
    expect(uploadError(() => uploadPath("a/..")).status).toBe(400);
  });

  it("replaces characters outside a safe set", () => {
    expect(uploadPath("a;rm -rf $HOME`x`.csv")).toBe(`${UPLOAD_DIR}/a_rm -rf _HOME_x_.csv`);
    expect(uploadPath("a\u0000b.json")).toBe(`${UPLOAD_DIR}/a_b.json`);
    const path = uploadPath(`${"x".repeat(500)}.csv`);
    expect(path).toBe(`${UPLOAD_DIR}/${"x".repeat(100)}.csv`);
    for (const p of [path, uploadPath("../a/../../b.csv")]) {
      expect(p.startsWith(`${UPLOAD_DIR}/`)).toBe(true);
      expect(p.slice(UPLOAD_DIR.length + 1)).not.toMatch(/[/\\]/);
    }
  });

  it("accepts only the allowlisted extensions", () => {
    for (const ext of ["csv", "tsv", "xlsx", "pdf", "docx", "pptx", "png", "jpg", "jpeg", "gif", "webp", "txt", "md", "json"])
      expect(uploadPath(`file.${ext}`)).toBe(`${UPLOAD_DIR}/file.${ext}`);
    for (const name of ["page.html", "image.svg", "run.js", "app.exe", "data.csv.sh", "archive.zip", "README"])
      expect(uploadError(() => uploadPath(name)).status).toBeGreaterThanOrEqual(400);
    expect(uploadError(() => uploadPath("page.html")).status).toBe(415);
    expect(UPLOAD_ACCEPT.split(",")).toContain(".xlsx");
  });
});

describe("checkUpload", () => {
  it("accepts files whose bytes match their extension", () => {
    expect(checkUpload("a.csv", text("id,value\n1,2\n"))).toBe(`${UPLOAD_DIR}/a.csv`);
    expect(checkUpload("a.json", text('{"ok":true}'))).toBe(`${UPLOAD_DIR}/a.json`);
    expect(checkUpload("chart.png", PNG)).toBe(`${UPLOAD_DIR}/chart.png`);
    expect(checkUpload("paper.pdf", PDF)).toBe(`${UPLOAD_DIR}/paper.pdf`);
    expect(checkUpload("book.xlsx", ZIP)).toBe(`${UPLOAD_DIR}/book.xlsx`);
    expect(checkUpload("deck.pptx", ZIP)).toBe(`${UPLOAD_DIR}/deck.pptx`);
    expect(checkUpload("photo.webp", WEBP)).toBe(`${UPLOAD_DIR}/photo.webp`);
    expect(checkUpload("photo.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(`${UPLOAD_DIR}/photo.jpg`);
  });

  it("rejects a renamed binary", () => {
    expect(uploadError(() => checkUpload("table.csv", PNG)).status).toBe(415);
    expect(uploadError(() => checkUpload("table.csv", new Uint8Array([0xc3, 0x28]))).status).toBe(415);
    expect(uploadError(() => checkUpload("paper.pdf", ZIP)).status).toBe(415);
    expect(uploadError(() => checkUpload("book.xlsx", PDF)).status).toBe(415);
    expect(uploadError(() => checkUpload("chart.png", text("<svg/>"))).status).toBe(415);
  });

  it("caps the size at 25 MB and rejects empty files", () => {
    expect(UPLOAD_MAX_BYTES).toBe(25 * 1024 * 1024);
    const atCap = new Uint8Array(UPLOAD_MAX_BYTES).fill(0x61);
    expect(checkUpload("big.txt", atCap)).toBe(`${UPLOAD_DIR}/big.txt`);
    const over = new Uint8Array(UPLOAD_MAX_BYTES + 1).fill(0x61);
    expect(uploadError(() => checkUpload("big.txt", over)).status).toBe(413);
    expect(uploadError(() => checkUpload("empty.csv", new Uint8Array())).status).toBe(400);
  });
});

describe("checkInlineImages", () => {
  it("passes text and allowed images", () => {
    expect(() => checkInlineImages("hello")).not.toThrow();
    expect(() =>
      checkInlineImages([
        { type: "text", text: "see image" } as never,
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
      ])
    ).not.toThrow();
  });

  it("rejects other part types, image types, non-base64 data and oversized images", () => {
    expect(() => checkInlineImages([{ type: "toolCall" }])).toThrow(UploadError);
    expect(() => checkInlineImages([{ type: "image", mimeType: "image/svg+xml", data: "PHN2Zy8+" }])).toThrow(/PNG, JPEG/);
    expect(() => checkInlineImages([{ type: "image", mimeType: "image/png", data: "not base64!" }])).toThrow(/base64/);
    const big = "A".repeat(INLINE_IMAGE_MAX_CHARS + 4);
    expect(() => checkInlineImages([{ type: "image", mimeType: "image/png", data: big }])).toThrow(/too large/);
    const part = { type: "image", mimeType: "image/jpeg", data: "A".repeat(800_000) };
    expect(() => checkInlineImages([part, part])).toThrow(/together/);
  });
});
