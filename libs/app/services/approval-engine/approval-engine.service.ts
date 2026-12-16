import { SYSTEM_USER_ID } from "@common/constants/system.constant";
import { NotificationEntity, NotificationType } from "@core-service/entities/notification";
import { PrincipalEntity, PrincipalType } from "@core-service/entities/principal";
import { UserEntity } from "@core-service/entities/user";
import { EntityManager, LockMode, MikroORM } from "@mikro-orm/core";
import { OutboxService } from "@modules/outbox/outbox.service";
import { RABBITMQ_EXCHANGE } from "@modules/rabbitmq/rabbitmq.constants";
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { ApprovalCounterEntity } from "../../entities/approval-counter";
import { ApprovalDelegationMode } from "../../entities/approval-delegation";
import { ApprovalHistoryAction, ApprovalHistoryEntity } from "../../entities/approval-history";
import { ApprovalPriority, ApprovalRequestEntity, ApprovalRequestStatus } from "../../entities/approval-request";
import { ApprovalCommentEntity } from "../../entities/approval-comment";
import { ApprovalShareEntity } from "../../entities/approval-share";
import { ApprovalTaskEntity, ApprovalTaskStatus } from "../../entities/approval-task";
import { ApprovalWorkflowEntity } from "../../entities/approval-workflow";
import { ApprovalWorkflowVersionEntity } from "../../entities/approval-workflow-version";
import { ApprovalEventType, type ApprovalEventMessage } from "./approval-events";
import { ApproverResolver } from "./approver-resolver";
import { requestFilesError, type AttachmentConfig } from "./attachment-config";
import {
  GroupMode,
  isWaitNode,
  NodeType,
  NotifyChannel,
  notifiesRequester,
  OverdueAction,
  ParallelMode,
  workflowDefinitionSchema,
  type NotifyNode,
  type StepNotifyRule,
  type WaitNode,
  type WorkflowDefinition,
} from "./definition.schema";
import { MAX_COMMENT_DEPTH } from "../approval-request/comment-thread";
import { draftRound, loadRequestFiles, markDocumentsForConversion } from "../approval-request/request-files";
import { RequestFileCategory } from "../approval-request/request-file.constants";
import { buildPayloadValidator, type FormSchema } from "./form-schema";
import {
  activeDelegationsFrom,
  buildTaskAccess,
  canActOnTask,
  holderUserId,
  isGroupTask,
  resolveTaskDelegates,
  type TaskAccess,
} from "./task-access";
import { findStartNode, walkFrom } from "./graph-walker";
import { applyFlowEdits, FlowEditError, FlowEditErrorCode, hasFlowEdits, type FlowEdits } from "./flow-edits";

export enum ApprovalAction {
  Approve = "approve",
  Reject = "reject",
  Return = "return",
}

/** Bước đang chờ mà người thao tác được xử lý — chạy trong transaction đã khóa dòng đơn */
export interface ActableStep {
  em: EntityManager;
  request: ApprovalRequestEntity;
  node: WaitNode;
  /** Task người thao tác đang xử lý (song song "tất cả": suất của họ) */
  task: ApprovalTaskEntity;
}

/**
 * Ký số trước khi duyệt (bước bật requireSignature): chạy trong cùng transaction, sau khi đã kiểm quyền,
 * trước khi đóng task. Ném lỗi → không duyệt, không ghi gì. Trả về dữ liệu ghi vào dòng lịch sử "sign".
 */
export type SignHook = (step: ActableStep) => Promise<Record<string, unknown>>;

/** Ngữ cảnh một lần ghi: em của transaction + event chờ publish sau commit */
interface Tx {
  em: EntityManager;
  events: ApprovalEventMessage[];
  /** null → hệ thống (cron) */
  actorId: string | null;
}

export interface SimulateStep {
  nodeId: string;
  name?: string;
  type: NodeType;
  /**
   * Người duyệt theo principal: suất nhóm là một mục nhóm (không bung thành viên), suất người là từng người.
   * user.departmentName in vào khung xem trước chữ ký của bước (dòng "Đơn vị")
   */
  approvers: {
    id: string;
    name: string;
    type: PrincipalType;
    user?: { id: string; fullName: string; avatar?: string; departmentName?: string };
  }[];
  skipped?: boolean;
  error?: string;
  /** Bước bắt buộc ký số (người trình có thể đặt sẵn vị trí ký) */
  requireSignature?: boolean;
}

/** Cấu hình người nhận + kênh dùng chung cho bước Thông báo và thông báo theo sự kiện của bước duyệt */
type NotifyRule = Pick<
  StepNotifyRule,
  "channels" | "notifyRequester" | "notifyNextApprovers" | "recipients" | "emailTemplate" | "message"
> & {
  notifyPreviousApprovers?: boolean;
};

/** Thông báo chờ tới khi biết người duyệt bước kế tiếp mới gửi */
interface PendingNotify {
  node: WaitNode | NotifyNode;
  rule: NotifyRule;
  type: NotificationType;
  event: ApprovalEventType;
  comment?: string;
}

const notifyNodeItem = (node: NotifyNode): PendingNotify => ({
  node,
  rule: { ...node, notifyRequester: notifiesRequester(node) },
  type: NotificationType.APPROVAL_NOTIFY,
  event: ApprovalEventType.Notify,
});

const HOUR_MS = 60 * 60 * 1000;
/** Độ dài tối đa đoạn trích bình luận hiện trong thông báo */
const COMMENT_EXCERPT = 200;
/** Chuyển cấp do quá hạn tối đa: lần 1 lên người kế trên, lần 2 (từ phó phòng) lên trưởng phòng */
const MAX_ESCALATIONS = 2;

/** Chọn ngẫu nhiên một phần tử (chia task nhóm cho một thành viên) */
const pickRandom = <T>(items: T[]) => items[Math.floor(Math.random() * items.length)];
const REF_TYPE = "approval_requests";

/**
 * Approval engine: diễn giải graph quy trình. Mọi thao tác ghi chạy trong một transaction và khóa dòng đơn
 * bằng PESSIMISTIC_WRITE để hai lượt duyệt cùng lúc chỉ ghi một lần. Singleton (không phụ thuộc request)
 * để app và app-jobs (cron SLA) dùng chung.
 */
@Injectable()
export class ApprovalEngineService {
  constructor(
    private readonly orm: MikroORM,
    private readonly outbox: OutboxService,
  ) {}

  /* ================= PUBLIC API ================= */

  /** Gửi đơn (lần đầu hoặc gửi lại sau khi bị trả lại) */
  async submit(requestId: string, actorId: string) {
    return this.run(actorId, async (tx) => {
      const request = await this.lockRequest(tx, requestId);
      if (request.requester.id !== actorId) throw new ForbiddenException("Only the requester can submit this request");
      if (![ApprovalRequestStatus.Draft, ApprovalRequestStatus.Returned].includes(request.status)) {
        throw new ConflictException("Request has already been submitted");
      }

      // Không kiểm tra trạng thái / xóa của loại tờ trình lúc gửi: loại có thể bị sửa hoặc xóa sau khi tạo phiếu,
      // phiếu vẫn gửi và chạy theo thông tin chụp lúc tạo (chỉ lúc TẠO phiếu mới bắt buộc loại còn xuất bản)
      // Kiểm tra theo form và cấu hình tệp gắn lúc tạo phiếu, không phải bản hiện hành của loại
      await tx.em.populate(request, ["formVersion", "requestTypeVersion"]);
      request.payload = this.validatePayload(request.formVersion.formSchema, request.payload);
      await this.validateFiles(tx.em, request, request.requestTypeVersion.attachmentConfig);

      const resubmit = request.status === ApprovalRequestStatus.Returned;
      if (!resubmit || !request.workflowVersion) {
        request.workflowVersion = await this.pickWorkflowVersion(tx.em, request.requestType.id, request.department.id);
      }
      // Luồng người trình đã sửa: ghi cứng luồng thực chạy của lượt này (null → chạy đúng phiên bản quy trình)
      request.flowDefinition = hasFlowEdits(request.flowEdits)
        ? await this.applyRequestFlowEdits(tx.em, request.workflowVersion.id, request.flowEdits)
        : null;
      if (!request.code) request.code = await this.nextCode(tx.em, request.requestTypeVersion.prefix);

      request.round += 1;
      request.status = ApprovalRequestStatus.Pending;
      request.submittedAt = new Date();
      // Bộ tệp đang soạn (vòng round + 1) giờ chính là bộ tệp của vòng vừa gửi — không sửa được nữa
      request.closedAt = undefined;
      request.currentNodeIds = [];

      const definition = await this.loadDefinition(tx.em, request);
      const start = findStartNode(definition);
      request.visitedNodeIds = [start.id];

      this.history(tx, request, resubmit ? ApprovalHistoryAction.Resubmit : ApprovalHistoryAction.Submit);
      this.event(tx, request, ApprovalEventType.Submitted, [], {});
      await this.advance(tx, request, definition, start.id);
      return request;
    });
  }

