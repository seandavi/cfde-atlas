/**
 * The composer's attachments (#91): each picked or dropped file is uploaded at once to
 * /workspace/uploads/ (the server checks type and size again), and the next message names
 * them. Images also go to the model as image content, scaled down to fit the inline caps.
 */
import type { ImageContent } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import { useCallback, useEffect, useState } from "react";
import {
  INLINE_IMAGE_MAX_CHARS,
  INLINE_IMAGES_TOTAL_MAX_CHARS,
  UPLOAD_IMAGE_TYPES,
  UPLOAD_MAX_BYTES,
  uploadPath,
  UploadError
} from "./uploads";

export type Attachment = {
  readonly id: string;
  readonly name: string;
  readonly size: number;
  readonly status: "uploading" | "done" | "error";
  /** Where the server wrote it, once uploaded. */
  readonly path?: string;
  readonly error?: string;
  /** What the model sees, for images that fit the inline caps. */
  readonly image?: ImageContent;
};

/** Anthropic's recommended longest edge; larger images are scaled down before sending. */
const MAX_IMAGE_EDGE = 1568;

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function base64Of(blob: Blob): Promise<string> {
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(",") + 1);
}

/** The image as the model gets it: as is when small enough, else re-encoded as JPEG. */
async function inlineImage(file: File): Promise<ImageContent | undefined> {
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const mimeType = UPLOAD_IMAGE_TYPES[ext];
  if (!mimeType) return undefined;
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return undefined;
  try {
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && (file.size * 4) / 3 < INLINE_IMAGE_MAX_CHARS) {
      return { type: "image", mimeType, data: await base64Of(file) };
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) return undefined;
    context.fillStyle = "#fff"; // JPEG has no transparency
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    if (!jpeg) return undefined;
    const data = await base64Of(jpeg);
    return data.length <= INLINE_IMAGE_MAX_CHARS ? { type: "image", mimeType: "image/jpeg", data } : undefined;
  } finally {
    bitmap.close();
  }
}

async function upload(session: string, file: File): Promise<{ path: string } | { error: string }> {
  const response = await fetch(`/api/sessions/${session}/uploads?name=${encodeURIComponent(file.name)}`, {
    method: "PUT",
    body: file
  });
  const body = (await response.json().catch(() => ({}))) as { path?: string; error?: string };
  if (response.ok && body.path) return { path: body.path };
  return { error: body.error ?? `Upload failed (${response.status})` };
}

/**
 * The message for a prompt and its uploaded files: the prompt, a list of the files, and the
 * images that fit under the total inline cap.
 */
export function messageWithAttachments(prompt: string, attachments: readonly Attachment[]): UserInput {
  const done = attachments.filter((a) => a.status === "done" && a.path);
  if (done.length === 0) return prompt;
  const list = done.map((a) => `- \`${a.path}\` (${formatSize(a.size)})`).join("\n");
  const text = `${prompt ? `${prompt}\n\n` : ""}Uploaded files:\n${list}`;
  const images: ImageContent[] = [];
  let total = 0;
  for (const a of done) {
    if (!a.image || total + a.image.data.length > INLINE_IMAGES_TOTAL_MAX_CHARS) continue;
    total += a.image.data.length;
    images.push(a.image);
  }
  return images.length ? [{ type: "text", text }, ...images] : text;
}

export function useAttachments(session: string) {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  useEffect(() => setAttachments([]), [session]);

  const update = (id: string, change: Partial<Attachment>) =>
    setAttachments((current) => current.map((a) => (a.id === id ? { ...a, ...change } : a)));

  const add = useCallback(
    (files: Iterable<File>) => {
      for (const file of files) {
        const id = crypto.randomUUID();
        let error: string | undefined;
        if (file.size > UPLOAD_MAX_BYTES) error = `Larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB`;
        else if (file.size === 0) error = "Empty file";
        else {
          try {
            uploadPath(file.name);
          } catch (e) {
            error = e instanceof UploadError ? e.message : String(e);
          }
        }
        setAttachments((current) => [
          ...current,
          { id, name: file.name, size: file.size, status: error ? "error" : "uploading", ...(error ? { error } : {}) }
        ]);
        if (error) continue;
        void Promise.all([upload(session, file), inlineImage(file).catch(() => undefined)])
          .then(([result, image]) =>
            update(
              id,
              "path" in result
                ? { status: "done", path: result.path, ...(image ? { image } : {}) }
                : { status: "error", error: result.error }
            )
          )
          .catch((e) => update(id, { status: "error", error: String(e) }));
      }
    },
    [session]
  );

  const remove = useCallback((id: string) => setAttachments((current) => current.filter((a) => a.id !== id)), []);
  const clear = useCallback(() => setAttachments([]), []);

  return {
    attachments,
    add,
    remove,
    clear,
    uploading: attachments.some((a) => a.status === "uploading"),
    ready: attachments.some((a) => a.status === "done")
  };
}
