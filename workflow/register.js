// Central PCMED submission register (spec §20–22) and actionable-task counts (spec §34).
// Rows are the formal submissions received by PCMED within the user's scope, one row per
// lifecycle (historical versions are not repeated). Each row carries the role-specific views it
// belongs to, so KPI counts follow the authorised scope and the toolbar filters, not the page.
import { Op } from "sequelize";
import sequelize from "../config/database.js";
import { WorkPlan } from "../models/workPlan.model.js";
import { WorkflowEvent } from "../models/workflow.model.js";
import { ReviewFinding, WorkflowInstance, WorkflowTask } from "../models/workflowEngine.model.js";
import { permissionsForRole } from "../utils/permissions.js";
import { dadScope, inScope } from "../utils/dataScope.js";
import { ROLE_NAME, officerDirectory } from "../utils/submissionTrack.js";
import { stageOf } from "./core.js";
import { adapterFor, stateFor } from "./engine.js";
import { engineTracker } from "./tracker.js";

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
// Statuses a submission enters when it reaches PCMED (legacy and revised routes).
const RECEIPT = ["SubmittedToPCMED", "ReceivedByPCMED", "ResubmittedToPCMED"];
const TECHNICAL = ["officerReview", "officerReviewing", "furtherReview"];
const MODULES = { workPlan: { model: WorkPlan, label: "Work Plan", type: (r) => (r.stage === "Revised" ? "Revised Work Plan" : "Initial Work Plan"), link: (r) => `/dashboard/planning/work-plan?year=${r.year}&dad=${encodeURIComponent(r.organization)}` } };

/** The workbench view of a user, from their permissions (the same tasks, seen by role). */
export function workbenchRole(user, perms) {
  if (perms["pcmed.assign"] || perms["pcmed.decide"] || user.role === "admin") return "unitHead";
  if (perms["pcmed.endorse"]) return "director";
  if (perms["pcmed.finalApprove"]) return "chiefDirector";
  if (perms["pcmed.review"]) return "reviewOfficer";
  return null;
}

export const VIEWS = {
  unitHead: [
    ["myActions", "My Actions"],
    ["assigned", "Assigned to Officers"],
    ["returnedToDad", "Returned to DADs"],
    ["all", "All Submissions"],
  ],
  reviewOfficer: [
    ["pendingReview", "Pending Review"],
    ["underReview", "Under Review"],
    ["furtherReview", "Returned for Further Review"],
    ["submittedFindings", "Submitted Review Findings"],
  ],
  director: [
    ["awaitingEndorsement", "Awaiting Endorsement"],
    ["returned", "Returned Submissions"],
    ["forwarded", "Forwarded Submissions"],
    ["completed", "Completed Submissions"],
  ],
  chiefDirector: [
    ["pendingApproval", "Pending Final Approval"],
    ["returned", "Returned Submissions"],
    ["approved", "Approved Submissions"],
    ["history", "Historical Decisions"],
  ],
};

/** Which views a row belongs to for this user (empty: not in their register). */
function viewsOf(role, { stageKey, task, mine, completed, events, findings, userId, legacy, laneDad }) {
  const out = [];
  const acted = (actions, by = null) => events.some((e) => actions.includes(e.action) && (!by || e.actor_id === by));
  if (role === "unitHead") {
    if (mine) out.push("myActions");
    if (TECHNICAL.includes(stageKey)) out.push("assigned");
    if (laneDad && !completed && acted(["approveReturn", "returnForCorrection", "return"]) && events.some((e) => e.details?.returnedBy === "PCMED" || (e.action === "return" && ["SubmittedToPCMED", "UnderVerification"].includes(e.from_status)))) out.push("returnedToDad");
    out.push("all");
  } else if (role === "reviewOfficer") {
    const mineTask = task?.assignee_id === userId;
    if (stageKey === "officerReview" && mineTask) out.push("pendingReview");
    if (stageKey === "officerReviewing" && mineTask) out.push("underReview");
    if (stageKey === "furtherReview" && mineTask) out.push("furtherReview");
    if (findings.some((f) => f.officer_id === userId)) out.push("submittedFindings");
    // Legacy route: PCMED verification is a role queue, not an assignment.
    if (legacy && mine) out.push("pendingReview");
  } else if (role === "director") {
    if (stageKey === "director") out.push("awaitingEndorsement");
    if (stageKey !== "director" && acted(["returnToUnitHead"]) && !completed && !["chiefDirector"].includes(stageKey)) out.push("returned");
    if (stageKey === "chiefDirector") out.push("forwarded");
    if (completed && acted(["endorse"])) out.push("completed");
  } else if (role === "chiefDirector") {
    if (stageKey === "chiefDirector") out.push("pendingApproval");
    if (stageKey !== "chiefDirector" && !completed && acted(["returnToDirector"])) out.push("returned");
    if (completed && acted(["finalApprove"])) out.push("approved");
    if (acted(["finalApprove", "returnToDirector"])) out.push("history");
  }
  return [...new Set(out)];
}

