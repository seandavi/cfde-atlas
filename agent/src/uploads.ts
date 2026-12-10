/**
 * File uploads (#91): what a user may put in /workspace/uploads/, checked on the server.
 * The composer sends each file to `PUT /api/sessions/:id/uploads?name=…`; the Worker and the
 * Durable Object both run `checkUpload` before anything is written.
 */

export const UPLOAD_DIR = "/workspace/uploads";

/** 25 MB per file. */
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

type UploadKind = "text" | "zip" | "pdf" | "png" | "jpeg" | "gif" | "webp";

/** Allowed extensions, and how each file's bytes are checked. */
const UPLOAD_TYPES: Record<string, UploadKind> = {
  csv: "text",
  tsv: "text",
  txt: "text",
  md: "text",
  json: "text",
  // Office Open XML files are zip archives.
  xlsx: "zip",
  docx: "zip",
  pptx: "zip",
  pdf: "pdf",
  png: "png",
  jpg: "jpeg",
  jpeg: "jpeg",
  gif: "gif",
  webp: "webp"
};

/** Extensions the composer's file picker offers (`accept`), from the same allowlist. */
export const UPLOAD_ACCEPT = Object.keys(UPLOAD_TYPES)
  .map((ext) => `.${ext}`)
  .join(",");

/** Image types the model can see directly, by extension. */
export const UPLOAD_IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp"
};

/**
 * Images that go to the model with a message are kept whole in its transcript entry, in the
 * Durable Object's SQLite. Same per-image cap as the browser tool's screenshots (1e6 base64
 * characters), and a total that keeps one message well under SQLite's 2 MB value limit.
 */
export const INLINE_IMAGE_MAX_CHARS = 1_000_000;
export const INLINE_IMAGES_TOTAL_MAX_CHARS = 1_500_000;

export class UploadError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 413 | 415 = 400
  ) {
    super(message);
  }
}

/**
 * The workspace path an uploaded file name lands at. Only the last path segment is kept
 * (browsers and scripts may send `C:\…` or `../…`), characters outside a safe set become
 * `_`, and leading dots are dropped so an upload is never a hidden file. Throws
 * `UploadError` for a name with nothing left or an extension off the allowlist.
 */
export function uploadPath(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base
    .normalize("NFC")
    .replace(/[^\w.\- ()]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+/, "")
    .trim();
  const dot = clean.lastIndexOf(".");
  const stem = dot > 0 ? clean.slice(0, dot) : "";
  const ext = dot > 0 ? clean.slice(dot + 1).toLowerCase() : "";
  if (!stem || !ext) throw new UploadError(`"${name}" needs a name and a file extension`);
  if (!(ext in UPLOAD_TYPES))
    throw new UploadError(`.${ext} files are not accepted. Allowed: ${UPLOAD_ACCEPT.replaceAll(",", " ")}`, 415);
  return `${UPLOAD_DIR}/${stem.slice(0, 100)}.${ext}`;
}

function startsWith(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  return prefix.every((b, i) => bytes[offset + i] === b);
}

/** Whether the bytes look like the extension says, so a renamed binary is not accepted. */
function matchesKind(kind: UploadKind, bytes: Uint8Array): boolean {
  switch (kind) {
    case "text":
      if (bytes.includes(0)) return false;
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        return true;
      } catch {
        return false;
      }
    case "zip":
      return startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]);
    case "pdf":
      return startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d]); // %PDF-
    case "png":
      return startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "jpeg":
      return startsWith(bytes, [0xff, 0xd8, 0xff]);
    case "gif":
      return startsWith(bytes, [0x47, 0x49, 0x46, 0x38]); // GIF8
    case "webp":
      return startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8);
  }
}

type InputPart = { readonly type: string; readonly mimeType?: string; readonly data?: string };

/**
 * Check the image parts of a submitted message: allowed image types, base64 data, and the
 * size caps above. Text-only input passes. Throws `UploadError`.
 */
export function checkInlineImages(input: string | readonly InputPart[]): void {
  if (typeof input === "string") return;
  let total = 0;
  for (const part of input) {
    if (part.type === "text") continue;
    if (part.type !== "image") throw new UploadError(`Unsupported message part "${part.type}"`);
    if (!Object.values(UPLOAD_IMAGE_TYPES).includes(part.mimeType ?? ""))
      throw new UploadError(`Images must be PNG, JPEG, GIF or WebP, not ${part.mimeType}`, 415);
    const data = part.data ?? "";
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw new UploadError("Image data must be base64");
    if (data.length > INLINE_IMAGE_MAX_CHARS) throw new UploadError("An image in the message is too large", 413);
    total += data.length;
  }
  if (total > INLINE_IMAGES_TOTAL_MAX_CHARS) throw new UploadError("The images in this message are too large together", 413);
}

/**
 * Check one upload: size cap, extension allowlist, file name, and that the bytes match the
 * extension. Returns the workspace path to write; throws `UploadError` otherwise.
 */
export function checkUpload(name: string, bytes: Uint8Array): string {
  if (bytes.byteLength === 0) throw new UploadError(`"${name}" is empty`);
  if (bytes.byteLength > UPLOAD_MAX_BYTES)
    throw new UploadError(`"${name}" is larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`, 413);
  const path = uploadPath(name);
  const ext = path.slice(path.lastIndexOf(".") + 1);
  if (!matchesKind(UPLOAD_TYPES[ext], bytes))
    throw new UploadError(`"${name}" does not look like a .${ext} file`, 415);
  return path;
}