  /** Duyệt / từ chối / trả lại. `taskId` chỉ dùng cho hệ thống (tự động duyệt khi quá hạn) */
  /**
   * Duyệt / từ chối / trả lại. `taskId` chỉ dùng cho hệ thống (tự động duyệt khi quá hạn).
   * Bước bắt buộc ký số: duyệt phải đi kèm `sign` (nút "Ký và duyệt"), duyệt thường / duyệt hàng loạt bị chặn.
   */
  async act(
    requestId: string,
    action: ApprovalAction,
    opts: {
      actorId: string | null;
      comment?: string;
      taskId?: string;
      sign?: SignHook;
      /** Trả lại: chạy trong cùng transaction sau khi đơn chuyển sang "bị trả lại" (vd sao chép tệp sang vòng sau) */
      onReturn?: (step: ActableStep) => Promise<void>;
    },
  ) {
    return this.run(opts.actorId, async (tx) => {
      const { request, definition, pending, access, eligible, node } = await this.actableStep(tx, requestId, opts.taskId);
      // Song song "tất cả": một lần bấm tính cho MỘT suất (ưu tiên suất mình giữ, rồi suất nhóm, rồi suất xử lý thay).
      // Bước khác: xử lý xong là xong cả bước.
      const isAllParallel = node.type === NodeType.Parallel && node.mode === ParallelMode.All;
      const pick = eligible.find((t) => holderUserId(t) === opts.actorId) ?? eligible.find((t) => isGroupTask(t)) ?? eligible[0];
      const mine = isAllParallel ? eligible.filter((t) => t === pick || (pick.slot != null && t.slot === pick.slot)) : eligible;
      // Xử lý thay: ghi người được thay để lịch sử hiện "B duyệt thay A"
      const holder = holderUserId(pick);
      const onBehalfOf = opts.actorId && holder && holder !== opts.actorId ? holder : undefined;
      const actData = onBehalfOf ? { onBehalfOf } : undefined;
      const comment = opts.comment?.trim() || undefined;
      const now = new Date();
      const actedBy = opts.actorId ? tx.em.getReference(UserEntity, opts.actorId) : undefined;
      const others = pending.filter((t) => !mine.includes(t));

      const close = (status: ApprovalTaskStatus) => {
        for (const task of mine) Object.assign(task, { status, actedBy, actedAt: now, comment });
      };
      const skip = (task: ApprovalTaskEntity) => Object.assign(task, { status: ApprovalTaskStatus.Skipped, actedAt: now });
      const skipOthers = () => {
        for (const task of others) if (task.status === ApprovalTaskStatus.Pending) skip(task);
      };

      if (action === ApprovalAction.Approve) {
        if (node.options.requireSignature && !opts.taskId) {
          if (!opts.sign) throw new BadRequestException("This step requires a digital signature");
          const signed = await opts.sign({ em: tx.em, request, node, task: pick });
          this.history(tx, request, ApprovalHistoryAction.Sign, { node, data: { ...signed, ...actData } });
        }
        close(ApprovalTaskStatus.Approved);
        this.history(tx, request, opts.taskId ? ApprovalHistoryAction.AutoApprove : ApprovalHistoryAction.Approve, {
          node,
          comment,
          data: actData,
        });
        if (isAllParallel) {
          // Suất khác mà người bấm là người DUY NHẤT xử lý được (vd: nhóm chỉ có mình họ) → duyệt kèm luôn
          if (opts.actorId) {
            for (const task of await this.soleApproverTasks(
              tx.em,
              eligible.filter((t) => !mine.includes(t)),
              opts.actorId,
              access,
            )) {
              Object.assign(task, { status: ApprovalTaskStatus.Approved, actedBy, actedAt: now, comment });
              this.history(tx, request, ApprovalHistoryAction.AutoApprove, { node, data: { reason: "same_approver" } });
            }
          }
          // Dữ liệu cũ (nhóm sinh mỗi thành viên một task cùng suất): suất vừa đủ → các task còn lại cùng suất bỏ qua
          const doneSlots = new Set(mine.map((t) => t.slot).filter((slot) => slot != null));
          for (const task of others) {
            if (task.status === ApprovalTaskStatus.Pending && task.slot != null && doneSlots.has(task.slot)) skip(task);
          }
          if (others.some((t) => t.status === ApprovalTaskStatus.Pending)) return request;
        }
        skipOthers();
        const rule = node.notifications.approved;
        const stepNotify: PendingNotify[] = rule?.enabled
          ? [{ node, rule, type: NotificationType.APPROVAL_STEP_APPROVED, event: ApprovalEventType.StepApproved, comment }]
          : [];
        await this.advance(tx, request, definition, node.id, stepNotify);
        return request;
      }

      if (action === ApprovalAction.Reject) {
        if (node.options.requireRejectReason && !comment) throw new BadRequestException("A reason is required to reject");
        close(ApprovalTaskStatus.Rejected);
        skipOthers();
        this.finish(request, ApprovalRequestStatus.Rejected);
        // Hệ thống từ chối do quá hạn (gọi kèm taskId, không có người thực hiện) → dòng lịch sử riêng như tự động duyệt
        this.history(tx, request, opts.taskId ? ApprovalHistoryAction.AutoReject : ApprovalHistoryAction.Reject, {
          node,
          comment,
          data: actData,
        });
        await this.stepEventNotify(tx, request, node, "rejected", comment);
        return request;
      }

      if (!node.options.allowReturn) throw new BadRequestException("This step does not allow returning the request");
      if (!comment) throw new BadRequestException("A comment is required to return the request");
      close(ApprovalTaskStatus.Returned);
      skipOthers();
      request.status = ApprovalRequestStatus.Returned;
      request.currentNodeIds = [];
      await opts.onReturn?.({ em: tx.em, request, node, task: pick });
      this.history(tx, request, ApprovalHistoryAction.Return, { node, comment, data: actData });
      await this.stepEventNotify(tx, request, node, "returned", comment);
      return request;
    });
  }

  /**
   * Chạy `fn` trên bước đang chờ mà người dùng được xử lý (cùng khóa dòng đơn như khi duyệt) — dùng để chuẩn bị ký:
   * chuyển văn bản sang PDF trước khi người duyệt chọn vị trí chữ ký.
   */
  async withActableStep<T>(requestId: string, actorId: string, fn: (step: ActableStep) => Promise<T>): Promise<T> {
    return this.run(actorId, async (tx) => {
      const { request, node, eligible } = await this.actableStep(tx, requestId);
      const task = eligible.find((t) => holderUserId(t) === actorId) ?? eligible[0];
      return fn({ em: tx.em, request, node, task });
    });
  }

  /** Người tạo hủy đơn: bản nháp / bị trả lại, hoặc đang chờ nhưng chưa có bước nào trong lượt này được duyệt */
  async cancel(requestId: string, actorId: string, comment?: string) {
    return this.run(actorId, async (tx) => {
      const request = await this.lockRequest(tx, requestId);
      if (request.requester.id !== actorId) throw new ForbiddenException("Only the requester can cancel this request");
      const cancellable = [ApprovalRequestStatus.Draft, ApprovalRequestStatus.Returned, ApprovalRequestStatus.Pending];
      if (!cancellable.includes(request.status)) throw new ConflictException("Request can no longer be cancelled");

      let pending: ApprovalTaskEntity[] = [];
      if (request.status === ApprovalRequestStatus.Pending) {
        const tasks = await tx.em.find(ApprovalTaskEntity, { request: request.id, round: request.round }, { populate: ["approver"] });
        if (tasks.some((t) => t.status === ApprovalTaskStatus.Approved)) {
          throw new ConflictException("Request cannot be cancelled after a step has been approved");
        }
        pending = tasks.filter((t) => t.status === ApprovalTaskStatus.Pending);
        for (const task of pending) Object.assign(task, { status: ApprovalTaskStatus.Skipped, actedAt: new Date() });
      }

      this.finish(request, ApprovalRequestStatus.Cancelled);
      this.history(tx, request, ApprovalHistoryAction.Cancel, { comment: comment?.trim() || undefined });
      await this.notify(
        tx,
        request,
        pending.flatMap((t) => (holderUserId(t) ? [holderUserId(t)] : [])),
        NotificationType.APPROVAL_CANCELLED,
        ApprovalEventType.Cancelled,
        { comment },
      );
      return request;
    });
  }