/** The register for the signed-in user. */
export async function submissionRegister(user) {
  const perms = await permissionsForRole(user.role);
  const role = workbenchRole(user, perms);
  if (!role) throw fail("Your role has no Review Workbench", 403);
  const scope = await dadScope(user);
  const dir = await officerDirectory();
  const rows = [];
  for (const [module, m] of Object.entries(MODULES)) {
    const receipts = await sequelize.query(
      `SELECT entity_id AS id, MAX(created_at) AS at, COUNT(*) AS n FROM workflow_events WHERE entity_type = :module AND to_status IN (:receipt) GROUP BY entity_id`,
      { replacements: { module, receipt: RECEIPT }, type: sequelize.QueryTypes.SELECT },
    );
    if (!receipts.length) continue;
    const received = new Map(receipts.map((r) => [r.id, r]));
    const records = (await m.model.findAll({ where: { id: [...received.keys()] } })).filter((r) => inScope(scope, r.organization));
    const ids = records.map((r) => r.id);
    const [instances, tasks, events, findings] = await Promise.all([
      WorkflowInstance.findAll({ where: { module, record_id: ids } }),
      WorkflowTask.findAll({ include: [{ model: WorkflowInstance, as: "instance", where: { module, record_id: ids }, attributes: ["record_id"] }], order: [["id", "ASC"]] }),
      WorkflowEvent.findAll({ where: { entity_type: module, entity_id: ids }, attributes: ["id", "entity_id", "action", "from_status", "to_status", "stage_from", "stage_to", "actor_id", "actor_name", "details", "created_at"], order: [["id", "ASC"]] }),
      ReviewFinding.findAll({ include: [{ model: WorkflowInstance, as: "instance", where: { module, record_id: ids }, attributes: ["record_id"] }] }).catch(() => []),
    ]);
    const inst = new Map(instances.map((i) => [i.record_id, i]));
    const group = (list, key) => list.reduce((acc, x) => acc.set(key(x), [...(acc.get(key(x)) ?? []), x]), new Map());
    const tasksBy = group(tasks, (t) => t.instance.record_id);
    const eventsBy = group(events, (e) => e.entity_id);
    const findingsBy = group(findings, (f) => f.instance?.record_id);
    for (const r of records) {
      const instance = inst.get(r.id);
      if (!instance) continue;
      const eng = await engineTracker(user, module, r, dir, { includeLegacy: true });
      const def = (await instance.getDefinitionVersion()).config;
      const stage = stageOf(def, instance.stage);
      const rTasks = tasksBy.get(r.id) ?? [];
      const open = rTasks.find((t) => t.open_instance_id);
      // The Review Officer of the current submission round (none after a personal review).
      const assignedTask = [...rTasks].reverse().find((t) => TECHNICAL.includes(t.stage) && t.assignee_id && t.submission_version === instance.submission_version);
      const rEvents = eventsBy.get(r.id) ?? [];
      const legacy = Boolean(def.legacyAdminActions);
      const views = viewsOf(role, { stageKey: stage.key, task: open, mine: eng.actionRequired, completed: eng.completed, events: rEvents, findings: findingsBy.get(r.id) ?? [], userId: user.id, legacy, laneDad: stage.lane === "DAD" });
      if (!views.length) continue;
      rows.push({
        id: `${module}:${r.id}`,
        module,
        moduleLabel: m.label,
        recordId: r.id,
        reference: instance.reference,
        organization: r.organization,
        type: m.type(r),
        year: r.year,
        planningStage: r.stage,
        version: instance.submission_version || 1,
        definition: `${legacy ? "Legacy route" : "Revised route"} · v${(await instance.getDefinitionVersion()).version}`,
        legacyRoute: legacy,
        receivedAt: received.get(r.id).at,
        status: r.status,
        statusLabel: eng.statusLabel,
        stage: stage.name,
        lane: stage.lane,
        assignedOfficer: assignedTask?.assignee_name ?? null,
        assignedOfficerId: assignedTask?.assignee_id ?? null,
        currentWith: { name: eng.responsible.name, role: eng.responsible.role, assigned: eng.responsible.assigned, completed: Boolean(eng.responsible.completed) },
        stageSince: eng.since,
        dueAt: open?.due_at ?? null,
        lastActivityAt: rEvents.length ? rEvents[rEvents.length - 1].created_at : r.updated_at,
        actionRequired: eng.actionRequired,
        completed: eng.completed,
        views,
        link: m.link(r),
      });
    }
  }
  rows.sort((a, b) => Number(b.actionRequired) - Number(a.actionRequired) || new Date(b.lastActivityAt) - new Date(a.lastActivityAt));
  return { role, roleName: ROLE_NAME[user.role] ?? user.role, views: VIEWS[role].map(([key, label]) => ({ key, label })), rows };
}

