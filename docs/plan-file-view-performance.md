# Tối ưu tốc độ xem tệp (file preview)

> Nhánh: `perf/file-view-speed` (cả `backend-mikroorm` và `frontend-mikroorm`)
>
> Chú thích trạng thái:
> - 🟢 **Đã làm**: code đã có trên nhánh, đã typecheck / lint / unit test
> - ⚪ **Chưa làm**: việc code còn lại (Claude làm tiếp được)
> - 🧑‍🔧 **Thủ công**: cần người làm (hạ tầng, đo đạc, kiểm thử tay); mỗi mục có hướng dẫn

---

## 1. Luồng hiện tại (trước khi tối ưu)

```
Bấm xem → GET /file-view/:id      auth + 4–6 query DB nối tiếp (attachment → tờ trình → quyền → request_file → app_setting)
        → mở modal → tải chunk pdf.js + worker     (chỉ bắt đầu SAU khi describe xong)
        → Range 0–256KB      ┐
        → Range cuối (xref)  │  mỗi request: Browser → Backend (verify JWT + 1 query DB) → R2 (đường quốc tế) → pipe về
        → Range trang 1…     ┘  nối tiếp nhau
```

## 2. Điểm nghẽn

| # | Điểm nghẽn | Vị trí | Mức |
|---|---|---|---|
| 1 | Mọi byte đi qua backend → R2 bằng đường quốc tế, **~1 Mbps / kết nối**: một đoạn 256KB ≈ 2,1s chỉ riêng truyền | `file-view.controller.ts` `stream`, `UploadService.getObject` | 🔴 |
| 2 | **Request có Range không chia song song** (chỉ đọc cả file mới chia 6 luồng) → mọi Range của pdf.js / video đi 1 kết nối | `UploadService.getObject` (`parallel = !range && …`) | 🔴 |
| 3 | **File < 4MB chỉ có 1 kết nối** (đoạn đầu 4MB = cả file): ảnh 3MB ≈ 24s, docx 3MB cho OnlyOffice ≈ 24s | `R2_PARALLEL_CHUNK_SIZE_MB = 4` | 🔴 |
| 4 | **Ảnh thu nhỏ tranh băng thông với trang 1**: mở ra là ~8–10 thumbnail + 2–3 trang chính cùng xin Range trên 6 kết nối của trình duyệt | `pdf-thumbnails.tsx`, `pdf-view.tsx` | 🟠 |
| 5 | Request nối tiếp: describe → tải pdf.js → đoạn đầu → đoạn cuối (xref) | `file-viewer/index.tsx`, `range-transport.ts` | 🟠 |
| 6 | Mở lại cùng tệp tải lại từ đầu (`no-store` + token mới mỗi lần) | controller | 🟡 |
| 7 | Mỗi request Range query lại `attachments` | `FileViewService.openStream` | 🟡 |

## 3. Kế hoạch & trạng thái

### Giai đoạn 0: Đo hiện trạng

- 🧑‍🔧 **Lấy số đo thật trước khi deploy** (để so sánh trước / sau). Log đã có sẵn:
  - `FileViewController`: `stream file=… size=… range=… done openMs=… firstByteMs=… totalMs=… bytes=… mbps=…`
  - `UploadService`: `getObject key=… parallel=… headersMs=…`

  Cách làm:
  1. Trên server app API, lọc log khoảng 3–7 ngày: `grep "stream file=" app.log > stream-before.log` (hoặc lọc theo `FileViewController` trong hệ thống log đang dùng).
  2. Tính p50 / p95 của `openMs`, `firstByteMs`, `totalMs` và `mbps`, tách riêng request có `range=bytes=…` (pdf.js / video) và `range=-` (OnlyOffice / ảnh).
  3. Lấy p50 của `headersMs` trong `getObject` (độ trễ R2 trả header).
  4. Đo thêm phía người dùng: DevTools → Network, mở 1 PDF ~5MB và 1 ảnh ~3MB, ghi lại thời gian tới lúc thấy trang 1 / ảnh.
  5. Ghi kết quả vào mục 5 của file này. Nếu `mbps` một kết nối thực tế khác xa 1 Mbps thì ước tính ở mục 4 cần tính lại.