  /**
   * Chia sẻ tờ trình (chỉ xem) cho người / nhóm: ghi lịch sử, thông báo trong ứng dụng và email (cùng outbox với các event khác).
   * Quyền chia sẻ do caller kiểm tra; ở đây chỉ chặn bản nháp và người nhận không hợp lệ. Principal đã được chia sẻ thì bỏ qua.
   */
  async share(requestId: string, actorId: string, input: { principalIds: string[]; message?: string; inApp: boolean; email: boolean }) {
    return this.run(actorId, async (tx) => {
      const request = await this.lockRequest(tx, requestId);
      if (request.status === ApprovalRequestStatus.Draft) throw new ConflictException("Draft requests cannot be shared");

      const ids = [...new Set(input.principalIds)];
      const principals = await tx.em.find(PrincipalEntity, { id: { $in: ids }, deleted: { $ne: true } }, { populate: ["user", "group"] });
      if (principals.length !== ids.length) throw new BadRequestException("Some recipients are invalid");

      const existing = await tx.em.find(
        ApprovalShareEntity,
        { request: requestId, principal: { $in: ids }, deleted: { $ne: true } },
        { fields: ["principal"] },
      );
      const shared = new Set(existing.map((row) => row.principal.id));
      const fresh = principals.filter((p) => !shared.has(p.id));
      if (!fresh.length) return { shared: 0 };

      const message = input.message?.trim() || undefined;
      for (const principal of fresh) {
        tx.em.create(ApprovalShareEntity, { request, principal, message, ...this.audit(tx) });
      }
      this.history(tx, request, ApprovalHistoryAction.Share, {
        comment: message,
        data: { principals: fresh.map((p) => ({ id: p.id, name: p.user?.fullName ?? p.name })) },
      });

      // Người dùng nhận trực tiếp, hoặc các thành viên đang hoạt động của nhóm
      const resolver = new ApproverResolver(tx.em);
      const recipients = (await Promise.all(fresh.map((p) => (p.user ? [p.user.id] : resolver.groupMembers(p.id))))).flat();
      await this.notify(tx, request, recipients, NotificationType.APPROVAL_SHARED, ApprovalEventType.Shared, {
        message,
        inApp: input.inApp,
        email: input.email,
      });
      return { shared: fresh.length };
    });
  }

  /** Thu hồi một lượt chia sẻ; người nhận không xem được tờ trình nữa (trừ khi còn lý do khác: người tạo, người duyệt, nhóm khác...) */
  async unshare(requestId: string, shareId: string, actorId: string) {
    return this.run(actorId, async (tx) => {
      const request = await this.lockRequest(tx, requestId);
      const share = await tx.em.findOne(
        ApprovalShareEntity,
        { id: shareId, request: requestId, deleted: { $ne: true } },
        { populate: ["principal", "principal.user"] },
      );
      if (!share) throw new NotFoundException("Share not found");
      this.history(tx, request, ApprovalHistoryAction.Unshare, {
        data: { principals: [{ id: share.principal.id, name: share.principal.user?.fullName ?? share.principal.name }] },
      });
      // Xóa mềm: giữ dấu vết ai chia sẻ cho ai, lúc nào
      Object.assign(share, { deleted: true, updatedBy: this.audit(tx).updatedBy });
    });
  }

  /**
   * Thêm bình luận: ghi bình luận + thông báo trong cùng transaction. Không khóa dòng đơn — bình luận không đổi trạng thái đơn
   * và không nên phải chờ một bước duyệt / ký số đang giữ khóa. Quyền viết và việc người được nhắc có mặt trong đơn do caller kiểm tra.
   * Người được nhắc nhận thông báo + email; người trình, người đang giữ task và tác giả bình luận được trả lời chỉ nhận thông báo trong ứng dụng.
   */
  async addComment(requestId: string, actorId: string, input: { content: string; parentId?: string; mentionIds: string[] }) {
    return this.run(actorId, async (tx) => {
      const request = await tx.em.findOne(ApprovalRequestEntity, { id: requestId, deleted: { $ne: true } });
      if (!request) throw new NotFoundException("Request not found");
      if (request.status === ApprovalRequestStatus.Draft) throw new ConflictException("Draft requests cannot be commented on");
      await tx.em.populate(request, ["requestTypeVersion"]);

      // Bình luận được trả lời là cha trực tiếp (cây nhiều cấp); không trả lời được bình luận đã xóa
      let replied: ApprovalCommentEntity | undefined;
      if (input.parentId) {
        replied =
          (await tx.em.findOne(ApprovalCommentEntity, { id: input.parentId, request: requestId, deleted: { $ne: true } })) ?? undefined;
        if (!replied) throw new NotFoundException("Comment not found");
        // Cấp của bình luận được trả lời = số cha phía trên + 1; ở cấp tối đa thì không trả lời tiếp
        let level = 1;
        for (let cursor = replied; cursor.parent; level++) cursor = await tx.em.findOneOrFail(ApprovalCommentEntity, cursor.parent.id);
        if (level >= MAX_COMMENT_DEPTH) throw new BadRequestException("This comment cannot be replied to any further");
      }

      const mentions = [...new Set(input.mentionIds)];
      const comment = tx.em.create(ApprovalCommentEntity, {
        request,
        round: request.round,
        parent: replied,
        content: input.content,
        ...this.audit(tx),
      });
      comment.mentions.set(mentions.map((id) => tx.em.getReference(UserEntity, id)));

      const holders = (
        await tx.em.find(
          ApprovalTaskEntity,
          { request: requestId, round: request.round, status: ApprovalTaskStatus.Pending },
          { populate: ["approver"] },
        )
      ).map((t) => holderUserId(t));
      const watchers = [request.requester.id, replied?.createdBy.id, ...holders].filter(
        (id): id is string => !!id && !mentions.includes(id),
      );
      const excerpt = input.content.length > COMMENT_EXCERPT ? `${input.content.slice(0, COMMENT_EXCERPT)}…` : input.content;
      if (mentions.length) {
        const mentioned = await tx.em.find(UserEntity, { id: { $in: mentions } }, { fields: ["id", "fullName"] });
        await this.notify(tx, request, mentions, NotificationType.APPROVAL_COMMENTED, ApprovalEventType.Commented, {
          message: excerpt,
          comment: input.content,
          mentionNames: mentioned.map((u) => u.fullName),
        });
      }
      await this.notify(tx, request, watchers, NotificationType.APPROVAL_COMMENTED, ApprovalEventType.Commented, {
        message: excerpt,
        email: false,
      });
      return comment;
    });
  }

  /** Admin gán lại người duyệt của task đang chờ */
  async reassign(taskId: string, toUserId: string, actorId: string, comment?: string) {
    return this.run(actorId, async (tx) => {
      const task = await tx.em.findOne(ApprovalTaskEntity, { id: taskId }, { populate: ["approver"] });
      if (!task) throw new NotFoundException("Task not found");
      const request = await this.lockRequest(tx, task.request.id);
      if (task.status !== ApprovalTaskStatus.Pending) throw new ConflictException("Task is no longer pending");
      const target = await tx.em.findOne(UserEntity, { id: toUserId, isActive: true, deleted: { $ne: true } });
      if (!target) throw new BadRequestException("User is not active");

      const fromId = holderUserId(task) ?? task.approver.id;
      await this.handOver(tx, request, task, toUserId);
      this.history(tx, request, ApprovalHistoryAction.Delegate, {
        nodeId: task.nodeId,
        nodeName: task.nodeName,
        comment,
        data: { from: fromId, to: toUserId, reason: "reassign" },
      });
      await this.notify(tx, request, [toUserId], NotificationType.APPROVAL_PENDING, ApprovalEventType.StepPending, {
        nodeName: task.nodeName,
      });
      return task;
    });
  }

  /**
   * Cron: sửa task nhóm không còn người xử lý hợp lệ.
   * - "Chia cho một người": người được chia rời nhóm / bị khóa → chia lại ngẫu nhiên trong thành viên hiện tại.
   * - Nhóm không còn ai (cả hai chế độ) → bỏ suất để đơn không bị treo.
   * Trả về số task đã sửa.
   */
  async repairGroupTasks(limit = 500) {
    const em = this.orm.em.fork();
    const tasks = await em.find(
      ApprovalTaskEntity,
      {
        status: ApprovalTaskStatus.Pending,
        request: { status: ApprovalRequestStatus.Pending, deleted: { $ne: true } },
        $or: [{ assignedFromGroup: true }, { approver: { user: null } }],
      },
      { populate: ["approver", "request"], limit },
    );
    const resolver = new ApproverResolver(em);
    const membersOf = new Map<string, string[]>();
    let changed = 0;
    for (const task of tasks) {
      const groupId = task.assignedFromGroup ? task.originApprover.id : task.approver.id;
      if (!membersOf.has(groupId)) membersOf.set(groupId, await resolver.groupMembers(groupId));
      const members = membersOf.get(groupId).filter((id) => id !== task.request.requester.id);
      const holder = holderUserId(task);
      const healthy = task.assignedFromGroup ? !!holder && members.includes(holder) : members.length > 0;
      if (!healthy && (await this.repairGroupTask(task.id)) !== "none") changed++;
    }
    return changed;
  }

