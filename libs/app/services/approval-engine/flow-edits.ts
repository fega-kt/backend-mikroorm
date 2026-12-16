import { z } from "zod";
import {
  approvalNodeSchema,
  isWaitNode,
  NodeType,
  ParallelMode,
  parallelNodeSchema,
  type Approver,
  type ParallelNode,
  type WaitNode,
  type WorkflowDefinition,
  type WorkflowNode,
} from "./definition.schema";
import { validateGraph } from "./validate-graph";

/** Cấu hình đầy đủ của một bước duyệt (như inspector màn thiết kế): người duyệt thường hoặc duyệt song song */
const waitNodeInputSchema = z.discriminatedUnion("type", [approvalNodeSchema, parallelNodeSchema]);

type LegacyApprovers = { approvers?: Approver[]; mode?: ParallelMode; name?: string };

/** Dạng cũ (chỉ tên + người duyệt + kiểu duyệt) → node đầy đủ */
const legacyNode = (id: string, { name, approvers = [], mode = ParallelMode.All }: LegacyApprovers) =>
  approvers.length > 1
    ? { id, name, type: NodeType.Parallel, mode, approvers }
    : { id, name, type: NodeType.Approval, approver: approvers[0] ?? null };

export const addedStepSchema = z.preprocess(
  (value) => {
    const v = value as { id?: string; node?: unknown } & LegacyApprovers;
    return v && typeof v === "object" && !v.node && v.id ? { ...v, node: legacyNode(v.id, v) } : value;
  },
  z.object({
    /** Tiền tố custom_ để không trùng id node do màn thiết kế sinh (approval_xxx, parallel_xxx…) */
    id: z.string().regex(/^custom_[A-Za-z0-9_-]{1,40}$/),
    /** Chèn ngay sau node này (bắt đầu, bước duyệt gốc hoặc bước thêm trước đó trong danh sách) */
    after: z.string().trim().min(1).max(64),
    node: waitNodeInputSchema,
  }),
);

/** Sửa một bước gốc: gửi cấu hình đầy đủ, áp theo quyền của bước (sửa cấu hình / chỉ đổi người duyệt) */
export const stepChangeSchema = z.object({
  nodeId: z.string().trim().min(1).max(64),
  node: waitNodeInputSchema,
});

/**
 * Phần người trình sửa luồng duyệt của một phiếu, áp lên phiên bản quy trình `versionId` lúc gửi.
 * Lưu dạng thay đổi (không lưu cả đồ thị) để biết bước nào là bước gốc, bước nào người trình thêm.
 */
export const flowEditsSchema = z.preprocess(
  (value) => {
    // Dạng cũ: `approvers` (đổi người duyệt bước gốc) → `changes`
    const v = value as { approvers?: ({ nodeId: string } & LegacyApprovers)[]; changes?: unknown };
    if (!v || typeof v !== "object" || v.changes || !Array.isArray(v.approvers)) return value;
    const { approvers, ...rest } = v;
    return { ...rest, changes: approvers.map((c) => ({ nodeId: c.nodeId, node: legacyNode(c.nodeId, c) })) };
  },
  z.object({
    /** Phiên bản quy trình lúc sửa: phải trùng phiên bản sẽ chạy khi gửi, không thì người trình phải xem lại luồng */
    versionId: z.string().trim().min(1),
    added: z.array(addedStepSchema).max(20).default([]),
    /** Bước gốc bị xóa (bước tự thêm thì bỏ khỏi `added`) */
    removed: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
    /** Bước gốc bị sửa (bước tự thêm sửa thẳng trong `added`) */
    changes: z.array(stepChangeSchema).max(50).default([]),
  }),
);

export type FlowEdits = z.infer<typeof flowEditsSchema>;
export type AddedStep = z.infer<typeof addedStepSchema>;

export enum FlowEditErrorCode {
  /** Quy trình không cho người trình sửa luồng */
  NotAllowed = "FLOW_EDIT_NOT_ALLOWED",
  /** Quy trình sẽ chạy đã khác phiên bản lúc sửa luồng (phiên bản mới, đổi đơn vị trình…) */
  VersionChanged = "FLOW_EDIT_VERSION_CHANGED",
  UnknownStep = "FLOW_EDIT_UNKNOWN_STEP",
  DuplicateStep = "FLOW_EDIT_DUPLICATE_STEP",
  InvalidPosition = "FLOW_EDIT_INVALID_POSITION",
  RemoveForbidden = "FLOW_EDIT_REMOVE_FORBIDDEN",
  /** Bước gốc không cho sửa cấu hình lẫn đổi người duyệt */
  ChangeForbidden = "FLOW_EDIT_CHANGE_FORBIDDEN",
  /** Bước không xóa được (không có đúng một nhánh đi ra) */
  CannotRemove = "FLOW_EDIT_CANNOT_REMOVE",
  /** Sau khi sửa không còn bước duyệt nào */
  NoSteps = "FLOW_EDIT_NO_STEPS",
  /** Cấu hình bước thêm / sửa không hợp lệ (thiếu người duyệt, thiếu SLA…) — `detail` là mã lỗi validate-graph */
  InvalidStep = "FLOW_EDIT_INVALID_STEP",
}

export class FlowEditError extends Error {
  constructor(
    readonly code: FlowEditErrorCode,
    readonly nodeId?: string,
    /** Mã lỗi chi tiết (GraphErrorCode) khi bước không hợp lệ */
    readonly detail?: string,
  ) {
    super([code, nodeId, detail].filter(Boolean).join(": "));
  }
}

export const hasFlowEdits = (edits: FlowEdits | null | undefined): edits is FlowEdits =>
  !!edits && (edits.added.length > 0 || edits.removed.length > 0 || edits.changes.length > 0);