### Giai đoạn 1: Tối ưu không đổi hạ tầng

| | Việc | Chi tiết |
|---|---|---|
| 🟢 | **BE: chia song song cả request có Range** | `UploadService.getObject`: Range `bytes=a-b` / `bytes=a-` cũng chia đoạn, tải tối đa `R2_PARALLEL_DOWNLOADS` kết nối rồi ghép đúng thứ tự (`orderedParallelStream`). Range 256KB của pdf.js → 4 × 64KB song song. Range suffix (`bytes=-n`) / nhiều đoạn → giữ cách cũ. |
| 🟢 | **BE: kích thước đoạn thích ứng** | Đoạn = chia đều cho số kết nối, kẹp trong [64KB, `R2_PARALLEL_CHUNK_SIZE_MB`]. Đọc cả object: đoạn đầu 256KB (lấy tổng dung lượng) rồi chia phần còn lại. Ảnh 3MB → 6 × 512KB thay vì 1 × 4MB. Tệp lớn vẫn 4MB / đoạn như cũ. Hàm thuần `parseRangeHeader`, `parallelChunkSize` có unit test. |
| 🟢 | **BE: token stream mang sẵn object cần đọc** | Token xem (`file-view.token.ts`) có thêm `key / mimetype / size` của object được stream (bản xem / bản PDF / tệp gốc), chốt lúc kiểm quyền ở `describe`. `openStream` không còn query DB ở mỗi Range. Token cũ (không có các trường này) vẫn đi đường cũ. |
| 🟢 | **BE: lưu dung lượng bản xem & trả `streamSize`** | Cột mới `attachments.preview_size` (job tạo bản xem ghi; sao chép theo khi chuyển vòng). `describe` / `describePdf` trả thêm `streamSize` = dung lượng chính xác của object được stream. |
| 🟢 | **FE: tải pdf.js song song với describe** | `file-viewer/index.tsx`: bấm xem tệp `.pdf` là gọi `import()` trình xem ngay; `PdfFileView` (đặt vị trí ký) cũng vậy. |
| 🟢 | **FE: tải đoạn đầu + đoạn cuối (xref) cùng lúc** | `range-transport.ts`: khi có `streamSize`, tải đoạn cuối song song với đoạn đầu; pdf.js xin tới thì lấy luôn kết quả đang / đã tải. |
| 🟢 | **FE: ưu tiên trang đang xem** | Lúc mới mở chỉ vẽ trang đang xem; trang lân cận + ảnh thu nhỏ bật sau khi trang đó vẽ xong (dự phòng 4s). Cột thumbnail vẫn giữ chỗ nên không nhảy layout / zoom. |
| 🟢 | **FE: cache các đoạn đã tải trong phiên** | Cache trong bộ nhớ (tối đa 64MB, bỏ cũ nhất), khóa `fileId:view|pdf` + dung lượng + chỉ số đoạn. Chỉ cache khi có `streamSize` (đảm bảo không lẫn byte bản gốc / bản xem). Mở lại tệp vừa xem không tải lại. Đưa cho pdf.js bản sao (pdf.js có thể transfer buffer sang worker). |
| 🧑‍🔧 | **Backfill `preview_size` cho bản xem cũ** (tùy chọn) | Bản xem tạo trước khi có cột thì `streamSize` rỗng → không có tải trước đoạn cuối / cache, vẫn xem bình thường. Muốn có: xem hướng dẫn ở mục 6.2. |
| 🧑‍🔧 | **Deploy & kiểm thử tay** | Xem mục 6.1 và 6.3. |
| 🧑‍🔧 | **Tinh chỉnh env** (tùy chọn) | `R2_PARALLEL_DOWNLOADS` (mặc định 6): nếu log sau deploy cho thấy băng thông còn tăng theo số kết nối thì thử 8–10. Lưu ý mỗi request R2 (Class B) ~$0,36 / triệu. |

### Giai đoạn 2: Stream tại edge bằng Cloudflare Worker (bỏ hẳn đường quốc tế)