  /** Sửa một task nhóm (xem repairGroupTasks) — kiểm tra lại trong transaction sau khi khóa đơn */
  async repairGroupTask(taskId: string): Promise<"reassigned" | "skipped" | "none"> {
    return this.run(null, async (tx) => {
      const found = await tx.em.findOne(ApprovalTaskEntity, { id: taskId }, { fields: ["id", "request"] });
      if (!found) return "none" as const;
      const request = await this.lockRequest(tx, found.request.id);
      const task = await tx.em.findOneOrFail(ApprovalTaskEntity, { id: taskId }, { populate: ["approver"], refresh: true });
      const current =
        request.status === ApprovalRequestStatus.Pending &&
        task.status === ApprovalTaskStatus.Pending &&
        task.round === request.round &&
        request.currentNodeIds.includes(task.nodeId);
      const holder = holderUserId(task);
      // Task đã được gán lại / chuyển cấp cho một người cụ thể thì không còn là task nhóm
      if (!current || (!task.assignedFromGroup && holder)) return "none" as const;

      const groupId = task.assignedFromGroup ? task.originApprover.id : task.approver.id;
      const members = await new ApproverResolver(tx.em).groupMembers(groupId);
      if (task.assignedFromGroup ? !!holder && members.includes(holder) : members.length > 0) return "none" as const;

      const definition = await this.loadDefinition(tx.em, request);
      const node = definition.nodes.find((n) => n.id === task.nodeId) as WaitNode;
      if (task.assignedFromGroup && members.length) {
        const next = pickRandom(members);
        await this.handOver(tx, request, task, next, { assigned: true });
        this.history(tx, request, ApprovalHistoryAction.Delegate, { node, data: { from: holder, to: next, reason: "regroup" } });
        await this.notify(tx, request, [next], NotificationType.APPROVAL_PENDING, ApprovalEventType.StepPending, { node });
        return "reassigned" as const;
      }

      // Nhóm không còn ai → bỏ suất; bước không còn task chờ thì đi tiếp
      Object.assign(task, { status: ApprovalTaskStatus.Skipped, actedAt: new Date() });
      this.history(tx, request, ApprovalHistoryAction.Skip, { node, data: { reason: "no_member" } });
      const remaining = await tx.em.count(ApprovalTaskEntity, {
        request: request.id,
        round: request.round,
        nodeId: task.nodeId,
        status: ApprovalTaskStatus.Pending,
        id: { $ne: task.id },
      });
      if (!remaining) await this.advance(tx, request, definition, node.id);
      return "skipped" as const;
    });
  }

  /** Cron SLA: xử lý một task quá hạn theo cấu hình onOverdue của bước */
  async handleOverdue(taskId: string): Promise<"reminded" | "escalated" | "auto_approved" | "auto_rejected" | "none"> {
    const outcome = await this.run(null, async (tx) => {
      const task = await tx.em.findOne(ApprovalTaskEntity, { id: taskId }, { populate: ["approver"] });
      if (task?.status !== ApprovalTaskStatus.Pending) return "none" as const;
      const request = await this.lockRequest(tx, task.request.id);
      if (request.status !== ApprovalRequestStatus.Pending || !request.currentNodeIds.includes(task.nodeId)) return "none" as const;

      const definition = await this.loadDefinition(tx.em, request);
      const node = definition.nodes.find((n) => n.id === task.nodeId) as WaitNode | undefined;
      if (!node) return "none" as const;
      const slaMs = this.effectiveSlaHours(request, node.slaHours ?? 24) * HOUR_MS;
      const now = Date.now();

      // Bước bắt buộc ký số: hệ thống không ký thay được → không tự duyệt, chỉ nhắc như bình thường
      if (node.onOverdue === OverdueAction.AutoApprove && !node.options.requireSignature) return "auto_approve" as const;
      // Tự động từ chối: nhắc trước (nhánh nhắc bên dưới), đã nhắc mà vẫn trễ thêm một chu kỳ SLA thì từ chối
      if (node.onOverdue === OverdueAction.AutoReject && task.remindedAt && now >= task.dueAt.getTime() + slaMs) {
        return "auto_reject" as const;
      }
      const remindDue = !task.remindedAt || now - task.remindedAt.getTime() >= slaMs;
      const holder = holderUserId(task);

      // Task của cả nhóm: chỉ nhắc nhóm trong ứng dụng, không chuyển cấp (nhóm không có cấp trên)
      if (!holder) {
        if (!remindDue) return "none" as const;
        task.remindedAt = new Date(now);
        this.history(tx, request, ApprovalHistoryAction.Remind, { node, data: { group: task.approver.id } });
        const members = await new ApproverResolver(tx.em).groupMembers(task.approver.id);
        await this.notify(
          tx,
          request,
          members.filter((id) => id !== request.requester.id),
          NotificationType.APPROVAL_REMINDER,
          ApprovalEventType.Reminder,
          { node, email: false },
        );
        return "reminded" as const;
      }

      // Chuyển cấp tối đa 2 lần, lần nào cũng nhắc trước rồi quá thêm một chu kỳ SLA mới chuyển:
      // lần 1 → người kế trên gần nhất (nhân viên → phó phòng / trưởng phòng; phó phòng → trưởng phòng; trưởng phòng → phòng trên);
      // lần 2 → chỉ khi người đang giữ là phó phòng: lên trưởng phòng của chính phòng đó. Không ai phù hợp → chỉ nhắc.
      const wantsEscalation = node.onOverdue === OverdueAction.RemindThenEscalate && task.remindedAt && now >= task.dueAt.getTime() + slaMs;
      const escalations = wantsEscalation ? await this.countEscalations(tx, request, task) : 0;
      if (wantsEscalation && escalations < MAX_ESCALATIONS) {
        const resolver = new ApproverResolver(tx.em);
        // Không chuyển cho chính người trình (tự duyệt tờ trình của mình): bỏ qua, lấy người kế trên tiếp theo
        const skip = [request.requester.id];
        const next =
          escalations === 0 ? await resolver.escalationTarget(holder, skip) : await resolver.deputyEscalationTarget(holder, skip);
        if (next && next !== holder) {
          const fromId = holder;
          await this.handOver(tx, request, task, next);
          task.escalatedAt = new Date(now);
          task.dueAt = new Date(now + slaMs);
          task.remindedAt = undefined;
          this.history(tx, request, ApprovalHistoryAction.Escalate, {
            node,
            data: { from: fromId, to: next, taskId: task.id, level: escalations + 1 },
          });
          await this.notify(tx, request, [next], NotificationType.APPROVAL_ESCALATED, ApprovalEventType.Escalated, { node });
          return "escalated" as const;
        }
      }

      // Nhắc lần đầu khi quá hạn, sau đó nhắc lại mỗi chu kỳ SLA
      if (remindDue) {
        task.remindedAt = new Date(now);
        this.history(tx, request, ApprovalHistoryAction.Remind, { node, data: { to: holder } });
        // Nhắc cả những người đang được xử lý thay task này
        await tx.em.populate(task, ["handoverDelegations"]);
        const delegates = await resolveTaskDelegates(tx.em, [task], this.requestScope(request));
        const recipients = [holder, ...(delegates.get(task.id) ?? [])];
        await this.notify(tx, request, recipients, NotificationType.APPROVAL_REMINDER, ApprovalEventType.Reminder, { node });
        return "reminded" as const;
      }
      return "none" as const;
    });

    if (outcome !== "auto_approve" && outcome !== "auto_reject") return outcome;
    const task = await this.orm.em.fork().findOne(ApprovalTaskEntity, { id: taskId }, { fields: ["id", "request"] });
    if (outcome === "auto_reject") {
      await this.act(task.request.id, ApprovalAction.Reject, { actorId: null, taskId, comment: "Từ chối do quá hạn xử lý" });
      return "auto_rejected";
    }
    await this.act(task.request.id, ApprovalAction.Approve, { actorId: null, taskId, comment: "Tự động duyệt do quá hạn" });
    return "auto_approved";
  }

