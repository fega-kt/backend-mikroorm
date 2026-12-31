import { BaseEntity } from "@common/base/base.entity";
import { Entity, Enum, Property, types, Unique } from "@mikro-orm/core";

export enum AppSettingType {
  // ===== SYSTEM =====
  INACTIVE_DAYS_THRESHOLD = "inactive_days_threshold",
  /**
   * @deprecated Không còn dùng (thay bằng INACTIVE_EMAIL_WHITELIST). Giữ lại vì bảng app_settings có thể còn dòng mang key này.
   */
  INACTIVE_EMAIL_ALLOWED_LIST = "inactive_email_allowed_list",
  /** Email (loginName) KHÔNG gửi mail nhắc lâu không hoạt động; trống / chưa cấu hình → gửi cho tất cả */
  INACTIVE_EMAIL_WHITELIST = "inactive_email_whitelist",
  /**
   * Số ngày không hoạt động thì tự khóa tài khoản (ban Supabase + isActive=false, chỉ admin mở lại).
   * 0 / chưa cấu hình → tắt. Phải lớn hơn INACTIVE_DAYS_THRESHOLD (ngưỡng nhắc), nếu không cron khóa bỏ qua.
   */
  INACTIVE_LOCK_DAYS = "inactive_lock_days",
  /** Số ngày giữ event outbox đã đẩy xong; 0 / chưa cấu hình → giữ vĩnh viễn */
  OUTBOX_RETENTION_DAYS = "outbox_retention_days",
  /**
   * Người chưa có workEmail có được nhận mail công việc (phê duyệt, nhắc duyệt…) qua loginName không.
   * - Bật: gửi tới loginName.
   * - Tắt / chưa cấu hình: không gửi cho người đó.
   * Người có workEmail luôn nhận qua workEmail. Mail tài khoản (OTP, mật khẩu) luôn gửi tới loginName, không phụ thuộc setting này.
   */
  WORK_EMAIL_FALLBACK_TO_LOGIN_NAME = "work_email_fallback_to_login_name",
  /**
   * Trình xem PDF (PdfViewerEngine): pdfjs (mặc định khi chưa cấu hình) | onlyoffice (dự phòng khi pdf.js hiển thị sai).
   * Chọn onlyoffice mà chưa cấu hình OnlyOffice thì vẫn dùng pdf.js.
   */
  PDF_VIEWER = "pdf_viewer",

  // ===== UI (client) =====
  CONTENT_FOCUS_OUTLINE_ENABLED = "content_focus_outline_enabled",
}

@Entity({ tableName: "app_settings" })
export class AppSettingEntity extends BaseEntity {
  @Enum(() => AppSettingType)
  @Unique()
  key!: AppSettingType;

  @Property({ type: "any" })
  value!: string | number | boolean | Record<string, unknown> | unknown[];

  @Property({ type: types.text, nullable: true })
  description?: string;
}
