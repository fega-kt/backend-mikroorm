import { describe, expect, it } from "vitest";
import { resolveRange } from "./range";

describe("resolveRange", () => {
  it("không có Range hoặc cú pháp không hỗ trợ: trả cả object", () => {
    expect(resolveRange(null, 1000)).toBeUndefined();
    expect(resolveRange("bytes=0-9,20-29", 1000)).toBeUndefined();
    expect(resolveRange("bytes=9-5", 1000)).toBeUndefined();
    expect(resolveRange("items=0-9", 1000)).toBeUndefined();
  });

  it("đoạn a-b, a-, suffix -n, kẹp theo dung lượng", () => {
    expect(resolveRange("bytes=0-262143", 1000)).toEqual({ offset: 0, length: 1000 });
    expect(resolveRange("bytes=100-199", 1000)).toEqual({ offset: 100, length: 100 });
    expect(resolveRange("bytes=900-", 1000)).toEqual({ offset: 900, length: 100 });
    expect(resolveRange("bytes=-100", 1000)).toEqual({ offset: 900, length: 100 });
    expect(resolveRange("bytes=-5000", 1000)).toEqual({ offset: 0, length: 1000 });
  });

  it("không đáp ứng được: 416", () => {
    expect(resolveRange("bytes=1000-", 1000)).toBeNull();
    expect(resolveRange("bytes=-0", 1000)).toBeNull();
    expect(resolveRange("bytes=0-0", 0)).toBeNull();
  });
});