/**
 * Actionable tasks for the user (sidebar indicators): open tasks they may take, each counted once.
 * Opening a submission does not clear it; completing or transferring the task does.
 */
export async function actionableCounts(user) {
  const perms = await permissionsForRole(user.role);
  const scope = await dadScope(user);
  const open = await WorkflowTask.findAll({ where: { open_instance_id: { [Op.ne]: null } }, include: [{ model: WorkflowInstance, as: "instance" }] });
  const modules = {};
  let total = 0;
  for (const t of open) {
    if (t.assignee_id ? t.assignee_id !== user.id : !perms[t.permission]) continue;
    if (!inScope(scope, t.instance.organization)) continue;
    const adapter = adapterFor(t.instance.module);
    const record = await adapter.load(user, t.instance.record_id).catch(() => null);
    if (!record) continue;
    const state = await stateFor(user, t.instance.module, record);
    if (!state.actions.some((a) => a.available && a.kind !== "reassign")) continue;
    modules[t.instance.module] = (modules[t.instance.module] ?? 0) + 1;
    total += 1;
  }
  return { total, modules };
}

/**
 * Internal review context of one submission for PCMED and executive officers: receipt, assignment
 * history, review commencement, technical findings and decisions. Not shown to DAD officers.
 */
export async function reviewContext(user, module, id) {
  const perms = await permissionsForRole(user.role);
  if (!workbenchRole(user, perms)) throw fail("The review record is internal to PCMED", 403);
  const record = await adapterFor(module).load(user, id);
  const instance = await WorkflowInstance.findOne({ where: { module, record_id: record.id } });
  if (!instance) return { received: false };
  const [tasks, findings, events] = await Promise.all([
    WorkflowTask.findAll({ where: { instance_id: instance.id }, order: [["id", "ASC"]] }),
    ReviewFinding.findAll({ where: { instance_id: instance.id }, order: [["id", "DESC"]] }),
    WorkflowEvent.findAll({ where: { instance_id: instance.id }, order: [["id", "ASC"]] }),
  ]);
  const receipt = [...events].reverse().find((e) => RECEIPT.includes(e.to_status));
  const commenced = [...events].reverse().find((e) => e.details?.reviewCommenced && (!receipt || e.id > receipt.id));
  const DECISIONS = ["approveForward", "approveReturn", "furtherReview", "returnForCorrection", "personalReviewCompleted", "returnToUnitHead", "endorse", "returnToDirector", "finalApprove"];
  return {
    received: Boolean(receipt),
    receivedAt: receipt?.createdAt ?? null,
    receivedFrom: receipt?.actor_name ?? null,
    submissionVersion: instance.submission_version,
    reviewMode: instance.review_mode,
    reviewCommencedAt: commenced?.createdAt ?? null,
    reviewCommencedBy: commenced?.actor_name ?? null,
    assignments: tasks.filter((t) => TECHNICAL.includes(t.stage) && t.assignee_id && t.assigned_at).filter((t, i, a) => i === 0 || a[i - 1].assignee_id !== t.assignee_id || a[i - 1].assigned_at?.getTime() !== t.assigned_at?.getTime()).map((t) => ({ officer: t.assignee_name, assignedBy: t.assigned_by, assignedAt: t.assigned_at, instructions: t.instructions, dueAt: t.due_at, version: t.submission_version })),
    findings: findings.map((f) => ({ id: f.id, version: f.submission_version, officer: f.officer, recommendation: f.recommendation, summary: f.summary, checklist: f.checklist, remarks: f.remarks, at: f.created_at, decision: f.decision, decidedBy: f.decided_by, decidedAt: f.decided_at, overrideReason: f.override_reason })),
    personalReview: (() => {
      const e = [...events].reverse().find((x) => x.action === "personalReviewCompleted");
      return e ? { by: e.actor_name, at: e.createdAt, version: e.submission_version, summary: e.comment, checklist: e.details?.checklist ?? null, remarks: e.details?.remarks ?? null } : null;
    })(),
    decisions: events.filter((e) => DECISIONS.includes(e.action)).map((e) => ({ id: e.id, action: e.action, by: e.actor_name, role: ROLE_NAME[e.actor_role] ?? e.actor_role, at: e.createdAt, comment: e.comment, version: e.submission_version, override: e.details?.decision?.override ?? null })),
  };
}
