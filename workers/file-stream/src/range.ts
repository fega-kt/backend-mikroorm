/** Đoạn byte cần đọc: offset + length (đúng dạng R2Range của binding) */
export interface ByteRange {
  offset: number
  length: number
}

/**
 * Đọc header Range một đoạn theo dung lượng object:
 * - không có Range, hoặc cú pháp không hỗ trợ (nhiều đoạn, sai cú pháp) → undefined: trả cả object (RFC 9110 cho phép bỏ qua Range);
 * - không đáp ứng được (bắt đầu từ / sau byte cuối, suffix 0) → null: trả 416;
 * - còn lại → đoạn đã kẹp trong object ("bytes=a-b", "bytes=a-", "bytes=-n").
 */
export function resolveRange(header: string | null, size: number): ByteRange | undefined | null {
  if (!header)
    return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === ""))
    return undefined;

  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0 || size === 0)
      return null;
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }

  const start = Number(match[1]);
  // "bytes=9-5": sai cú pháp → bỏ qua Range
  if (match[2] !== "" && Number(match[2]) < start)
    return undefined;
  if (start >= size)
    return null;
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  return { offset: start, length: end - start + 1 };
}
