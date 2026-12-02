import { ATTACHMENT_MAX_BYTES } from "./attachment-contract";
import { bearer, type Env, json, operator } from "./env";
import { toResponse } from "./http";
import { sessionToken } from "./ui";

const roomPath = /^\/c\/(cnv_[a-f0-9]{32})\/attachments$/;
const filePath = /^\/attachments\/(att_[a-f0-9]{32})(\/cancel)?$/;

function invalid(message: string, status: number) {
  return json({ ok: false, error: { code: "invalid", message, retryable: false } }, status);
}

async function fileBody(request: Request, size: number): Promise<ArrayBuffer | null> {
  if (!request.body) return null;
  const bytes = new Uint8Array(size);
  const reader = request.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return offset === size ? bytes.buffer : null;
      if (offset + part.value.length > size) {
        await reader.cancel();
        return null;
      }
      bytes.set(part.value, offset);
      offset += part.value.length;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function handleAttachmentHttp(request: Request, env: Env, url: URL): Promise<Response | null> {
  const room = roomPath.exec(url.pathname);
  const file = filePath.exec(url.pathname);
  if (!room && !file) return null;
  const method = room || file?.[2] ? "POST" : "GET";
  if (request.method !== method) return new Response(null, { status: 405, headers: { Allow: method } });
  const explicitAuth = request.headers.has("Authorization");
  const token = explicitAuth ? bearer(request) : sessionToken(request);
  if (!token) return json({ ok: false, error: { code: "unauthorized", message: "Sign in to access files." } }, 401);
  if (method === "POST" && !explicitAuth && request.headers.get("Origin") !== url.origin) {
    return invalid("Cross-site request refused.", 403);
  }
  const op = operator(env);
  if (room) {
    const length = request.headers.get("Content-Length");
    const size = Number(url.searchParams.get("size") ?? length);
    if (!Number.isSafeInteger(size) || size <= 0 || (length !== null && Number(length) !== size)) return invalid("Provide the file's exact byte size.", 400);
    if (size > ATTACHMENT_MAX_BYTES) return invalid("Files must be 4 MiB or smaller.", 413);
    const name = url.searchParams.get("name") ?? "";
    const mediaType = (request.headers.get("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
    const args = { conversation: room[1], intentKey: url.searchParams.get("intentKey") ?? "", name, mediaType, size };
    const audience = await op.browserConversation(token, room[1]);
    if (!audience.ok) return toResponse(audience);
    const bytes = await fileBody(request, size);
    if (!bytes) return invalid("The file size changed during upload. Select it again.", 400);
    const upload = await op.attachmentUpload(token, args, bytes);
    if (!upload.ok) return toResponse(upload);
    return json({ id: upload.value.id, name, mediaType, size });
  }
  if (file![2]) return toResponse(await op.call(token, "attachment_cancel", { id: file![1] }));
  const download = await op.attachmentDownload(token, file![1]);
  if (!download.ok) return toResponse(download);
  const { bytes, name, mediaType, size } = download.value;
  const preview = url.searchParams.get("preview") === "1" && ["image/png", "image/jpeg"].includes(mediaType);
  const filename = encodeURIComponent(name).replace(/['()*]/g, char => "%" + char.charCodeAt(0).toString(16).toUpperCase());
  return new Response(bytes, { headers: {
    "Content-Type": mediaType, "Content-Length": String(size),
    "Content-Disposition": (preview ? "inline" : "attachment") + "; filename*=UTF-8''" + filename,
    "Cache-Control": "private, no-store", "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
  } });
}
