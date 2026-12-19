import { type ByteRange, resolveRange } from "./range";
import { type StreamClaims, verifyStreamToken } from "./token";

/**
 * Stream tệp private cho trình xem (pdf.js, thẻ img / video / audio) ngay tại PoP Cloudflare gần người dùng,
 * đọc R2 qua binding thay vì đi vòng backend → R2 qua đường quốc tế.
 *
 * Backend vẫn là nơi kiểm quyền: chỉ backend cấp token (GET /file-view/:id), Worker chỉ kiểm chữ ký + hạn của token
 * rồi đọc đúng object ghi trong token. Header trả về giống route stream của backend: chỉ để hiển thị, không cache,
 * không đoán loại nội dung, chặn script nếu bị mở trực tiếp.
 */
export interface Env {
  /** Bucket private (cùng bucket với R2_PRIVATE_BUCKET của backend) */
  BUCKET: R2Bucket;
  /** Cùng giá trị với ONLYOFFICE_JWT_SECRET của backend (secret ký token xem) */
  FILE_VIEW_JWT_SECRET: string;
  /** Origin của frontend được đọc response bằng fetch (pdf.js), cách nhau dấu phẩy, vd "https://app.example.com" */
  ALLOWED_ORIGINS?: string;
}

const STREAM_PATH = /^\/stream\/([^/]+)$/;

function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get("Origin");
  const allowed = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (!origin || !allowed.includes(origin)) return { Vary: "Origin" };
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges",
    Vary: "Origin",
  };
}

function plain(status: number, message: string, headers: Record<string, string>) {
  return new Response(message, { status, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

/** Đọc object (hoặc chỉ metadata khi HEAD) theo đoạn đã tính; null = object không còn */
function read(env: Env, claims: StreamClaims, method: string, range: ByteRange | undefined) {
  return method === "HEAD" ? env.BUCKET.head(claims.key) : env.BUCKET.get(claims.key, range ? { range } : undefined);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const startedAt = Date.now();
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
          "Access-Control-Allow-Headers": "Range",
          "Access-Control-Max-Age": "86400",
        },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") return plain(405, "Method not allowed", { ...cors, Allow: "GET, HEAD, OPTIONS" });

    const token = STREAM_PATH.exec(new URL(request.url).pathname)?.[1];
    if (!token) return plain(404, "Not found", cors);
    // 401: trình xem PDF tự xin token mới rồi tải lại đoạn đó
    const claims = await verifyStreamToken(env.FILE_VIEW_JWT_SECRET, token);
    if (!claims) return plain(401, "Invalid or expired link", cors);

    const rangeHeader = request.headers.get("Range");
    // Token cấp cho bản xem cũ không có dung lượng: hỏi R2 (nội bộ, rất nhanh)
    let size = claims.size;
    if (size === undefined) {
      const head = await env.BUCKET.head(claims.key);
      if (!head) return plain(404, "File not found", cors);
      size = head.size;
    }

    let range = resolveRange(rangeHeader, size);
    if (range === null) return new Response(null, { status: 416, headers: { ...cors, "Content-Range": `bytes */${size}` } });
    let object = await read(env, claims, request.method, range ?? undefined);
    if (!object) return plain(404, "File not found", cors);
    // Object đổi dung lượng sau khi cấp token (vd bản xem được tạo lại): tính lại đoạn theo dung lượng thật
    if (object.size !== size) {
      size = object.size;
      range = resolveRange(rangeHeader, size);
      if (range === null) return new Response(null, { status: 416, headers: { ...cors, "Content-Range": `bytes */${size}` } });
      object = await read(env, claims, request.method, range ?? undefined);
      if (!object) return plain(404, "File not found", cors);
    }

    const headers: Record<string, string> = {
      ...cors,
      "Content-Type": claims.mimetype,
      "Content-Length": String(range ? range.length : size),
      "Accept-Ranges": "bytes",
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    };
    if (range) headers["Content-Range"] = `bytes ${range.offset}-${range.offset + range.length - 1}/${size}`;

    console.log(
      `stream file=${claims.fileId} size=${size} range=${rangeHeader ?? "-"} status=${range ? 206 : 200} r2Ms=${Date.now() - startedAt}`,
    );
    // GET đọc bằng get() nên object có body; HEAD chỉ có metadata
    const body = request.method === "HEAD" ? null : (object as R2ObjectBody).body;
    return new Response(body, { status: range ? 206 : 200, headers });
  },
} satisfies ExportedHandler<Env>;
