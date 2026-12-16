import { z } from "zod";
import { placementSchema } from "../approval-task/approval-task.validation";
import { RequestFileCategory } from "../../services/approval-request/request-file.constants";
import { RequestArchiveKind } from "../../services/approval-request/request-files-archive";
import { ApprovalPriority, ApprovalRequestStatus } from "../../entities/approval-request";
import { flowEditsSchema } from "../../services/approval-engine/flow-edits";

const fileIds = z.array(z.string().trim().min(1)).max(50);

/** Ô ký đặt sẵn: tệp gốc của văn bản PDF + bước duyệt (+ suất) + khung chữ ký; thiếu thì tự xếp lúc ký */
const signSlots = z
  .array(
    z.object({
      file: z.string().trim().min(1),
      nodeId: z.string().trim().min(1),
      slot: z.number().int().min(0).default(0),
      placement: placementSchema,
      locked: z.boolean().default(false),
    }),
  )
  .max(200);

/** "Tải về toàn bộ": bản ký số (bản cuối của văn bản) hoặc tệp gốc (văn bản + tài liệu đính kèm) */
export const filesArchiveValidation = z.object({
  kind: z.enum(RequestArchiveKind),
});

export const createApprovalRequestValidation = z.object({
  /** Id do client sinh sẵn: để tệp upload trước khi tạo phiếu nằm đúng thư mục Attachments/{id}/... */
  id: z.uuid().optional(),
  requestType: z.string().trim().min(1, "Request type is required"),
  /** Nhóm tờ trình đã chọn — bắt buộc, loại tờ trình phải thuộc nhóm này */
  category: z.string().trim().min(1, "Category is required"),
  title: z.string().trim().min(1, "Title is required").max(255),
  payload: z.record(z.string(), z.unknown()).default({}),
  priority: z.enum(ApprovalPriority).default(ApprovalPriority.Normal),
  /** Đơn vị trình — phòng của người tạo hoặc phòng cấp trên; bỏ trống → phòng của người tạo */
  department: z.string().trim().min(1).optional(),
  /** Văn bản tờ trình */
  documents: fileIds.default([]),
  /** Tài liệu đính kèm */
  attachments: fileIds.default([]),
  /** Vị trí ký đặt sẵn cho các bước duyệt */
  signSlots: signSlots.default([]),
  /** Người trình sửa luồng duyệt (quy trình phải cho phép) */
  flowEdits: flowEditsSchema.nullable().optional(),
  /** true → tạo xong gửi luôn */
  submit: z.boolean().default(false),
});

export const updateApprovalRequestValidation = z.object({
  title: z.string().trim().min(1).max(255).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  priority: z.enum(ApprovalPriority).optional(),
  department: z.string().trim().min(1).optional(),
  documents: fileIds.optional(),
  attachments: fileIds.optional(),
  /** Có gửi thì thay toàn bộ ô ký đặt sẵn của văn bản đang soạn; không gửi thì giữ nguyên */
  signSlots: signSlots.optional(),
  /** Có gửi thì thay phần sửa luồng (null → bỏ sửa, chạy đúng quy trình); không gửi thì giữ nguyên */
  flowEdits: flowEditsSchema.nullable().optional(),
});

/** Xem trước luồng phê duyệt ở màn tạo tờ trình */
export const previewFlowValidation = z.object({
  requestType: z.string().trim().min(1),
  department: z.string().trim().min(1).optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  /** Phiếu đang sửa (bị trả lại thì xem trước theo đúng phiên bản quy trình đã gắn) */
  request: z.string().trim().min(1).optional(),
  /** Phần sửa luồng đang soạn */
  flowEdits: flowEditsSchema.nullable().optional(),
});

export const approvalRequestFilterValidation = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(ApprovalRequestStatus).optional(),
  /** Nhiều trạng thái, phân tách bằng dấu phẩy (vd: draft,returned) */
  statuses: z
    .string()
    .optional()
    .transform((v) =>
      v
        ? v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined,
    )
    .pipe(z.array(z.enum(ApprovalRequestStatus)).optional()),
  requestTypeId: z.string().trim().optional(),
  requesterId: z.string().trim().optional(),
  search: z.string().trim().optional(),
});

export const cancelApprovalRequestValidation = z.object({
  comment: z.string().trim().max(2000).optional(),
});

export const cloneApprovalRequestValidation = z.object({
  /** Sao chép tài liệu (văn bản + đính kèm) và vị trí ký đặt sẵn; không thì bản nháp mới không có tệp */
  files: z.boolean().default(true),
});

/** Chia sẻ tờ trình (chỉ xem) cho người / nhóm (principal) */
export const shareApprovalRequestValidation = z.object({
  principals: z.array(z.string().trim().min(1)).min(1, "Select at least one recipient").max(50),
  message: z.string().trim().max(1000).optional(),
  sendEmail: z.boolean().default(true),
  sendNotification: z.boolean().default(true),
});

export type CreateApprovalRequestDto = z.infer<typeof createApprovalRequestValidation>;
export type UpdateApprovalRequestDto = z.infer<typeof updateApprovalRequestValidation>;
export type PreviewFlowDto = z.infer<typeof previewFlowValidation>;
export type ShareApprovalRequestDto = z.infer<typeof shareApprovalRequestValidation>;
export type CloneApprovalRequestDto = z.infer<typeof cloneApprovalRequestValidation>;
export type ApprovalRequestFilterDto = z.infer<typeof approvalRequestFilterValidation>;

export const presignRequestFileValidation = z.object({
  category: z.enum(RequestFileCategory),
  filename: z.string().trim().min(1).max(255),
  mimetype: z.string().trim().min(1).max(255),
  size: z.number().int().positive(),
});
export type PresignRequestFileDto = z.infer<typeof presignRequestFileValidation>;

/** Bình luận trong tờ trình; `mentionIds`: người được nhắc (phải là người có mặt trong tờ trình) */
export const createApprovalCommentValidation = z.object({
  content: z.string().trim().min(1, "Content is required").max(2000),
  /** Trả lời một bình luận (phản hồi của phản hồi được gom về bình luận gốc) */
  parentId: z.string().trim().min(1).optional(),
  mentionIds: z.array(z.string().trim().min(1)).max(20).default([]),
});

/** Sửa chỉ đổi nội dung: người được nhắc giữ như lúc viết (không gửi thông báo lại) */
export const updateApprovalCommentValidation = z.object({
  content: z.string().trim().min(1, "Content is required").max(2000),
});

/** Phân trang theo bình luận gốc (kèm toàn bộ phản hồi của chúng); `round`: chỉ lấy một vòng duyệt */
export const approvalCommentFilterValidation = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  round: z.coerce.number().int().min(0).optional(),
});

export type CreateApprovalCommentDto = z.infer<typeof createApprovalCommentValidation>;
export type UpdateApprovalCommentDto = z.infer<typeof updateApprovalCommentValidation>;
export type ApprovalCommentFilterDto = z.infer<typeof approvalCommentFilterValidation>;