  /**
   * Chạy thử: đi graph với payload mẫu, giả định mọi bước đều được duyệt, trả về đường đi và người duyệt.
   * Không ghi gì vào DB.
   */
  async simulate(definition: WorkflowDefinition, payload: Record<string, unknown>, requesterId: string, departmentId?: string) {
    const em = this.orm.em.fork();
    const requester = await em.findOne(UserEntity, { id: requesterId }, { fields: ["id", "department"] });
    if (!requester) throw new NotFoundException("Requester not found");
    const resolver = new ApproverResolver(em);
    const ctx = { requesterId, departmentId: departmentId ?? requester.department.id };

    const start = findStartNode(definition);
    const path = [start.id];
    const steps: SimulateStep[] = [];
    let from = start.id;

    for (let guard = 0; guard <= definition.nodes.length; guard++) {
      const result = walkFrom(definition, from, payload);
      path.push(...result.path);
      for (const notify of result.notifies) steps.push({ nodeId: notify.id, name: notify.name, type: NodeType.Notify, approvers: [] });
      if (result.type === "end") return { path, steps, outcome: "approved" as const };

      const node = result.node;
      const slots = await resolver.resolveSlots(this.nodeApprovers(node), { ...ctx, keepRequester: this.keepsRequester(node) });
      const blocked = (!slots.length || slots.some((users) => !users.length)) && !node.options.skipIfNoApprover;
      const resolved = blocked ? [] : [...new Set(slots.flat())];
      if (!blocked && !resolved.length) {
        steps.push({ nodeId: node.id, name: node.name, type: node.type, approvers: [], skipped: true, error: "NO_APPROVER" });
        from = node.id;
        continue;
      }
      const effective = node.options.skipIfRequester ? resolved.filter((id) => id !== requesterId) : resolved;
      const approvers = effective.length ? await this.previewApprovers(em, resolver, node, ctx, new Set(effective)) : [];
      steps.push({
        nodeId: node.id,
        name: node.name,
        type: node.type,
        approvers,
        requireSignature: node.options.requireSignature,
        skipped: resolved.length > 0 && effective.length === 0,
        error: resolved.length ? undefined : "NO_APPROVER",
      });
      if (!resolved.length) return { path, steps, outcome: "blocked" as const };
      from = node.id;
    }
    return { path, steps, outcome: "blocked" as const };
  }

  /** Người duyệt của một bước theo principal: suất nhóm giữ nguyên là nhóm, suất người tách theo từng người còn duyệt */
  private async previewApprovers(
    em: EntityManager,
    resolver: ApproverResolver,
    node: WaitNode,
    ctx: { requesterId: string; departmentId: string },
    effective: Set<string>,
  ) {
    const slots = await resolver.resolveSlotTargets(this.nodeApprovers(node), { ...ctx, keepRequester: this.keepsRequester(node) });
    const picked: { id: string; type: PrincipalType }[] = [];
    for (const slot of slots) {
      if (slot.group) {
        if (slot.principalId && slot.users.some((id) => effective.has(id)))
          picked.push({ id: slot.principalId, type: PrincipalType.Group });
        continue;
      }
      for (const userId of slot.users.filter((id) => effective.has(id))) {
        const principalId =
          slot.members?.find((m) => m.userId === userId)?.principalId ?? slot.principalId ?? (await resolver.principalOfUser(userId));
        if (principalId) picked.push({ id: principalId, type: PrincipalType.User });
      }
    }
    const principals = picked.length
      ? await em.find(
          PrincipalEntity,
          { id: { $in: picked.map((p) => p.id) }, deleted: { $ne: true } },
          { fields: ["id", "name", "user.id", "user.fullName", "user.avatar", "user.department.name"] },
        )
      : [];
    const byId = new Map(principals.map((p) => [p.id, p]));
    const seen = new Set<string>();
    return picked
      .filter((p) => !seen.has(p.id) && !!seen.add(p.id))
      .map((p) => {
        const principal = byId.get(p.id);
        const user = principal?.user;
        return {
          ...p,
          name: principal?.name ?? "",
          user: user ? { id: user.id, fullName: user.fullName, avatar: user.avatar, departmentName: user.department?.name } : undefined,
        };
      });
  }

  /**
   * Xem trước luồng cho màn tạo tờ trình: chọn quy trình như khi gửi (theo loại + đơn vị trình) rồi chạy thử.
   * Không có quy trình → workflow null. Không ghi gì vào DB.
   */
  async previewForRequest(input: {
    requestTypeId: string;
    departmentId: string;
    payload: Record<string, unknown>;
    requesterId: string;
    /** Phiếu bị trả lại: gửi lại chạy đúng phiên bản đã gắn, không chọn lại */
    versionId?: string;
    /** Phần người trình sửa luồng (chưa lưu cũng được) */
    flowEdits?: FlowEdits | null;
  }) {
    const em = this.orm.em.fork();
    let versionId = input.versionId;
    if (!versionId) {
      try {
        versionId = (await this.pickWorkflowVersion(em, input.requestTypeId, input.departmentId)).id;
      } catch {
        return { workflow: null, path: [], steps: [], outcome: "blocked" as const };
      }
    }
    const version = await em.findOne(ApprovalWorkflowVersionEntity, { id: versionId }, { populate: ["workflow"] });
    if (!version) return { workflow: null, path: [], steps: [], outcome: "blocked" as const };
    const allowEdit = version.workflow.allowRequesterEdit;
    let definition = workflowDefinitionSchema.parse(version.definition);
    const edits = input.flowEdits;
    // Phần sửa làm trên phiên bản khác (quy trình vừa phát hành bản mới, đổi đơn vị trình…) → xem luồng gốc, người trình sửa lại
    const editsStale = hasFlowEdits(edits) && (!allowEdit || edits.versionId !== version.id);
    let editError: { code: FlowEditErrorCode; nodeId?: string; detail?: string } | undefined;
    if (hasFlowEdits(edits) && !editsStale) {
      try {
        definition = applyFlowEdits(definition, edits);
      } catch (error) {
        if (!(error instanceof FlowEditError)) throw error;
        editError = { code: error.code, nodeId: error.nodeId, detail: error.detail };
      }
    }
    const result = await this.simulate(definition, input.payload, input.requesterId, input.departmentId);
    const added = new Set(!editsStale && !editError ? (edits?.added ?? []).map((step) => step.id) : []);
    const nodes = new Map(definition.nodes.map((node) => [node.id, node]));
    const steps = result.steps.map((step) => {
      const node = nodes.get(step.nodeId);
      if (!node || !isWaitNode(node)) return step;
      const custom = added.has(node.id);
      return {
        ...step,
        mode: node.type === NodeType.Parallel ? node.mode : undefined,
        /** Bước người trình tự thêm */
        custom,
        canRemove: allowEdit && (custom || node.options.requesterCanRemove),
        canChangeApprover: allowEdit && (custom || node.options.requesterCanChangeApprover || node.options.requesterCanEditConfig),
        canEditConfig: allowEdit && (custom || node.options.requesterCanEditConfig),
      };
    });
    return {
      workflow: {
        id: version.workflow.id,
        name: version.workflow.name,
        versionId: version.id,
        version: version.version,
        allowRequesterEdit: allowEdit,
      },
      startNodeId: findStartNode(definition).id,
      /** Luồng sẽ chạy (đã áp phần sửa của người trình) — vẽ sơ đồ ở màn sửa tờ trình */
      definition,
      editsStale,
      editError,
      ...result,
      steps,
    };
  }

  /* ================= GRAPH ================= */

