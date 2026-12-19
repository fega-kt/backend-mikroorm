import { signEditorConfig, signFileViewToken } from "@core-service/services/file-view/file-view.token";
import { describe, expect, it } from "vitest";
import { verifyStreamToken } from "./token";

// Token ký bằng đúng hàm của backend: Worker phải đọc được, đổi định dạng token ở backend thì test này báo
const secret = "test-secret";
const native = { fileId: "f1", userId: "u1", audience: "native" as const, key: "Previews/a.pdf", mimetype: "application/pdf", size: 1234 };

describe("verifyStreamToken", () => {
  it("đọc được token xem của backend", async () => {
    const token = await signFileViewToken(secret, native, 60);
    await expect(verifyStreamToken(secret, token)).resolves.toEqual({
      fileId: "f1",
      key: "Previews/a.pdf",
      mimetype: "application/pdf",
      size: 1234,
    });
  });

  it("từ chối sai secret, hết hạn, token sửa payload", async () => {
    const token = await signFileViewToken(secret, native, 60);
    await expect(verifyStreamToken("other", token)).resolves.toBeUndefined();

    const expired = await signFileViewToken(secret, native, -10);
    await expect(verifyStreamToken(secret, expired)).resolves.toBeUndefined();

    const [header, , signature] = token.split(".");
    const forged = Buffer.from(JSON.stringify({ typ: "file-view", aud: "native", fid: "f1", k: "other-key", m: "x", exp: 9e9 })).toString(
      "base64url",
    );
    await expect(verifyStreamToken(secret, `${header}.${forged}.${signature}`)).resolves.toBeUndefined();
    await expect(verifyStreamToken(secret, "not-a-token")).resolves.toBeUndefined();
  });

  it("từ chối token của OnlyOffice, token cũ không mang key, JWT cấu hình Document Server", async () => {
    const office = await signFileViewToken(secret, { ...native, audience: "office" }, 60);
    await expect(verifyStreamToken(secret, office)).resolves.toBeUndefined();

    const legacy = await signFileViewToken(secret, { fileId: "f1", userId: "u1", audience: "native" }, 60);
    await expect(verifyStreamToken(secret, legacy)).resolves.toBeUndefined();

    const config = await signEditorConfig(secret, { document: { key: "x" } });
    await expect(verifyStreamToken(secret, config)).resolves.toBeUndefined();
  });

  it("bản xem cũ chưa có dung lượng: size undefined", async () => {
    const token = await signFileViewToken(secret, { ...native, size: undefined }, 60);
    await expect(verifyStreamToken(secret, token)).resolves.toMatchObject({ key: "Previews/a.pdf", size: undefined });
  });
});
