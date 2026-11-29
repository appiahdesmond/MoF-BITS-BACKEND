// Submission tracking for lifecycles run by a (non-legacy) engine definition: current status,
// who holds it, whether the viewer must act, and progress along the route actually followed
// (spec §33). Legacy lifecycles keep the module's own tracker. Read-only.
import { WorkflowEvent } from "../models/workflow.model.js";
import { WorkflowInstance, WorkflowTask } from "../models/workflowEngine.model.js";
import { ROLE_NAME } from "../utils/submissionTrack.js";
import { stageOf } from "./core.js";
import { adapterFor, stateFor } from "./engine.js";

// Progress phases: stages that are one step to the submitter (a pending and a commenced review,
// a first receipt and a resubmission) are shown as one phase.
const PHASES = [
  { key: "prep", label: "Preparation", stages: ["draft", "dadCorrection"] },
  { key: "dadReview", label: "DAD Review", stages: ["dadReview", "dadReviewing"] },
  { key: "dadApproval", label: "DAD Approval", stages: ["dadApproval"] },
  { key: "receipt", label: "Receipt by PCMED Unit Head", stages: ["pcmedReceipt", "pcmedResubmission"] },
  { key: "technical", label: "Technical Review", stages: ["officerReview", "officerReviewing", "furtherReview", "personalReview"] },
  { key: "decision", label: "Unit Head Decision", stages: ["unitHeadDecision"] },
  { key: "director", label: "Director Endorsement", stages: ["director"] },
  { key: "chief", label: "Final Approval", stages: ["chiefDirector"] },
];
const phaseOf = (stageKey) => PHASES.find((p) => p.stages.includes(stageKey))?.key ?? null;

/**
 * Engine tracking for a record, or null when it has no engine lifecycle or runs the legacy route
 * (includeLegacy: also legacy-route lifecycles, for registers that list both).
 */
export async function engineTracker(user, module, record, dir, { includeLegacy = false } = {}) {
  const instance = await WorkflowInstance.findOne({ where: { module, record_id: record.id } });
  if (!instance) return null;
  if (!includeLegacy && (instance.legacy || (await instance.getDefinitionVersion()).config.legacyAdminActions)) return null;
  const adapter = adapterFor(module);
  const state = await stateFor(user, module, record);
  const def = (await instance.getDefinitionVersion()).config;
  const stage = stageOf(def, instance.stage);
  const task = await WorkflowTask.findOne({ where: { open_instance_id: instance.id } });
  const events = await WorkflowEvent.findAll({ where: { instance_id: instance.id }, order: [["id", "ASC"]] });
  const completed = Boolean(instance.completed_at);

  // Who holds it: the assigned officer; the preparer when returned; else the role (named when only one officer can act).
  let responsible;
  if (completed) responsible = { assigned: false, name: null, role: null, officers: [], completed: true };
  else if (task?.assignee_id) responsible = { assigned: true, name: task.assignee_name, role: dir.roleName(task.assignee_id), officers: [] };
  else if (stage.key === "dadCorrection" && record.submitted_by) responsible = { assigned: true, name: record.submitted_by, role: dir.roleName(record.submitted_by_id), officers: [] };
  else {
    const officers = dir.eligible(stage.permission, record.organization, [instance.actors?.submitter].filter((id) => id && stage.lane === "DAD"));
    responsible = officers.length === 1 ? { assigned: true, name: officers[0].name, role: officers[0].role, officers } : { assigned: false, name: null, role: ROLE_NAME[stage.role] ?? stage.role, officers };
  }
  // The viewer must act when they hold an available action other than supervisory reassignment.
  const actionRequired = !completed && state.actions.some((a) => a.available && a.kind !== "reassign");

  // Progress along the route followed in the current round (since the latest submission).
  const lastSubmit = [...events].reverse().find((e) => e.action === "submit");
  const round = lastSubmit ? events.slice(events.indexOf(lastSubmit)) : events;
  const current = completed ? null : phaseOf(stage.key);
  const order = PHASES.map((p) => p.key);
  const lastReturn = stage.key === "dadCorrection" ? [...events].reverse().find((e) => e.details?.unlocked) : null;
  const personal = instance.review_mode === "personal";
  const stages = PHASES.map((p, i) => {
    const out = { key: p.key, label: p.key === "technical" && instance.review_mode ? `Technical Review (${personal ? "Unit Head, personal" : "Review Officer"})` : p.label, role: null, state: "pending", stateLabel: "Not yet reached", by: null, at: null };
    const left = round.filter((e) => p.stages.includes(e.stage_from) && !p.stages.includes(e.stage_to)).pop();
    if (p.key === "decision" && personal) return { ...out, state: "inapplicable", stateLabel: "Not applicable: the Unit Head reviewed personally" };
    if (completed || (current && i < order.indexOf(current) && stage.key !== "dadCorrection")) return { ...out, state: "completed", stateLabel: "Completed", by: left?.actor_name ?? null, at: left?.createdAt ?? null };
    if (stage.key === "dadCorrection") {
      if (p.key === "prep") return { ...out, state: "current", stateLabel: "Revision in progress", by: responsible.name, at: instance.stage_entered_at };
      if (lastReturn && phaseOf(lastReturn.stage_from) === p.key) return { ...out, state: "returned", stateLabel: "Returned for correction", by: lastReturn.actor_name, at: lastReturn.createdAt };
      return out;
    }
    if (p.key === current) return { ...out, state: "current", stateLabel: stage.name, by: responsible.name, at: instance.stage_entered_at };
    return out;
  });

  return {
    statusLabel: adapter.statusLabel(record.status),
    stageName: stage.name,
    completed,
    responsible,
    actionRequired,
    since: completed ? null : instance.stage_entered_at,
    stages,
    definition: state.definition,
    submissionVersion: instance.submission_version,
    reviewMode: instance.review_mode,
  };
}