| | Việc | Chi tiết |
|---|---|---|
| 🟢 | Viết Worker `file-stream` | `workers/file-stream/` (package riêng, không nằm trong build / Docker của backend). `GET\|HEAD /stream/:token`: kiểm JWT HS256 bằng Web Crypto (`typ=file-view`, `aud=native`, còn hạn, có `k/m`), đọc R2 qua binding theo Range (`bytes=a-b`, `a-`, `-n`; 416 khi vượt), trả 200/206 với header giống route stream của backend (`inline`, `no-store`, `nosniff`, CSP sandbox) + CORS theo `ALLOWED_ORIGINS` (preflight cache 1 ngày). Token bản xem cũ không có dung lượng → hỏi `BUCKET.head`. Object đổi dung lượng sau khi cấp token → tính lại đoạn. Token OnlyOffice (`aud=office`) bị từ chối — Document Server vẫn đi backend. Log mỗi request (`stream file=… range=… r2Ms=…`, xem bằng `pnpm tail` / Dashboard). Unit test `token.spec.ts` (ký bằng đúng hàm của backend → bảo đảm tương thích) và `range.spec.ts`, chạy chung `pnpm test:unit` của backend. Đã typecheck với `@cloudflare/workers-types` và bundle thử (`wrangler deploy --dry-run`, 6KB). |
| 🟢 | BE: trả `streamPath` tuyệt đối tới Worker | Env mới `FILE_STREAM_BASE_URL`: có thì `describe` / `view-pdf` trả `https://<worker>/stream/<token>` cho PDF / ảnh / video / âm thanh; trống thì giữ `/file-view/stream/<token>` của backend (rollback). Route stream của backend giữ nguyên cho OnlyOffice và làm dự phòng. |
| 🟢 | FE: dùng URL tuyệt đối khi `streamPath` đã là URL đầy đủ | `fileViewService.buildStreamUrl` trả nguyên nếu bắt đầu bằng `http(s)://`. Refresh token (401) đi lại `describe` nên tự lấy URL Worker mới. |
| 🧑‍🔧 | Tạo Worker & cấu hình Cloudflare, bật env backend | Xem mục 6.4. |
| ⚪ | (Tùy chọn, sau khi đo) Cache tại edge | Cache API theo `key + range` cho lần xem lại / nhiều người cùng xem một tệp. Chưa làm vì cần cân nhắc: tệp private nằm trong cache của PoP. |

### Giai đoạn 3 (tùy chọn): Word / PowerPoint

| | Việc | Chi tiết |
|---|---|---|
| ⚪ | Chuyển Word / PPT sang PDF ngay sau upload | Dùng lại `OfficeConverter` + hàng đợi như job `pdf-preview`; khi xem thì dùng pdf.js (nhẹ, chạy theo Range) thay vì OnlyOffice. Excel giữ OnlyOffice (cần lưới ô). Cần chốt với nghiệp vụ trước. |

## 4. So sánh trước / sau (ước tính: chưa đo thực tế)

Giả định: backend↔R2 ~1 Mbps / kết nối (theo comment trong code), R2 trả header ~0,4s, người dùng có 20–50 Mbps, PDF scan 5MB / 10 trang.

| Kịch bản | Hiện tại | Sau giai đoạn 1 🟢 | Sau giai đoạn 2 (Worker) |
|---|---|---|---|
| Describe + tải pdf.js | 0,5–1,2s (nối tiếp) | ~0,5s (song song) | ~0,5s |
| Đoạn đầu + xref | ~5s (2 × 2,5s nối tiếp) | ~1s (song song, mỗi đoạn chia 4 luồng) | ~0,25s |
| Trang 1 (bị thumbnail tranh) | 2,5–5s | ~1s (thumbnail chờ) | ~0,25s |
| **PDF: hiện trang 1** | **~8–11s** | **~2,5–3,5s (≈3×)** | **~1–1,3s (≈7–9×)** |
| PDF: mở lại cùng tệp trong phiên | ~8–11s | ~0,5–1s (cache bộ nhớ) | ~0,5s |
| Ảnh 3MB | ~24s (1 luồng) | ~4s (6 × 512KB) | ~0,5–1s |
| Video tua / phát | giật nếu bitrate > 1 Mbps | ~4–6 Mbps | theo băng thông người dùng |
| Word/Excel 3MB (OnlyOffice tải tệp) | ~24s + convert | ~4s + convert | không đổi (OnlyOffice tải từ server) |
| Query DB mỗi Range | 1 | 0 | 0 |
| Băng thông qua backend | 100% | 100% | ~0% (trừ OnlyOffice) |
| Request R2 (Class B) mỗi Range 256KB | 1 | ~4 | 1 |
| Effort | – | ~2 ngày (đã xong code) | ~3 ngày |

