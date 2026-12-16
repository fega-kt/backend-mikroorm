import { describe, expect, it } from "vitest";
import { leaveWorkflow } from "./__fixtures__/leave-workflow";
import { ApproverType, NodeType, ParallelMode, type WorkflowDefinition } from "./definition.schema";
import { applyFlowEdits, FlowEditErrorCode, flowEditsSchema, hasFlowEdits, type FlowEdits } from "./flow-edits";
import { findStartNode, walkFrom } from "./graph-walker";

const principal = (principalId: string) => ({ type: ApproverType.Principal as const, principalId });
const approval = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: NodeType.Approval,
  name: id,
  approver: principal("p1"),
  ...extra,
});

/** Quy trình mẫu; các bước gốc mang cờ quyền `flags` */
function workflow(flags: Record<string, boolean> = {}): WorkflowDefinition {
  const def = leaveWorkflow();
  for (const node of def.nodes) if (node.type === NodeType.Approval || node.type === NodeType.Parallel) Object.assign(node.options, flags);
  return def;
}
const editable = () => workflow({ requesterCanRemove: true, requesterCanChangeApprover: true });

const edits = (input: Record<string, unknown>): FlowEdits => flowEditsSchema.parse({ versionId: "v1", ...input });

/** Các bước chờ duyệt lần lượt đi qua với payload */
function waitPath(def: WorkflowDefinition, payload: Record<string, unknown>) {
  const ids: string[] = [];
  let from = findStartNode(def).id;
  for (let guard = 0; guard < def.nodes.length; guard++) {
    const result = walkFrom(def, from, payload);
    if (result.type === "end") return ids;
    ids.push(result.node.id);
    from = result.node.id;
  }
  throw new Error("loop");
}

describe("flow-edits", () => {
  it("detects empty edits", () => {
    expect(hasFlowEdits(null)).toBe(false);
    expect(hasFlowEdits(edits({}))).toBe(false);
    expect(hasFlowEdits(edits({ removed: ["n1"] }))).toBe(true);
  });

  it("reads the legacy shape (name + approvers + mode)", () => {
    const parsed = edits({
      added: [{ id: "custom_a", after: "n1", name: "A", approvers: [principal("p1"), principal("p2")], mode: ParallelMode.Any }],
      approvers: [{ nodeId: "n2", approvers: [principal("p9")] }],
    });
    expect(parsed.added[0].node).toMatchObject({ type: NodeType.Parallel, mode: ParallelMode.Any, name: "A" });
    expect(parsed.changes[0]).toMatchObject({ nodeId: "n2", node: { type: NodeType.Approval, approver: principal("p9") } });
  });

  it("inserts a fully configured step after the given node", () => {
    const def = applyFlowEdits(
      workflow(),
      edits({
        added: [{ id: "custom_a", after: "start", node: approval("custom_a", { slaHours: 8, options: { requireSignature: true } }) }],
      }),
    );
    expect(waitPath(def, { days: 5 })).toEqual(["custom_a", "n1", "n2", "p1"]);
    expect(def.nodes.find((n) => n.id === "custom_a")).toMatchObject({ slaHours: 8, options: { requireSignature: true } });
  });

  it("chains added steps of both kinds", () => {
    const def = applyFlowEdits(
      workflow(),
      edits({
        added: [
          { id: "custom_a", after: "n1", node: approval("custom_a") },
          {
            id: "custom_b",
            after: "custom_a",
            node: {
              id: "x",
              type: NodeType.Parallel,
              mode: ParallelMode.Any,
              approvers: [principal("p2"), { type: ApproverType.DeptHead }],
            },
          },
        ],
      }),
    );
    expect(waitPath(def, { days: 2 })).toEqual(["n1", "custom_a", "custom_b", "p1"]);
    expect(def.nodes.find((n) => n.id === "custom_b")).toMatchObject({ type: NodeType.Parallel, mode: ParallelMode.Any });
  });

  it("removes a step and reconnects its incoming edges, keeping branch conditions", () => {
    const def = applyFlowEdits(editable(), edits({ removed: ["n2"] }));
    expect(def.nodes.some((n) => n.id === "n2")).toBe(false);
    expect(waitPath(def, { days: 5 })).toEqual(["n1", "p1"]);
    expect(def.edges.find((e) => e.from === "c1" && e.condition)?.to).toBe("notify1");
  });

  it("only takes the approvers when the step allows changing approvers", () => {
    const base = workflow({ requesterCanChangeApprover: true });
    const def = applyFlowEdits(base, edits({ changes: [{ nodeId: "n2", node: approval("n2", { slaHours: 1, name: "Khác" }) }] }));
    expect(def.nodes.find((n) => n.id === "n2")).toMatchObject({
      name: "Giám đốc khối",
      approver: principal("p1"),
      slaHours: 48,
      onOverdue: "REMIND_THEN_ESCALATE",
    });
    expect(base.nodes.find((n) => n.id === "n2")).toMatchObject({ approver: { type: ApproverType.SpecificUser } });
  });

  it("replaces the whole config when allowed, keeping the admin's requester flags", () => {
    const def = applyFlowEdits(
      workflow({ requesterCanEditConfig: true }),
      edits({ changes: [{ nodeId: "n2", node: approval("n2", { name: "Khác", slaHours: 4, options: { requesterCanRemove: true } }) }] }),
    );
    expect(def.nodes.find((n) => n.id === "n2")).toMatchObject({
      name: "Khác",
      slaHours: 4,
      options: { requesterCanRemove: false, requesterCanEditConfig: true },
    });
  });

  it("rejects edits on steps the workflow does not allow", () => {
    const def = workflow();
    expect(() => applyFlowEdits(def, edits({ removed: ["n1"] }))).toThrowError(FlowEditErrorCode.RemoveForbidden);
    expect(() => applyFlowEdits(def, edits({ changes: [{ nodeId: "n1", node: approval("n1") }] }))).toThrowError(
      FlowEditErrorCode.ChangeForbidden,
    );
  });

  it("rejects invalid steps, unknown steps, bad positions and removing every step", () => {
    const def = editable();
    expect(() =>
      applyFlowEdits(def, edits({ added: [{ id: "custom_a", after: "n1", node: approval("custom_a", { approver: null }) }] })),
    ).toThrowError(FlowEditErrorCode.InvalidStep);
    expect(() => applyFlowEdits(def, edits({ removed: ["c1"] }))).toThrowError(FlowEditErrorCode.UnknownStep);
    expect(() => applyFlowEdits(def, edits({ removed: ["custom_a"] }))).toThrowError(FlowEditErrorCode.UnknownStep);
    expect(() => applyFlowEdits(def, edits({ added: [{ id: "custom_a", after: "c1", node: approval("custom_a") }] }))).toThrowError(
      FlowEditErrorCode.InvalidPosition,
    );
    expect(() => applyFlowEdits(def, edits({ removed: ["n1", "n2", "p1"] }))).toThrowError(FlowEditErrorCode.NoSteps);
  });
});