  /** Đi tiếp từ `fromNodeId` tới bước chờ duyệt kế tiếp (tạo task) hoặc tới end (đóng đơn APPROVED) */
  private async advance(
    tx: Tx,
    request: ApprovalRequestEntity,
    definition: WorkflowDefinition,
    fromNodeId: string,
    initialNotifies: PendingNotify[] = [],
  ) {
    const resolver = new ApproverResolver(tx.em);
    const ctx = this.resolveContext(request);
    let from = fromNodeId;
    // Bước thông báo chờ tới khi biết người duyệt bước kế tiếp (hoặc tới kết thúc) mới gửi
    const pendingNotifies: PendingNotify[] = [...initialNotifies];

    for (let guard = 0; guard <= definition.nodes.length; guard++) {
      const result = walkFrom(definition, from, request.payload);
      request.visitedNodeIds = [...request.visitedNodeIds, ...result.path];
      pendingNotifies.push(...result.notifies.map(notifyNodeItem));

      if (result.type === "end") {
        await this.flushNotifies(tx, request, pendingNotifies, resolver, ctx, []);
        this.finish(request, ApprovalRequestStatus.Approved);
        this.history(tx, request, ApprovalHistoryAction.Complete);
        await this.notify(tx, request, [request.requester.id], NotificationType.APPROVAL_APPROVED, ApprovalEventType.Approved, {});
        return;
      }

      const node = result.node;
      // Mỗi người duyệt trong cấu hình là một suất, mỗi suất một task (giữ bởi principal người hoặc nhóm)
      const requesterId = request.requester.id;
      const slotCtx = { ...ctx, keepRequester: this.keepsRequester(node) };
      const slots = (await resolver.resolveSlotTargets(this.nodeApprovers(node), slotCtx)).map((target, slot) => {
        // Suất nhiều người (trưởng hoặc phó) bật bỏ qua người trình: bỏ họ ra khi còn người khác;
        // chỉ còn mỗi người trình thì để lại một mình họ để skipIfRequester quyết định như suất một người.
        // Không bật: giao cho cả những người được chọn, kể cả người trình
        const others = node.options.skipIfRequester ? target.members?.filter((m) => m.userId !== requesterId) : undefined;
        const members = others?.length ? others : target.members;
        return {
          slot,
          ...target,
          members,
          principalId: members?.length ? members[0].principalId : target.principalId,
          // Nhóm: người trình là thành viên thì vẫn được giao / xử lý như mọi thành viên khác
          users: !target.group && members ? members.map((m) => m.userId) : target.users,
        };
      });
      // Nhóm không còn ai → luôn bỏ suất (không để treo). Người không xác định được → theo skipIfNoApprover
      if ((!slots.length || slots.some((item) => !item.group && !item.users.length)) && !node.options.skipIfNoApprover) {
        throw new BadRequestException(`No approver found for step "${node.name ?? node.id}"`);
      }
      const filledSlots = slots.filter((item) => item.users.length);
      if (!filledSlots.length) {
        const reason = slots.length && slots.every((item) => item.group) ? "no_member" : "no_approver";
        this.history(tx, request, ApprovalHistoryAction.Skip, { node, data: { reason } });
        from = node.id;
        continue;
      }

      // Bật bỏ qua người trình: suất chỉ có mỗi người trình (người cụ thể, hoặc nhóm chỉ có người trình) coi như đã xong.
      // Nhóm nhiều người vẫn phải duyệt, người trình là thành viên cũng tự duyệt được
      const requesterSlots = node.options.skipIfRequester
        ? filledSlots.filter((item) => item.users.length === 1 && item.users[0] === requesterId)
        : [];
      const openSlots = filledSlots.filter((item) => !requesterSlots.includes(item));
      const now = new Date();

      if (requesterSlots.length) {
        // Mỗi principal bị bỏ qua một task Skipped để sơ đồ / lịch sử còn dấu
        for (const principal of new Set(requesterSlots.map((item) => item.principalId))) {
          this.createTask(
            tx,
            request,
            node,
            { origin: principal, approver: principal },
            { status: ApprovalTaskStatus.Skipped, actedAt: now },
          );
        }
        if (!openSlots.length) {
          this.history(tx, request, ApprovalHistoryAction.Skip, { node, data: { reason: "requester" } });
          from = node.id;
          continue;
        }
      }

      // Người giữ từng suất: người cụ thể; nhóm "chia cho một người" → chọn ngẫu nhiên một thành viên; nhóm "cùng xử lý" → cả nhóm
      const assign = node.options.groupMode === GroupMode.Assign;
      const targets: {
        slot: number;
        origin: string;
        approver: string;
        holder: string | null;
        groupMembers: string[];
        assigned: boolean;
      }[] = [];
      for (const item of openSlots) {
        // Suất nhiều người không phải nhóm (trưởng hoặc phó): mỗi người một task cùng suất, một người duyệt là đủ
        if (!item.group && item.members && item.members.length > 1) {
          for (const member of item.members) {
            targets.push({
              slot: item.slot,
              origin: member.principalId,
              approver: member.principalId,
              holder: member.userId,
              groupMembers: [],
              assigned: false,
            });
          }
          continue;
        }
        if (item.group && !assign) {
          targets.push({
            slot: item.slot,
            origin: item.principalId,
            approver: item.principalId,
            holder: null,
            groupMembers: item.users,
            assigned: false,
          });
          continue;
        }
        const holder = item.group ? pickRandom(item.users) : item.users[0];
        const approver = item.group ? await resolver.principalOfUser(holder) : item.principalId;
        if (!approver) throw new BadRequestException(`User ${holder} has no principal`);
        targets.push({ slot: item.slot, origin: item.principalId, approver, holder, groupMembers: [], assigned: item.group });
      }

      // Ủy quyền không chuyển task: người được ủy quyền chỉ xử lý thay người giữ.
      // "Trong thời gian" xét lúc xử lý; "giao phiếu" chốt khi task về tay người giữ (gắn vào task, hết hạn vẫn xử lý được).
      const holderIds = [...new Set(targets.flatMap((t) => (t.holder ? [t.holder] : [])))];
      const delegable = node.options.allowDelegation;
      const scope = this.requestScope(request);
      const [windows, handovers] = delegable
        ? await Promise.all([
            activeDelegationsFrom(tx.em, holderIds, ApprovalDelegationMode.Window, scope, now),
            activeDelegationsFrom(tx.em, holderIds, ApprovalDelegationMode.Handover, scope, now),
          ])
        : [[], []];
      const dueAt = node.slaHours ? new Date(now.getTime() + this.effectiveSlaHours(request, node.slaHours) * HOUR_MS) : undefined;
      for (const target of targets) {
        const task = this.createTask(tx, request, node, target, {
          slot: target.slot,
          dueAt,
          delegable,
          assignedFromGroup: target.assigned,
        });
        if (target.holder) task.handoverDelegations.set(handovers.filter((d) => d.fromUser.id === target.holder));
      }
      const delegateIds = [...windows, ...handovers].map((d) => d.toUser.id).filter((id) => !holderIds.includes(id));
      const groupMemberIds = [...new Set(targets.flatMap((t) => t.groupMembers))].filter((id) => !holderIds.includes(id));

      request.currentNodeIds = [node.id];
      // Bước bắt buộc ký: đánh dấu văn bản cần chuyển sang PDF, job ở nền chuyển sẵn trước khi người duyệt mở hộp ký
      if (node.options.requireSignature) await markDocumentsForConversion(tx.em, request);
      await this.flushNotifies(tx, request, pendingNotifies, resolver, ctx, [...new Set([...holderIds, ...groupMemberIds])]);
      await this.notify(
        tx,
        request,
        [...new Set([...holderIds, ...delegateIds])],
        NotificationType.APPROVAL_PENDING,
        ApprovalEventType.StepPending,
        {
          node,
        },
      );
      // Nhóm "cùng xử lý": thông báo trong ứng dụng cho thành viên; email chỉ khi bước bật "gửi email cho cả nhóm"
      if (groupMemberIds.length) {
        await this.notify(tx, request, groupMemberIds, NotificationType.APPROVAL_PENDING, ApprovalEventType.StepPending, {
          node,
          email: node.options.emailGroup,
        });
      }
      return;
    }
    throw new BadRequestException("Workflow contains a loop");
  }

  /** Gửi các thông báo đang chờ; `nextApprovers` rỗng khi sau đó là kết thúc */
  private async flushNotifies(
    tx: Tx,
    request: ApprovalRequestEntity,
    items: PendingNotify[],
    resolver: ApproverResolver,
    ctx: { requesterId: string; departmentId: string },
    nextApprovers: string[],
  ) {
    for (const item of items.splice(0)) {
      const recipients = await this.ruleRecipients(tx, request, item.rule, resolver, ctx, nextApprovers);
      this.history(tx, request, ApprovalHistoryAction.Notify, { node: item.node, data: { recipients } });
      await this.notify(tx, request, recipients, item.type, item.event, {
        node: item.node,
        comment: item.comment,
        ...this.ruleChannels(item.rule),
      });
    }
  }

  /** Từ chối / trả lại: chưa cấu hình → báo người trình như cũ; đã tắt → không gửi; còn lại theo cấu hình của bước */
  private async stepEventNotify(tx: Tx, request: ApprovalRequestEntity, node: WaitNode, event: "rejected" | "returned", comment?: string) {
    const type = event === "rejected" ? NotificationType.APPROVAL_REJECTED : NotificationType.APPROVAL_RETURNED;
    const eventType = event === "rejected" ? ApprovalEventType.Rejected : ApprovalEventType.Returned;
    const rule = node.notifications[event];
    if (!rule) return this.notify(tx, request, [request.requester.id], type, eventType, { node, comment });
    if (!rule.enabled) return;
    const recipients = await this.ruleRecipients(tx, request, rule, new ApproverResolver(tx.em), this.resolveContext(request), []);
    await this.notify(tx, request, recipients, type, eventType, { node, comment, ...this.ruleChannels(rule) });
  }