## 5. Kết quả đo (điền sau khi đo)

| Chỉ số | Trước | Sau giai đoạn 1 | Sau giai đoạn 2 |
|---|---|---|---|
| `openMs` p50 / p95 (Range) | | | |
| `totalMs` p50 / p95 (Range 256KB) | | | |
| `mbps` p50 (cả object) | | | |
| PDF 5MB: thời gian tới trang 1 (DevTools) | | | |
| Ảnh 3MB: thời gian tải (DevTools) | | | |

## 6. Hướng dẫn phần thủ công

### 6.1 Deploy giai đoạn 1

1. Merge PR backend và frontend (nhánh `perf/file-view-speed`). Thứ tự deploy không quan trọng: FE mới chạy được với BE cũ (thiếu `streamSize` thì bỏ qua tải trước / cache), BE mới chạy được với FE cũ.
2. Deploy backend: cột `attachments.preview_size` được thêm tự động khi khởi động (`updateSchema({ safe: true })`), không cần migration.
3. Deploy **cả worker `core-jobs`** (job tạo bản xem PDF ghi `preview_size`).
4. Token xem cũ (cấp trước deploy) vẫn dùng được đến hết hạn (≤ 30 phút).

### 6.2 Backfill `preview_size` cho bản xem cũ (tùy chọn)

Cho các bản xem cũ chạy lại job tạo bản xem: job tải tệp gốc, ghi đè bản xem cùng key, rồi ghi `preview_size`. Nên chạy giờ thấp điểm, vì mỗi tệp tải về toàn bộ rồi xử lý lần lượt từng tệp.

```sql
-- Xem trước số lượng
SELECT count(*) FROM attachments
WHERE preview_status = 'ready' AND preview_size IS NULL AND deleted IS NOT TRUE;

-- Đưa về pending; lùi updated_at để cron chạy bù (PdfPreviewBackfillService, 10 phút / lần) nhặt ở lượt kế tiếp
UPDATE attachments
SET preview_status = 'pending', preview_attempts = 0, updated_at = now() - interval '1 hour'
WHERE preview_status = 'ready' AND preview_size IS NULL AND deleted IS NOT TRUE;
```

Trong lúc chờ xử lý, trình xem dùng tệp gốc (vẫn xem được, chỉ chậm hơn với PDF bố cục rải rác).

### 6.3 Checklist kiểm thử tay sau deploy

- [ ] PDF nhỏ (< 512KB), PDF lớn (> 20MB), PDF scan nhiều trang: trang 1 hiện, cuộn nhanh tới cuối, nhảy trang, tìm chữ.
- [ ] Mở PDF, đóng, mở lại ngay: lần 2 gần như tức thì (Network tab hầu như không có request Range mới).
- [ ] Ảnh 1–5MB hiển thị đúng; video mp4 phát và tua giữa chừng được.
- [ ] Word / Excel qua OnlyOffice mở được (OnlyOffice tải cả tệp qua route stream).
- [ ] Modal "Ký và duyệt" / đặt vị trí ký trên Word (xem dạng PDF qua `view-pdf`) hiển thị đúng, khung ký đúng chỗ.
- [ ] Để trình xem PDF mở > 30 phút rồi cuộn tiếp: tự xin token mới (401 → refresh) và tải tiếp được.
- [ ] Log backend: `getObject … parallel=6x64KB` cho Range của pdf.js; điền số đo vào mục 5.

### 6.4 Deploy giai đoạn 2 (Worker tại edge)

> Hướng dẫn chi tiết từng bước, kiểm tra và xử lý sự cố: [guide-file-stream-worker.md](guide-file-stream-worker.md)

