/**
 * Kiểm token xem tệp do backend cấp (libs/core-service/services/file-view/file-view.token.ts): JWT HS256,
 * typ = "file-view", aud = "native", còn hạn, mang sẵn object cần stream (k = key R2, m = loại nội dung, s = dung lượng).
 * Token dành cho OnlyOffice (aud = "office") không dùng ở đây: Document Server vẫn tải qua backend.
 */

export interface StreamClaims {
  fileId: string
  /** Key object trên bucket private */
  key: string
  mimetype: string
  /** Dung lượng object; token cấp cho bản xem cũ (chưa có preview_size) thì không có */
  size?: number
}

const encoder = new TextEncoder();

function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

function decodeJson(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(new TextDecoder().decode(base64UrlDecode(value)));
  if (!parsed || typeof parsed !== "object")
    throw new Error("Invalid JSON segment");
  return parsed as Record<string, unknown>;
}

/** Token hợp lệ thì trả về object cần stream; sai chữ ký / hết hạn / sai loại / thiếu trường → undefined */
export async function verifyStreamToken(secret: string, token: string, nowSeconds = Date.now() / 1000): Promise<StreamClaims | undefined> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3)
      return undefined;
    const [headerPart, payloadPart, signaturePart] = parts;
    if (decodeJson(headerPart).alg !== "HS256")
      return undefined;

    const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("HMAC", key, base64UrlDecode(signaturePart), encoder.encode(`${headerPart}.${payloadPart}`));
    if (!valid)
      return undefined;

    const payload = decodeJson(payloadPart);
    if (typeof payload.exp !== "number" || payload.exp <= nowSeconds)
      return undefined;
    const audience = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    if (payload.typ !== "file-view" || audience !== "native")
      return undefined;
    if (typeof payload.fid !== "string" || typeof payload.k !== "string" || typeof payload.m !== "string")
      return undefined;
    return {
      fileId: payload.fid,
      key: payload.k,
      mimetype: payload.m,
      size: typeof payload.s === "number" ? payload.s : undefined,
    };
  }
  catch {
    return undefined;
  }
}