  /** Người nhận theo cấu hình: người trình, người duyệt bước sau, người đã duyệt trước đó, người cố định */
  private async ruleRecipients(
    tx: Tx,
    request: ApprovalRequestEntity,
    rule: NotifyRule,
    resolver: ApproverResolver,
    ctx: { requesterId: string; departmentId: string },
    nextApprovers: string[],
  ) {
    const ids = new Set<string>();
    if (rule.notifyRequester) ids.add(request.requester.id);
    if (rule.notifyNextApprovers) nextApprovers.forEach((id) => ids.add(id));
    if (rule.notifyPreviousApprovers) {
      const approved = await tx.em.find(ApprovalTaskEntity, {
        request: request.id,
        round: request.round,
        status: ApprovalTaskStatus.Approved,
      });
      await tx.em.populate(approved, ["approver"]);
      approved.forEach((task) => {
        const id = task.actedBy?.id ?? holderUserId(task);
        if (id) ids.add(id);
      });
    }
    (await resolver.resolveMany(rule.recipients, ctx)).forEach((id) => ids.add(id));
    return [...ids];
  }

  private ruleChannels(rule: NotifyRule) {
    return {
      message: rule.message,
      templateCode: rule.emailTemplate,
      inApp: rule.channels.includes(NotifyChannel.InApp),
      email: rule.channels.includes(NotifyChannel.Email),
    };
  }

  private resolveContext(request: ApprovalRequestEntity) {
    return { requesterId: request.requester.id, departmentId: request.department.id };
  }

  private nodeApprovers(node: WaitNode) {
    return node.type === NodeType.Parallel ? node.approvers : node.approver ? [node.approver] : [];
  }

  /* ================= DATA HELPERS ================= */

  private async run<T>(actorId: string | null, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const events: ApprovalEventMessage[] = [];
    const outboxIds: string[] = [];
    const result = await this.orm.em.fork().transactional(async (em) => {
      const value = await fn({ em, events, actorId });
      // Ghi event vào outbox cùng transaction — rollback thì không có event, commit thì chắc chắn không mất
      for (const event of events) outboxIds.push(this.outbox.add(em, RABBITMQ_EXCHANGE.APPROVAL, `approval.${event.type}`, event).id);
      return value;
    });
    // Đẩy ngay sau commit; lỗi / RabbitMQ chưa kết nối thì cron outbox trong app-jobs đẩy bù
    await this.outbox.publish(outboxIds).catch(() => 0);
    return result;
  }

  /** Đơn đang chờ + các task của bước hiện tại mà người thao tác được xử lý (`taskId`: hệ thống xử lý đúng task đó) */
  private async actableStep(tx: Tx, requestId: string, taskId?: string) {
    const request = await this.lockRequest(tx, requestId);
    if (request.status !== ApprovalRequestStatus.Pending) throw new ConflictException("Request is not waiting for approval");

    const definition = await this.loadDefinition(tx.em, request);
    const pending = await tx.em.find(
      ApprovalTaskEntity,
      {
        request: request.id,
        round: request.round,
        nodeId: { $in: request.currentNodeIds },
        status: ApprovalTaskStatus.Pending,
      },
      { populate: ["approver", "handoverDelegations"] },
    );
    const access = taskId ? null : await buildTaskAccess(tx.em, pending, this.requestScope(request), tx.actorId ?? "");
    const eligible = taskId ? pending.filter((t) => t.id === taskId) : pending.filter((t) => canActOnTask(t, tx.actorId ?? "", access));
    if (!eligible.length) throw new ForbiddenException("You are not an approver of the current step");

    const node = definition.nodes.find((n) => n.id === eligible[0].nodeId) as WaitNode;
    return { request, definition, pending, access, eligible, node };
  }

  private async lockRequest(tx: Tx, id: string) {
    const request = await tx.em.findOne(ApprovalRequestEntity, { id, deleted: { $ne: true } }, { lockMode: LockMode.PESSIMISTIC_WRITE });
    if (!request) throw new NotFoundException("Request not found");
    await tx.em.populate(request, ["requestTypeVersion"]);
    return request;
  }

  private async loadDefinition(em: EntityManager, request: ApprovalRequestEntity): Promise<WorkflowDefinition> {
    if (!request.workflowVersion) throw new BadRequestException("Request has no workflow");
    if (request.flowDefinition) return workflowDefinitionSchema.parse(request.flowDefinition);
    const version = await em.findOne(ApprovalWorkflowVersionEntity, { id: request.workflowVersion.id });
    return workflowDefinitionSchema.parse(version.definition);
  }

  /**
   * Luồng của phiếu sau khi áp phần người trình sửa lên phiên bản quy trình `versionId`.
   * Báo lỗi nếu quy trình không cho người trình sửa luồng, phiên bản đã khác lúc sửa, hoặc phần sửa không hợp lệ.
   * Dùng khi lưu phiếu (kiểm trước) và khi gửi (ghi luồng thực chạy).
   */
  async applyRequestFlowEdits(em: EntityManager, versionId: string, edits: FlowEdits): Promise<WorkflowDefinition> {
    const version = await em.findOne(ApprovalWorkflowVersionEntity, { id: versionId }, { populate: ["workflow"] });
    if (!version) throw new NotFoundException("Workflow version not found");
    const base = workflowDefinitionSchema.parse(version.definition);
    if (!hasFlowEdits(edits)) return base;
    const fail = (code: FlowEditErrorCode, message: string, nodeId?: string) => new BadRequestException({ message, code, nodeId });
    if (!version.workflow.allowRequesterEdit)
      throw fail(FlowEditErrorCode.NotAllowed, "This workflow does not allow editing the approval flow");
    if (edits.versionId !== version.id) {
      throw fail(
        FlowEditErrorCode.VersionChanged,
        "The approval workflow has changed since the flow was edited, please review the flow again",
      );
    }
    try {
      return applyFlowEdits(base, edits);
    } catch (error) {
      if (error instanceof FlowEditError) {
        throw new BadRequestException({
          message: `Invalid approval flow edit: ${error.message}`,
          code: error.code,
          nodeId: error.nodeId,
          detail: error.detail,
        });
      }
      throw error;
    }
  }

  /** Tờ trình Khẩn: hạn xử lý mỗi bước rút còn một nửa (nhắc / chuyển cấp sớm hơn) */
  private effectiveSlaHours(request: ApprovalRequestEntity, slaHours: number) {
    return request.priority === ApprovalPriority.Urgent ? slaHours / 2 : slaHours;
  }

  /** Văn bản tờ trình + tài liệu đính kèm phải đúng cấu hình của loại tờ trình */
  private async validateFiles(em: EntityManager, request: ApprovalRequestEntity, attachmentConfig: AttachmentConfig | null | undefined) {
    // Kiểm bộ tệp đang soạn — sắp thành bộ tệp của vòng được gửi
    const rows = await loadRequestFiles(em, request.id, draftRound(request));
    const files = (category: RequestFileCategory) => rows.filter((r) => r.category === category).map((r) => r.original);
    const error = requestFilesError(attachmentConfig, {
      documents: files(RequestFileCategory.Documents),
      attachments: files(RequestFileCategory.Attachments),
    });
    if (error) throw new BadRequestException(`Invalid files: ${error}`);
  }

  private validatePayload(formSchema: FormSchema | null | undefined, payload: Record<string, unknown>) {
    if (!formSchema?.length) return payload ?? {};
    const result = buildPayloadValidator(formSchema).safeParse(payload ?? {});
    if (!result.success) {
      const labels = new Map(formSchema.map((field) => [field.key, field.label]));
      const detail = result.error.issues
        .map((issue) => {
          const [key, ...rest] = issue.path;
          const label = labels.get(String(key)) ?? String(key ?? "");
          return `${[label, ...rest].filter((part) => part !== "").join(" › ")}: ${issue.message}`;
        })
        .join("; ");
      throw new BadRequestException({ message: detail || "Invalid request data", errors: result.error.issues });
    }
    return result.data;
  }

