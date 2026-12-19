# Hướng dẫn cấu hình Worker stream tệp (`file-stream`)

Tài liệu cho người cấu hình Cloudflare và server. Làm lần lượt từ trên xuống, mỗi bước có cách kiểm tra.

**Worker này làm gì:** người dùng xem PDF / ảnh / video trong hệ thống sẽ đọc tệp thẳng từ Cloudflare (gần người dùng) thay vì đi vòng qua backend → R2. Backend vẫn kiểm quyền và cấp link; Worker chỉ phục vụ tệp cho link hợp lệ. Word / Excel (OnlyOffice) không đổi.

**An toàn:** chưa đặt env `FILE_STREAM_BASE_URL` ở backend (bước 7) thì người dùng chưa đi qua Worker. Có sự cố thì xóa env đó là quay về như cũ (mục Rollback).

---

## 0. Chuẩn bị

| Cần có | Lấy ở đâu |
|---|---|
| Tài khoản Cloudflare có quyền Workers, R2 và DNS của domain | Người quản trị Cloudflare |
| Tên bucket private | Env `R2_PRIVATE_BUCKET` của backend |
| Secret ký token xem | Env `ONLYOFFICE_JWT_SECRET` của backend (giữ bí mật, không gửi qua chat) |
| Domain frontend | Ví dụ `https://app.<domain>` (đúng scheme, đúng port nếu có, không có `/` cuối) |
| Domain cho Worker | Ví dụ `files.<domain>` — phải thuộc một zone đã có trong cùng account Cloudflare |
| Máy có Node 18+ và pnpm, đã clone repo `backend-mikroorm` (nhánh `main`) | — |

**Kiểm tra bucket cùng account:** Cloudflare Dashboard → **R2** → danh sách bucket phải có bucket private. Nếu bucket nằm ở account khác thì không làm tiếp được (binding R2 chỉ gắn bucket cùng account) — báo lại để đổi phương án.

---

## 1. Sửa cấu hình Worker

Mở `workers/file-stream/wrangler.toml`, sửa 3 chỗ (file này **không chứa secret**, commit lại được):

```toml
name = "file-stream"
main = "src/index.ts"
compatibility_date = "2025-06-01"

routes = [{ pattern = "files.<domain>", custom_domain = true }]   # ← domain cho Worker

[observability]
enabled = true

[[r2_buckets]]
binding = "BUCKET"
bucket_name = "ten-bucket-private"          # ← giá trị R2_PRIVATE_BUCKET

[vars]
ALLOWED_ORIGINS = "https://app.<domain>"    # ← domain frontend; nhiều domain cách nhau dấu phẩy
```

Ghi chú:
- **`routes` phải nằm ở đầu file, trước mọi dòng `[...]`.** Đặt sau `[vars]` thì TOML hiểu `routes` là một biến của `[vars]`: deploy vẫn chạy nhưng Worker không được gắn domain (bước 5.1 báo không kết nối được).
- `ALLOWED_ORIGINS` phải khớp **chính xác** origin trình duyệt gửi: `https://app.example.com` ≠ `https://app.example.com/` ≠ `http://app.example.com`.
- Muốn thử từ máy dev thì thêm origin local, ví dụ `"https://app.<domain>,http://localhost:5173"`.
- `routes` với `custom_domain = true`: Cloudflare tự tạo bản ghi DNS và chứng chỉ. Nếu `files.<domain>` **đã có** bản ghi DNS khác thì xóa bản ghi đó trước, nếu không deploy báo lỗi.

---

## 2. Cài đặt và đăng nhập

Chạy trong thư mục `workers/file-stream`:

```bash
cd workers/file-stream
pnpm install
npx wrangler login        # mở trình duyệt để đăng nhập Cloudflare
npx wrangler whoami       # kiểm tra đúng account
```

Máy không có trình duyệt (server / CI): tạo API token ở Cloudflare Dashboard → **My Profile → API Tokens** → template **Edit Cloudflare Workers**, thêm quyền **Workers R2 Storage: Read** và **Zone DNS: Edit** cho zone của domain, rồi:

```bash
export CLOUDFLARE_API_TOKEN=<token>
export CLOUDFLARE_ACCOUNT_ID=<account id>   # nếu tài khoản có nhiều account
```

---

## 3. Đặt secret

```bash
npx wrangler secret put FILE_VIEW_JWT_SECRET
# dán đúng giá trị ONLYOFFICE_JWT_SECRET của backend, Enter
```

- Lệnh có thể hỏi tạo Worker mới nếu chưa deploy lần nào → chọn **Yes**.
- Không ghi secret vào file, không commit, không gửi qua chat.
- Sai secret thì mọi tệp đều báo `401` (xem mục Xử lý sự cố).

---

## 4. Deploy Worker

```bash
pnpm run deploy
```

Kết quả đúng sẽ liệt kê binding `env.BUCKET (<tên bucket>)`, `env.ALLOWED_ORIGINS`, và domain `files.<domain>`. Lần đầu chờ 1–5 phút để DNS + chứng chỉ của custom domain có hiệu lực.

---

## 5. Kiểm tra Worker (chưa ảnh hưởng người dùng)

**5.1. Worker đang chạy:**

```bash
curl -i https://files.<domain>/stream/abc
```
Đúng: status `401` và nội dung `Invalid or expired link`.

**5.2. CORS cho frontend:**