const approversOf = (node: WaitNode): Approver[] =>
  node.type === NodeType.Approval ? (node.approver ? [node.approver] : []) : node.approvers;

/** Thay người duyệt, giữ nguyên hạn xử lý / tùy chọn / thông báo của bước. Nhiều người trên bước thường → thành bước song song */
function withApprovers(node: WaitNode, approvers: Approver[], mode: ParallelMode): WaitNode {
  if (approvers.length === 1 && node.type === NodeType.Approval) return { ...node, approver: approvers[0] };
  const { id, name, slaHours, onOverdue, options, notifications } = node;
  const parallel: ParallelNode = { id, name, type: NodeType.Parallel, mode, approvers, slaHours, onOverdue, options, notifications };
  return parallel;
}

/** Cờ quyền của người trình luôn theo admin: người trình không tự mở thêm quyền cho mình */
function withFlags(
  node: WaitNode,
  flags: Pick<WaitNode["options"], "requesterCanRemove" | "requesterCanChangeApprover" | "requesterCanEditConfig">,
): WaitNode {
  return { ...node, options: { ...node.options, ...flags } };
}

/**
 * Áp phần người trình sửa lên định nghĩa gốc, trả về định nghĩa mới (không sửa `base`).
 * Thứ tự: sửa bước gốc → chèn bước mới → xóa bước gốc (cạnh đi vào bước bị xóa nối thẳng tới bước sau nó).
 * Bước gốc: requesterCanEditConfig → thay cả cấu hình; requesterCanChangeApprover → chỉ lấy người duyệt; xóa theo requesterCanRemove.
 * Quyền sửa của cả quy trình và phiên bản do nơi gọi kiểm.
 */
export function applyFlowEdits(base: WorkflowDefinition, edits: FlowEdits): WorkflowDefinition {
  const baseIds = new Set(base.nodes.map((n) => n.id));
  let nodes: WorkflowNode[] = structuredClone(base.nodes);
  let edges = structuredClone(base.edges);
  const layout = { ...base.layout };
  const find = (id: string) => nodes.find((n) => n.id === id);
  const baseWaitNode = (id: string) => {
    const node = baseIds.has(id) ? find(id) : undefined;
    if (!node || !isWaitNode(node)) throw new FlowEditError(FlowEditErrorCode.UnknownStep, id);
    return node;
  };
  /** Bước người trình đã thêm / sửa — kiểm hợp lệ ở cuối */
  const touched = new Set<string>();

  for (const change of edits.changes) {
    if (touched.has(change.nodeId)) throw new FlowEditError(FlowEditErrorCode.DuplicateStep, change.nodeId);
    touched.add(change.nodeId);
    const node = baseWaitNode(change.nodeId);
    const input = { ...change.node, id: node.id };
    const { requesterCanRemove, requesterCanChangeApprover, requesterCanEditConfig } = node.options;
    let next: WaitNode;
    if (requesterCanEditConfig) next = withFlags(input, { requesterCanRemove, requesterCanChangeApprover, requesterCanEditConfig });
    else if (requesterCanChangeApprover)
      next = withApprovers(node, approversOf(input), input.type === NodeType.Parallel ? input.mode : ParallelMode.All);
    else throw new FlowEditError(FlowEditErrorCode.ChangeForbidden, node.id);
    nodes = nodes.map((n) => (n.id === node.id ? next : n));
  }

  for (const step of edits.added) {
    if (find(step.id)) throw new FlowEditError(FlowEditErrorCode.DuplicateStep, step.id);
    const after = find(step.after);
    if (!after || !(after.type === NodeType.Start || isWaitNode(after)))
      throw new FlowEditError(FlowEditErrorCode.InvalidPosition, step.id);
    const node = withFlags(
      { ...step.node, id: step.id },
      {
        requesterCanRemove: false,
        requesterCanChangeApprover: false,
        requesterCanEditConfig: false,
      },
    );
    touched.add(node.id);
    // Mọi cạnh đi ra từ `after` giờ đi ra từ bước mới; `after` chỉ còn nối tới bước mới
    edges = edges.map((e) => (e.from === after.id ? { ...e, from: node.id } : e));
    edges.push({ id: `e_${after.id}_${node.id}`, from: after.id, to: node.id });
    nodes.push(node);
  }

  const removed = new Set<string>();
  for (const id of edits.removed) {
    if (removed.has(id)) throw new FlowEditError(FlowEditErrorCode.DuplicateStep, id);
    removed.add(id);
    const node = baseWaitNode(id);
    if (!node.options.requesterCanRemove) throw new FlowEditError(FlowEditErrorCode.RemoveForbidden, id);
    const outgoing = edges.filter((e) => e.from === id);
    if (outgoing.length !== 1) throw new FlowEditError(FlowEditErrorCode.CannotRemove, id);
    const next = outgoing[0].to;
    edges = edges.filter((e) => e !== outgoing[0]).map((e) => (e.to === id ? { ...e, to: next } : e));
    nodes = nodes.filter((n) => n.id !== id);
    delete layout[id];
    touched.delete(id);
  }

  if (!nodes.some(isWaitNode)) throw new FlowEditError(FlowEditErrorCode.NoSteps);
  const result = { nodes, edges, layout };
  // Chỉ kiểm bước người trình thêm / sửa (bước gốc đã được kiểm khi admin xuất bản)
  const error = validateGraph(result).find((e) => e.nodeId && touched.has(e.nodeId));
  if (error) throw new FlowEditError(FlowEditErrorCode.InvalidStep, error.nodeId, error.code);
  return result;
}