Code đã có ở `workers/file-stream/`. Cần người có quyền trên account Cloudflare làm các bước sau:

1. **Kiểm tra điều kiện**: bucket private (`R2_PRIVATE_BUCKET` của backend) phải nằm **cùng account** Cloudflare sẽ chạy Worker (binding R2 chỉ gắn được bucket cùng account). Domain dùng cho Worker phải là zone đã thêm vào account đó.
2. **Sửa `workers/file-stream/wrangler.toml`** (commit lại được, không chứa secret):
   - `bucket_name` = tên bucket private (thay `replace-with-private-bucket`);
   - `ALLOWED_ORIGINS` = origin của frontend, ví dụ `"https://app.<domain>"` (nhiều origin cách nhau dấu phẩy; thêm `http://localhost:<port>` nếu muốn thử từ local);
   - bỏ comment dòng `routes` và đặt domain riêng, ví dụ `files.<domain>`.
3. **Đăng nhập và đặt secret** (chạy trong `workers/file-stream`):
   ```bash
   pnpm install
   npx wrangler login
   npx wrangler secret put FILE_VIEW_JWT_SECRET   # dán đúng giá trị ONLYOFFICE_JWT_SECRET của backend
   ```
   Không ghi secret vào file / commit. Secret của backend đổi thì phải đặt lại ở đây, nếu không Worker trả 401 cho mọi tệp.
4. **Deploy Worker**: `pnpm run deploy`. Kiểm tra nhanh: `curl -i https://files.<domain>/stream/abc` phải trả `401 Invalid or expired link`.
5. **Bật ở backend**: đặt env `FILE_STREAM_BASE_URL=https://files.<domain>` cho **app API** (và core API nếu có ngữ cảnh tệp ở core), rồi restart. Không cần deploy lại frontend (frontend mới của nhánh này đã hiểu URL tuyệt đối; phải deploy frontend trước hoặc cùng lúc với bước này).
6. **Kiểm tra**:
   - DevTools → Network: request Range của PDF đi tới `files.<domain>/stream/…`, trả `206`; có một request `OPTIONS` (preflight) cho lần đầu.
   - Ảnh, video (tua giữa chừng), modal ký số hiển thị đúng; OnlyOffice vẫn mở được (vẫn đi backend).
   - `npx wrangler tail` (trong `workers/file-stream`) thấy log `stream file=… status=206 r2Ms=…`.
   - Điền số đo vào cột "Sau giai đoạn 2" ở mục 5.
7. **Rollback**: xóa `FILE_STREAM_BASE_URL` ở backend rồi restart → quay về stream qua backend ngay (Worker để đó không ảnh hưởng).

Chi phí: Workers Free 100k request / ngày; Paid $5 / tháng gồm 10 triệu request. Mỗi lần xem PDF ~5–20 request (+ preflight), video nhiều hơn. R2 không tính phí băng thông ra, mỗi đọc là một thao tác Class B.

## 7. Thay đổi về bảo mật cần biết

- Token xem giờ chứa `key` object R2. Token vẫn được ký nên không sửa được, nhưng phần payload đọc được (base64) và để lộ đường dẫn lưu trữ (`Attachments/{requestId}/round-n/…`). Người xem vốn đã biết tờ trình và tên tệp nên mức lộ thấp.
- Stream không kiểm lại DB ở mỗi Range: tệp bị xóa mềm sau khi đã cấp token thì vẫn xem tiếp được tới khi token hết hạn (≤ 30 phút với PDF/ảnh/video, ≤ 3 phút với OnlyOffice). Quyền vẫn được kiểm đầy đủ lúc cấp token, giống trước.
- Giai đoạn 2: secret ký token xem (`ONLYOFFICE_JWT_SECRET`) có thêm một bản ở Cloudflare (Worker secret, không đọc lại được). Worker chỉ đọc được object ghi trong token hợp lệ, không có quyền ghi / xóa. URL stream lộ domain Worker thay vì domain backend; mô hình "có link + token còn hạn là xem được" không đổi.
- Cache đoạn PDF chỉ nằm trong bộ nhớ tab (mất khi tải lại trang), không ghi xuống đĩa; `Cache-Control: no-store` giữ nguyên.