  /**
   * Ưu tiên quy trình riêng của phòng ban (gần nhất trong cây), rồi quy trình chung; cùng cấp thì priority lớn hơn.
   * Public để nhân bản tờ trình biết trước quy trình sẽ chạy khi gửi (lọc ô ký đặt sẵn).
   */
  async pickWorkflowVersion(em: EntityManager, requestTypeId: string, departmentId: string) {
    const chain = await new ApproverResolver(em).departmentChain(departmentId);
    const workflows = await em.find(ApprovalWorkflowEntity, {
      requestType: requestTypeId,
      isActive: true,
      deleted: { $ne: true },
      publishedVersion: { $ne: null },
    });
    const rank = (w: ApprovalWorkflowEntity) => (w.department ? chain.indexOf(w.department.id) : chain.length);
    const candidates = workflows.filter((w) => rank(w) >= 0).sort((a, b) => rank(a) - rank(b) || b.priority - a.priority);
    if (!candidates.length) throw new BadRequestException("No published workflow for this request type");
    return em.getReference(ApprovalWorkflowVersionEntity, candidates[0].publishedVersion.id);
  }

  /** Mã đơn <prefix>-<năm>-<0001>, tăng nguyên tử theo (prefix, năm) */
  private async nextCode(em: EntityManager, prefix: string) {
    const year = new Date().getFullYear();
    const meta = em.getMetadata().get(ApprovalCounterEntity.name);
    const schema = meta.schema ?? em.config.get("schema");
    const table = schema ? `"${schema}"."${meta.tableName}"` : `"${meta.tableName}"`;
    const row = await em.getConnection().execute<{
      value: number;
    }>(`insert into ${table} ("prefix", "year", "value") values (?, ?, 1) on conflict ("prefix", "year") do update set "value" = ${table}."value" + 1 returning "value"`, [prefix, year], "get", em.getTransactionContext());
    return `${prefix}-${year}-${String(row.value).padStart(4, "0")}`;
  }

  /** Map approverId → người được ủy quyền đang hiệu lực */
  /** Phạm vi áp dụng ủy quyền của một đơn: loại tờ trình + người trình (không được xử lý thay đơn của chính mình) */
  /**
   * Chuyển task sang một người (gán lại / chuyển cấp / chia lại): đổi principal giữ, cập nhật đánh dấu "chia từ nhóm",
   * gắn lại ủy quyền "giao phiếu" theo người giữ mới.
   */
  private async handOver(
    tx: Tx,
    request: ApprovalRequestEntity,
    task: ApprovalTaskEntity,
    userId: string,
    opts: { assigned?: boolean } = {},
  ) {
    const principalId = await new ApproverResolver(tx.em).principalOfUser(userId);
    if (!principalId) throw new BadRequestException("User has no principal");
    await tx.em.populate(task, ["handoverDelegations"]);
    const handovers = task.delegable
      ? await activeDelegationsFrom(tx.em, [userId], ApprovalDelegationMode.Handover, this.requestScope(request))
      : [];
    task.handoverDelegations.set(handovers);
    task.approver = tx.em.getReference(PrincipalEntity, principalId);
    task.assignedFromGroup = opts.assigned ?? false;
  }

  /**
   * Giữ người trình khi họ chính là trưởng / phó phòng cần tìm: bước bật bỏ qua người trình (để bỏ qua đúng suất đó),
   * hoặc bước theo quy tắc mới (autoExcludeRequester = false: không bật bỏ qua thì vẫn giao cho người trình).
   * Quy tắc cũ: bỏ người trình ra và leo lên trưởng phòng cấp trên.
   */
  private keepsRequester(node: WaitNode) {
    return node.options.skipIfRequester || !node.options.autoExcludeRequester;
  }

  /** Trong các task (cùng bước), những task mà `userId` là người DUY NHẤT xử lý được */
  private async soleApproverTasks(em: EntityManager, tasks: ApprovalTaskEntity[], userId: string, access: TaskAccess) {
    const resolver = new ApproverResolver(em);
    const result: ApprovalTaskEntity[] = [];
    for (const task of tasks) {
      const holder = holderUserId(task);
      if (holder) {
        if (holder === userId && !access.delegates.get(task.id)?.length) result.push(task);
        continue;
      }
      const members = await resolver.groupMembers(task.approver.id);
      if (members.length === 1 && members[0] === userId) result.push(task);
    }
    return result;
  }

  private requestScope(request: ApprovalRequestEntity) {
    return { requesterId: request.requester.id, requestTypeId: request.requestType.id };
  }

  private audit(tx: Tx) {
    const ref = tx.em.getReference(UserEntity, tx.actorId ?? SYSTEM_USER_ID);
    return { createdBy: ref, updatedBy: ref };
  }

  /** `origin`: principal theo quy trình; `approver`: principal đang giữ (bằng origin, hoặc thành viên được chia) */
  private createTask(
    tx: Tx,
    request: ApprovalRequestEntity,
    node: WaitNode,
    principals: { origin: string; approver: string },
    extra: Partial<ApprovalTaskEntity>,
  ) {
    return tx.em.create(ApprovalTaskEntity, {
      request,
      round: request.round,
      nodeId: node.id,
      nodeName: node.name,
      originApprover: tx.em.getReference(PrincipalEntity, principals.origin),
      approver: tx.em.getReference(PrincipalEntity, principals.approver),
      status: ApprovalTaskStatus.Pending,
      ...extra,
      ...this.audit(tx),
    });
  }

  private finish(request: ApprovalRequestEntity, status: ApprovalRequestStatus) {
    request.status = status;
    request.closedAt = new Date();
    request.currentNodeIds = [];
  }

  /**
   * Số lần task đã chuyển cấp, đếm từ lịch sử "Chuyển cấp" có `taskId` (không thêm cột cho task).
   * Chuyển cấp ghi trước khi có `taskId` (chỉ biết qua escalatedAt) được tính là 1 lần.
   */
  private async countEscalations(tx: Tx, request: ApprovalRequestEntity, task: ApprovalTaskEntity) {
    if (!task.escalatedAt) return 0;
    const counted = await tx.em.count(ApprovalHistoryEntity, {
      request: request.id,
      action: ApprovalHistoryAction.Escalate,
      data: { taskId: task.id },
    });
    return Math.max(1, counted);
  }

  private history(
    tx: Tx,
    request: ApprovalRequestEntity,
    action: ApprovalHistoryAction,
    extra: { node?: WaitNode | NotifyNode; nodeId?: string; nodeName?: string; comment?: string; data?: Record<string, unknown> } = {},
  ) {
    tx.em.create(ApprovalHistoryEntity, {
      request,
      action,
      actor: tx.actorId ? tx.em.getReference(UserEntity, tx.actorId) : undefined,
      nodeId: extra.node?.id ?? extra.nodeId,
      nodeName: extra.node?.name ?? extra.nodeName,
      comment: extra.comment,
      data: extra.data,
      ...this.audit(tx),
    });
  }

  private event(
    tx: Tx,
    request: ApprovalRequestEntity,
    type: ApprovalEventType,
    recipientIds: string[],
    extra: { nodeName?: string; comment?: string; mentionNames?: string[]; message?: string; templateCode?: string },
  ) {
    tx.events.push({
      type,
      requestId: request.id,
      code: request.code,
      title: request.title,
      requestTypeName: request.requestTypeVersion.name,
      requesterId: request.requester.id,
      recipientIds,
      actorId: tx.actorId ?? undefined,
      ...extra,
      occurredAt: new Date().toISOString(),
    });
  }

  /** Ghi thông báo trong ứng dụng (cùng transaction) + xếp event để gửi email sau commit */
  private async notify(
    tx: Tx,
    request: ApprovalRequestEntity,
    userIds: string[],
    type: NotificationType,
    eventType: ApprovalEventType,
    extra: {
      node?: WaitNode | NotifyNode;
      nodeName?: string;
      comment?: string;
      mentionNames?: string[];
      message?: string;
      templateCode?: string;
      inApp?: boolean;
      email?: boolean;
    },
  ) {
    const recipients = [...new Set(userIds)].filter((id) => id && id !== tx.actorId);
    const nodeName = extra.node?.name ?? extra.nodeName;
    if (extra.inApp !== false) {
      for (const userId of recipients) {
        tx.em.create(NotificationEntity, {
          user: tx.em.getReference(UserEntity, userId),
          actor: tx.actorId ? tx.em.getReference(UserEntity, tx.actorId) : undefined,
          type,
          data: {
            code: request.code ?? "",
            title: request.title,
            step: nodeName ?? "",
            ...(extra.message ? { message: extra.message } : {}),
          },
          refId: request.id,
          refType: REF_TYPE,
          isRead: false,
          ...this.audit(tx),
        });
      }
    }
    if (extra.email !== false) {
      this.event(tx, request, eventType, recipients, {
        nodeName,
        comment: extra.comment,
        mentionNames: extra.mentionNames,
        message: extra.message,
        templateCode: extra.templateCode,
      });
    }
  }
}