```bash
curl -i -X OPTIONS https://files.<domain>/stream/abc \
  -H "Origin: https://app.<domain>" \
  -H "Access-Control-Request-Method: GET" \
  -H "Access-Control-Request-Headers: range"
```
Đúng: status `204` và có dòng `access-control-allow-origin: https://app.<domain>`. Không có dòng này → sửa `ALLOWED_ORIGINS` (bước 1) rồi deploy lại.

**5.3. Đọc được tệp thật (kiểm tra bucket + secret):**

1. Đăng nhập hệ thống, mở DevTools → Network, bấm xem một tệp PDF.
2. Tìm request `file-view/<id>` → tab Response → copy giá trị `streamPath`, dạng `/file-view/stream/<token>`; lấy phần `<token>`.
3. Chạy (trong 30 phút, trước khi token hết hạn):
   ```bash
   curl -s -o /dev/null -w "%{http_code} %{size_download}\n" -r 0-1023 https://files.<domain>/stream/<token>
   ```
   Đúng: `206 1024`. Nhận `401` → sai secret; `404` → sai tên bucket.

---

## 6. Theo dõi log Worker (để mở trong lúc bật)

```bash
npx wrangler tail
```
Mỗi request hiện một dòng `stream file=<id> size=… range=… status=206 r2Ms=…`. Hoặc xem ở Dashboard → **Workers & Pages → file-stream → Logs**.

---

## 7. Bật cho người dùng

**Điều kiện:** frontend bản mới (có hỗ trợ URL tuyệt đối) đã deploy.

Thêm env cho backend (app API; đặt cả ở core API cũng không sao) rồi restart:

```env
FILE_STREAM_BASE_URL=https://files.<domain>
```

Không có `/` ở cuối cũng được — backend tự bỏ.

---

## 8. Kiểm tra sau khi bật

| Kiểm tra | Cách làm | Kết quả đúng |
|---|---|---|
| PDF đi qua Worker | DevTools → Network, mở PDF | Request tới `files.<domain>/stream/…`, status `206`; có 1 request `OPTIONS` (preflight) lần đầu |
| PDF hiển thị | Cuộn nhanh tới cuối, nhảy trang, tìm chữ | Không có trang trắng / lỗi |
| Ảnh | Mở ảnh 1–5MB | Hiện đúng |
| Video | Phát, tua tới giữa | Phát tiếp được |
| Word / Excel | Mở bằng OnlyOffice | Vẫn mở được (đi qua backend như cũ) |
| Modal ký số | "Ký và duyệt", đặt vị trí ký | Văn bản hiện, khung ký đúng chỗ |
| Xem lâu | Để PDF mở > 30 phút rồi cuộn tiếp | Tự lấy link mới, tải tiếp được |
| Log | `npx wrangler tail` | Có dòng `stream file=…` |

Ghi số đo (thời gian tới trang 1, ảnh) vào mục 5 của `docs/plan-file-view-performance.md`.

---

## Rollback

Xóa env `FILE_STREAM_BASE_URL` ở backend → restart. Người dùng quay về stream qua backend ngay (link cũ còn trong trình duyệt hết hạn sau tối đa 30 phút, hoặc tải lại trang). Worker để nguyên không ảnh hưởng gì.

---

## Xử lý sự cố

| Triệu chứng | Nguyên nhân thường gặp | Cách xử lý |
|---|---|---|
| Mọi tệp báo `401` | `FILE_VIEW_JWT_SECRET` khác `ONLYOFFICE_JWT_SECRET` | Đặt lại secret (bước 3), không cần deploy lại |
| `404 File not found` | Sai `bucket_name` | Sửa `wrangler.toml`, `pnpm run deploy` |
| PDF không mở, Console báo lỗi CORS | Origin frontend không có trong `ALLOWED_ORIGINS` | Sửa đúng origin (scheme, port, không `/` cuối), deploy lại |
| Ảnh / video hiện nhưng PDF không | Như trên (ảnh / video không cần CORS, PDF thì cần) | Như trên |
| PDF lỗi, URL dạng `https://api…https://files…` | Frontend bản cũ | Deploy frontend mới rồi mới bật env |
| Deploy báo lỗi custom domain | Domain không thuộc zone trong account, hoặc đã có bản ghi DNS trùng | Kiểm tra zone; xóa bản ghi DNS cũ của `files.<domain>` |
| Deploy báo lỗi bucket không tồn tại | Bucket ở account khác / sai tên | Kiểm tra `npx wrangler r2 bucket list` |
| Một số người không mở được | Mạng công ty chặn domain mới | Cho phép `files.<domain>` trên firewall / proxy |

---

## Vận hành về sau

- **Đổi `ONLYOFFICE_JWT_SECRET`** ở backend → phải chạy lại bước 3 với giá trị mới **cùng lúc**, nếu không mọi tệp báo `401`. (Document Server OnlyOffice cũng dùng secret này.)
- **Thêm domain frontend** (staging, domain mới) → thêm vào `ALLOWED_ORIGINS`, deploy lại.
- **Nhiều môi trường** (staging / production): deploy 2 Worker riêng (đổi `name`, `bucket_name`, `routes` trong `wrangler.toml`, hoặc dùng mục `[env.staging]` của wrangler); mỗi môi trường backend trỏ `FILE_STREAM_BASE_URL` tới Worker của mình.
- **Code Worker thay đổi** (khi backend đổi định dạng token): `cd workers/file-stream && pnpm install && pnpm run deploy`.
- **Chi phí**: Workers Free 100.000 request / ngày; vượt thì gói Paid $5 / tháng (10 triệu request). Mỗi lần xem PDF khoảng 5–20 request. Xem mức dùng ở Dashboard → **Workers & Pages → file-stream → Metrics**.
