// Central Workflow Engine — execution. Modules register an adapter (their records, statuses and
// record-level effects); the engine resolves the definition version, routes actions along defined
// transitions, enforces the mandatory controls, maintains tasks and assignments, writes the audit
// record and sends notifications — in that order, the state change, task and audit row in one
// transaction with the record row locked.
//
// Mandatory controls (code, not configuration): backend permission; institutional scope (the
// adapter's load); task ownership; segregation of duties on declared steps; reasons for returns
// and reassignments; administrators do not take PCMED or executive decisions (except on legacy
// definitions, which keep the earlier behaviour); stale-version refusal; idempotent requests;
// one open task per instance; append-only audit.
import crypto from "crypto";
import { Op, UniqueConstraintError } from "sequelize";
import sequelize from "../config/database.js";
import User from "../models/users.js";
import Notification from "../models/notification.model.js";
import { WorkflowEvent } from "../models/workflow.model.js";
import { ReviewFinding, WorkflowDefinition, WorkflowDefinitionVersion, WorkflowInstance, WorkflowTask } from "../models/workflowEngine.model.js";
import { permissionsForRole } from "../utils/permissions.js";
import { dadScope, inScope } from "../utils/dataScope.js";
import { ROLE_NAME, officerDirectory } from "../utils/submissionTrack.js";
import { beginAssessment, communicate, openCorrectionCount, pendingAuthorisationCount, proposeDrafts, returnProposals, unansweredCount } from "./observations.js";
import { REASON_KINDS, actionsFrom, applyActors, blockers, describeCondition, route, stageForStatus, stageOf } from "./core.js";

const fail = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** Effects the engine itself executes (tasks, assignment, findings); adapters add record effects. */
export const ENGINE_EFFECTS = ["selfAssign", "assignOfficer", "assignPreviousOfficer", "assignPreviousUnitHead", "setReviewModePersonal", "setReviewModeDelegated", "recordFindings", "decideFindings", "recordPersonalReview"];

const adapters = new Map();
export function registerAdapter(adapter) {
  adapters.set(adapter.module, adapter);
}
export function adapterFor(module) {
  const a = adapters.get(module);
  if (!a) throw fail(`The ${module} module is not connected to the workflow engine`, 404);
  return a;
}
export const registeredModules = () => [...adapters.keys()];

export const hashConfig = (config) => crypto.createHash("sha256").update(JSON.stringify(config)).digest("hex");

/* ---------- definitions ---------- */

/** The definition version a new lifecycle of `record` starts under (latest effective Active version covering its scope). */
export async function resolveDefinition(module, record, at = new Date(), transaction) {
  const adapter = adapterFor(module);
  const scope = adapter.scopeOf(record);
  const rows = await WorkflowDefinitionVersion.findAll({
    where: { status: { [Op.in]: ["Active", "Scheduled"] }, effective_from: { [Op.lte]: at } },
    include: [{ model: WorkflowDefinition, as: "definition", where: { module } }],
    order: [["effective_from", "DESC"], ["id", "DESC"]],
    transaction,
  });
  const fit = rows.find((v) => (v.config.scope?.planningStages ?? [scope.planningStage]).includes(scope.planningStage));
  if (!fit) throw fail(`No authorised workflow is in force for this ${adapter.noun}. Ask the System Administrator.`, 409);
  return fit;
}

async function versionById(id, transaction) {
  const v = await WorkflowDefinitionVersion.findByPk(id, { include: [{ model: WorkflowDefinition, as: "definition" }], transaction });
  if (!v) throw fail("Workflow definition version not found", 500);
  return v;
}

/* ---------- instance state ---------- */

async function instanceOf(module, recordId, transaction, lock = false) {
  return WorkflowInstance.findOne({ where: { module, record_id: recordId }, transaction, lock: lock && transaction ? transaction.LOCK.UPDATE : undefined });
}
const openTask = (instance, transaction) => (instance ? WorkflowTask.findOne({ where: { open_instance_id: instance.id }, transaction }) : null);

async function factsFor(adapter, record, instance, transaction, input = {}) {
  const base = await adapter.facts(record, transaction);
  const latest = instance ? await ReviewFinding.findOne({ where: { instance_id: instance.id, decision: null }, order: [["id", "DESC"]], transaction }) : null;
  const returnedByPcmed = instance ? (await WorkflowEvent.count({ where: { instance_id: instance.id, details: { returnedBy: "PCMED" } }, transaction })) > 0 : false;
  const structured = instance ? await openCorrectionCount(instance.id, transaction) : 0;
  return {
    returnedByPcmed,
    reviewMode: instance?.review_mode ?? null,
    submissionVersion: instance?.submission_version ?? 0,
    recommendation: input.recommendation ?? latest?.recommendation ?? null,
    ...base,
    // Unresolved observations: the module's own (legacy and DAD-internal) plus structured PCMED observations.
    openCorrectionObservations: (base.openCorrectionObservations ?? 0) + structured,
  };
}

const actorsOf = (instance) => ({ ...(instance?.actors ?? {}) });

/** Why the user cannot take a transition (mandatory controls + definition rules). */
function allBlockers({ def, version, transition, user, perms, task, instance, facts, reason, input }) {
  const out = blockers(def, transition, { actor: user, perms, task: task ? { assigneeId: task.assignee_id } : null, actors: actorsOf(instance), facts, reason, input });
  const lane = stageOf(def, transition.from)?.lane;
  if (user.role === "admin" && !def.legacyAdminActions && ["PCMED", "Executive"].includes(lane))
    out.push({ code: "admin", message: "Administrators configure the system; they do not take PCMED or executive decisions" });
  return out;
}

/**
 * The workflow state of a record as the user sees it: definition, stage, open task and the
 * actions with their availability (reasons when unavailable). Read-only.
 */
export async function stateFor(user, module, record, transaction) {
  const adapter = adapterFor(module);
  const instance = await instanceOf(module, record.id, transaction);
  const version = instance ? await versionById(instance.definition_version_id, transaction) : await resolveDefinition(module, record, new Date(), transaction).catch(() => null);
  if (!version) return { definition: null, stage: null, actions: [] };
  const def = version.config;
  const stage = instance ? stageOf(def, instance.stage) : stageForStatus(def, record.status);
  const task = await openTask(instance, transaction);
  const perms = await permissionsForRole(user.role);
  const facts = await factsFor(adapter, record, instance, transaction);
  const actions = [];
  for (const action of stage ? actionsFrom(def, stage.key) : []) {
    const r = route(def, stage.key, action, facts);
    const t = r.transition ?? def.transitions.find((x) => x.from === stage.key && x.action === action);
    const reasons = r.error ? [{ code: r.error, message: "No route applies to this submission" }] : allBlockers({ def, version, transition: t, user, perms, task, instance, facts });
    // Actions of other roles are not offered at all; unavailable own actions are explained.
    if (reasons.some((x) => x.code === "permission")) continue;
    actions.push({
      action,
      label: t.label,
      kind: t.kind,
      to: stageOf(def, t.to)?.name ?? t.to,
      available: !reasons.length,
      reasons: reasons.map((x) => x.message),
      requiresReason: REASON_KINDS.has(t.kind) || Boolean(t.requiresReason),
      needsOfficer: ["assign", "reassign"].includes(t.kind),
      needsFindings: asList(t.effects).includes("recordFindings"),
      decidesFindings: asList(t.effects).includes("decideFindings"),
    });
  }
  return {
    definition: { id: version.definition_id, versionId: version.id, reference: version.definition?.reference, name: version.definition?.name, version: version.version, legacy: Boolean(instance?.legacy), legacyRoute: Boolean(def.legacyAdminActions) },
    instanceId: instance?.id ?? null,
    reference: instance?.reference ?? adapter.reference(record),
    stage: stage ? { key: stage.key, name: stage.name, lane: stage.lane, type: stage.type, enteredAt: instance?.stage_entered_at ?? null, timelineDays: stage.timelineDays ?? null } : null,
    submissionVersion: instance?.submission_version ?? 0,
    reviewMode: instance?.review_mode ?? null,
    task: task ? { id: task.id, assigneeId: task.assignee_id, assignee: task.assignee_name, assigneeRole: task.assignee_id ? null : (ROLE_NAME[stage?.role] ?? stage?.role), assignedBy: task.assigned_by, assignedAt: task.assigned_at, startedAt: task.started_at, dueAt: task.due_at, instructions: task.instructions } : null,
    completed: Boolean(instance?.completed_at),
    actions,
  };
}

/** Officers who may receive an assignment for a record, with their open workload. */
export async function eligibleOfficers(user, module, recordId) {
  const adapter = adapterFor(module);
  const record = await adapter.load(user, recordId);
  const instance = await instanceOf(module, record.id);
  if (!instance) throw fail("This submission has not reached PCMED", 409);
  const version = await versionById(instance.definition_version_id);
  const target = version.config.stages.find((s) => s.key === "officerReview") ?? version.config.stages.find((s) => s.assignment === "assignee");
  const dir = await officerDirectory();
  const actors = actorsOf(instance);
  const officers = dir.eligible(target.permission, record.organization, [user.id, actors.submitter].filter(Boolean)).filter((o) => o.id !== user.id);
  const open = await WorkflowTask.findAll({ where: { assignee_id: officers.map((o) => o.id), completed_at: null }, attributes: ["assignee_id"], raw: true });
  const load = new Map();
  for (const t of open) load.set(t.assignee_id, (load.get(t.assignee_id) ?? 0) + 1);
  const task = await openTask(instance);
  return officers.map((o) => ({ ...o, openReviews: load.get(o.id) ?? 0, current: task?.assignee_id === o.id, previous: actors.reviewOfficer === o.id }));
}

/* ---------- perform ---------- */

/**
 * Take `action` on a record. Returns { record, event }. Throws 403 (not permitted), 409 (the
 * submission moved on, stale version, or blocked by a rule) or 400 (missing input).
 *   opts: { reason, input: { officerId, recommendation, summary, checklist, remarks, overrideReason, instructions, dueAt },
 *           requestKey, submissionVersion, revision }
 */
export async function perform(user, module, recordId, action, opts = {}) {
  const adapter = adapterFor(module);
  const input = opts.input ?? {};
  const reason = String(opts.reason ?? "").trim();
  if (opts.requestKey) {
    const done = await WorkflowEvent.findOne({ where: { request_key: String(opts.requestKey).slice(0, 100) } });
    if (done) return { record: await adapter.load(user, recordId), event: done, replay: true };
  }
  let result;
  try {
    result = await sequelize.transaction(async (transaction) => {
      const record = await adapter.load(user, recordId, transaction); // row locked, scope checked
      let instance = await instanceOf(module, record.id, transaction, true);
      const version = instance ? await versionById(instance.definition_version_id, transaction) : await resolveDefinition(module, record, new Date(), transaction);
      const def = version.config;
      const stageKey = instance ? instance.stage : stageForStatus(def, record.status)?.key;
      if (!stageKey) throw fail(`This ${adapter.noun} is at a status the workflow does not recognise`, 409);
      const stage = stageOf(def, stageKey);
      if (record.status !== stage.status) throw fail(`The ${adapter.noun}'s status and workflow stage disagree; reconciliation is needed`, 409, { code: "reconcile" });
      if (opts.submissionVersion !== undefined && instance && Number(opts.submissionVersion) !== instance.submission_version)
        throw fail(`This decision was prepared on submission version ${opts.submissionVersion}, but version ${instance.submission_version} is now current. Reload and check it.`, 409, { code: "staleVersion" });

      const facts = await factsFor(adapter, record, instance, transaction, input);
      const r = route(def, stageKey, action, facts);
      if (r.error === "notPermitted") throw fail(`“${action}” is not an action of the ${stage.name} stage. The submission may have moved on; reload it.`, 409, { code: "conflict", stage: stage.name });
      if (r.error) throw fail("No authorised route applies to this submission", 409, { code: "noRoute" });
      const t = r.transition;
      const perms = await permissionsForRole(user.role);
      const task = await openTask(instance, transaction);
      const reasons = allBlockers({ def, version, transition: t, user, perms, task, instance, facts, reason, input });
      if (reasons.length) {
        const code = reasons[0].code;
        throw fail(reasons[0].message, ["permission", "notAssigned", "sod", "admin"].includes(code) ? 403 : code === "reason" || code === "officer" ? 400 : 409, { code, reasons: reasons.map((x) => x.message) });
      }
      if ((REASON_KINDS.has(t.kind) || t.requiresReason) && !reason) throw fail("Give the reason for this action", 400, { code: "reason" });
      if (adapter.checkStale) adapter.checkStale(record, t, opts);

      const now = new Date();
      const from = record.status;
      const toStage = stageOf(def, t.to);
      const ctx = { user, record, transition: t, def, now, reason, input, transaction, changes: {}, details: {}, extraEvents: [], after: [], state: null };
      if (!instance) {
        instance = await WorkflowInstance.create(
          { definition_version_id: version.id, module, record_id: record.id, reference: adapter.reference(record), organization: record.organization ?? null, stage: stageKey, stage_entered_at: now, submission_version: 0, actors: {} },
          { transaction },
        );
      }
      ctx.instance = instance;
      if (t.kind !== "return" && adapter.guardForward) await adapter.guardForward(ctx);
      // Correction Required observations communicated to the DAD need a response before resubmission.
      if (t.actorRef === "submitter" && (await unansweredCount(instance.id, transaction)))
        throw fail("Respond to every Correction Required observation before resubmitting", 400, { code: "observationsUnanswered" });

      // Record effects (adapter), then engine effects (tasks, assignment, findings).
      for (const e of asList(t.effects)) if (!ENGINE_EFFECTS.includes(e)) await adapter.effect(e, ctx);
      const assignee = await engineEffects(ctx, task, facts);
      // Observations follow the route: communicated on a formal return to the DAD; responses
      // assessed once PCMED review of the resubmission commences.
      if (t.kind === "return" && stage.lane !== "DAD" && toStage.lane === "DAD") ctx.details.observationsCommunicated = await communicate(instance, user, now, transaction);
      if (t.kind === "commence" && toStage.lane === "PCMED") await beginAssessment(instance.id, transaction);

      // State change: record status + revision, instance stage, actors, review mode.
      await adapter.applyStatus(ctx, toStage.status);
      const actors = applyActors(actorsOf(instance), t, user.id);
      const instanceChanges = { stage: toStage.key, stage_entered_at: now, actors, ...(ctx.instanceChanges ?? {}) };
      if (toStage.type === "end") instanceChanges.completed_at = now;
      await instance.update(instanceChanges, { transaction });

      // Tasks: close the open one, open the next (end stages have none).
      if (task) await task.update({ open_instance_id: null, completed_at: now, completed_by_id: user.id, completed_by: user.name, outcome: action }, { transaction });
      let next = null;
      if (toStage.type === "userTask") {
        const assignedNow = Boolean(assignee) && ["assign", "reassign"].includes(t.kind);
        const sameOfficer = Boolean(assignee && task?.assignee_id === assignee.id && !assignedNow);
        next = await WorkflowTask.create(
          {
            instance_id: instance.id,
            open_instance_id: instance.id,
            stage: toStage.key,
            role: toStage.role,
            permission: toStage.permission,
            assignee_id: assignee?.id ?? null,
            assignee_name: assignee?.name ?? null,
            assigned_by_id: assignee ? (assignedNow ? user.id : (task?.assigned_by_id ?? user.id)) : null,
            assigned_by: assignee ? (assignedNow ? user.name : (task?.assigned_by ?? user.name)) : null,
            assigned_at: assignee ? (assignedNow || !task?.assigned_at ? now : task.assigned_at) : null,
            // Instructions and due date belong to an assignment: kept while the same officer continues it.
            instructions: assignedNow ? String(input.instructions ?? "").trim() || null : sameOfficer ? task.instructions : null,
            due_at: assignedNow && input.dueAt ? new Date(input.dueAt) : sameOfficer ? task.due_at : toStage.timelineDays ? new Date(now.getTime() + toStage.timelineDays * 864e5) : null,
            started_at: t.kind === "commence" ? now : null,
            submission_version: instance.submission_version,
          },
          { transaction },
        );
      }

      // Audit: distinct events first (e.g. a personal technical review), then the decision.
      const base = { instance_id: instance.id, definition_version_id: version.id, submission_version: instance.submission_version, organization: record.organization ?? null, actor_id: user.id, actor_name: user.name, actor_role: user.role };
      for (const x of ctx.extraEvents)
        await WorkflowEvent.create({ ...base, entity_type: module, entity_id: record.id, action: x.action, from_status: from, to_status: from, stage_from: stageKey, stage_to: stageKey, comment: x.comment ?? null, details: x.details ?? null }, { transaction });
      const event = await WorkflowEvent.create(
        {
          ...base,
          entity_type: module,
          entity_id: record.id,
          action,
          from_status: from,
          to_status: toStage.status,
          stage_from: stageKey,
          stage_to: toStage.key,
          comment: reason || ctx.comment || null,
          responsible_before_id: task?.assignee_id ?? null,
          responsible_after_id: next?.assignee_id ?? null,
          request_key: opts.requestKey ? String(opts.requestKey).slice(0, 100) : null,
          details: {
            ...ctx.details,
            transition: t.key,
            definition: `${version.definition?.reference} v${version.version}`,
            stage: { from: stage.name, to: toStage.name },
            ...(t.condition ? { rule: describeCondition(t.condition) } : {}),
            ...(t.kind === "return" && stage.lane !== "DAD" && toStage.lane === "DAD" ? { returnedBy: "PCMED" } : {}),
            ...(next?.assignee_id ? { assignedTo: next.assignee_name } : {}),
          },
        },
        { transaction },
      );
      return { record, event, t, instance, next, version };
    });
  } catch (error) {
    // A retried request that raced its first attempt: the first one recorded the decision.
    if (error instanceof UniqueConstraintError && opts.requestKey) {
      const done = await WorkflowEvent.findOne({ where: { request_key: String(opts.requestKey).slice(0, 100) } });
      if (done) return { record: await adapter.load(user, recordId), event: done, replay: true };
    }
    if (error instanceof UniqueConstraintError && error.fields?.open_instance_id !== undefined)
      throw fail("Another officer acted on this submission at the same moment. Reload to see its current position.", 409, { code: "conflict" });
    throw error;
  }
  // Notifications after commit: a failure is logged and reconciled, never undoing the decision.
  await notify(adapter, result).catch((error) => console.error("Workflow notification failed:", error));
  return result;
}

/** Task, assignment and findings effects. Returns the officer the next task is assigned to (or null). */
async function engineEffects(ctx, task, facts) {
  const { user, transition: t, input, transaction, instance, record, def, now } = ctx;
  const fx = new Set(asList(t.effects));
  let assignee = null;
  if (fx.has("setReviewModePersonal")) ctx.instanceChanges = { ...(ctx.instanceChanges ?? {}), review_mode: "personal" };
  if (fx.has("setReviewModeDelegated")) ctx.instanceChanges = { ...(ctx.instanceChanges ?? {}), review_mode: "delegated" };
  if (fx.has("selfAssign")) assignee = { id: user.id, name: user.name };
  if (fx.has("assignOfficer")) {
    const id = Number(input.officerId);
    if (!id) throw fail("Choose the officer to assign", 400, { code: "officer" });
    if (task?.assignee_id === id) throw fail("The submission is already assigned to this officer", 409);
    const target = stageOf(def, t.to);
    const dir = await officerDirectory();
    const officer = dir.eligible(target.permission, record.organization, [user.id, instance.actors?.submitter].filter(Boolean)).find((o) => o.id === id);
    if (!officer) throw fail("This officer is not eligible: they must be an active Review Officer whose scope covers this DAD", 400, { code: "officer" });
    assignee = { id: officer.id, name: officer.name };
    ctx.details.assignment = { officer: officer.name, previousOfficer: task?.assignee_name ?? null, instructions: String(input.instructions ?? "").trim() || null, dueAt: input.dueAt ?? null };
  }
  if (fx.has("assignPreviousOfficer") || fx.has("assignPreviousUnitHead")) {
    const ref = fx.has("assignPreviousOfficer") ? "reviewOfficer" : "unitHead";
    const id = instance.actors?.[ref];
    const u = id ? await User.findByPk(id, { attributes: ["id", "name", "status"], transaction }) : null;
    if (!u || u.status !== "active") throw fail(`The ${ref === "reviewOfficer" ? "Review Officer" : "Unit Head"} who reviewed it is no longer active; reassign the review instead`, 409);
    assignee = { id: u.id, name: u.name };
  }
  // Commencing keeps the assignment; the next task carries the same officer.
  if (t.kind === "commence" && !assignee && task?.assignee_id) assignee = { id: task.assignee_id, name: task.assignee_name };
  if (fx.has("recordFindings")) {
    const summary = String(input.summary ?? "").trim();
    if (!["ReturnForCorrection", "RecommendApproval"].includes(input.recommendation)) throw fail("Choose the review recommendation", 400, { code: "recommendation" });
    if (!summary) throw fail("Give a review summary", 400, { code: "summary" });
    if (input.checklist && (typeof input.checklist !== "object" || Array.isArray(input.checklist))) throw fail("Invalid review checklist", 400);
    const unchecked = Object.entries(input.checklist ?? {}).filter(([, v]) => v !== true);
    if (input.recommendation === "RecommendApproval" && unchecked.length) throw fail("Complete every review check before recommending approval", 400, { code: "checklist" });
    ctx.details.observationsProposed = await proposeDrafts(instance.id, user.id, transaction);
    const f = await ReviewFinding.create(
      { instance_id: instance.id, task_id: task.id, submission_version: instance.submission_version, officer_id: user.id, officer: user.name, recommendation: input.recommendation, summary, checklist: input.checklist ?? null, remarks: String(input.remarks ?? "").trim() || null },
      { transaction },
    );
    ctx.details.findings = { id: f.id, recommendation: input.recommendation, openObservations: facts.openCorrectionObservations };
    ctx.comment = summary;
  }
  if (fx.has("decideFindings")) {
    const f = await ReviewFinding.findOne({ where: { instance_id: instance.id, decision: null }, order: [["id", "DESC"]], transaction });
    if (!f) throw fail("There are no review findings awaiting a decision", 409);
    const pending = await pendingAuthorisationCount(instance.id, transaction);
    if (pending && t.action !== "furtherReview") throw fail(`Decide on the ${pending} proposed observation${pending === 1 ? "" : "s"} (authorise, amend or reject) first`, 409, { code: "observationsPending" });
    if (t.action === "furtherReview") await returnProposals(instance.id, transaction);
    const agrees = (t.action === "approveForward" && f.recommendation === "RecommendApproval") || (t.action === "approveReturn" && f.recommendation === "ReturnForCorrection");
    const override = String(input.overrideReason ?? "").trim();
    if (["approveForward", "approveReturn"].includes(t.action) && !agrees && !override) throw fail("Give the reason for departing from the Review Officer's recommendation", 400, { code: "override" });
    await f.update({ decision: t.action, decided_by_id: user.id, decided_by: user.name, decided_at: now, override_reason: agrees ? null : override || null }, { transaction });
    ctx.details.decision = { findingsId: f.id, recommendation: f.recommendation, decision: t.action, override: !agrees && ["approveForward", "approveReturn"].includes(t.action) ? override : null };
  }
  if (fx.has("recordPersonalReview")) {
    // The Unit Head's own review: checklist and remarks recorded with the decision (approval needs every check passed).
    if (input.checklist !== undefined && (typeof input.checklist !== "object" || Array.isArray(input.checklist) || input.checklist === null)) throw fail("Invalid review checklist", 400);
    if (t.action === "approveForward" && Object.values(input.checklist ?? {}).some((v) => v !== true)) throw fail("Complete every review check before approving the review", 400, { code: "checklist" });
    const remarks = String(input.remarks ?? "").trim().slice(0, 4000) || null;
    ctx.extraEvents.push({ action: "personalReviewCompleted", comment: String(input.summary ?? "").trim() || remarks || "Technical review completed by the Unit Head", details: { reviewMode: "personal", openObservations: facts.openCorrectionObservations, checklist: input.checklist ?? null, remarks } });
  }
  return assignee;
}

/* ---------- notifications ---------- */

async function notify(adapter, { record, event, t, next, replay }) {
  if (replay || !t?.notify) return;
  const n = t.notify;
  const message = n.message.replace("{actor}", event.actor_name ?? "BITS").replace("{record}", adapter.label(record)).replace("{reason}", event.comment ?? "").slice(0, 255);
  let ids = [];
  if (n.to === "assignee") ids = next?.assignee_id ? [next.assignee_id] : [];
  else if (n.to === "permission") {
    const roles = [];
    for (const role of (await User.findAll({ attributes: ["role"], group: ["role"], raw: true })).map((r) => r.role)) if (role !== "admin" && (await permissionsForRole(role))[n.permission]) roles.push(role);
    const users = await User.findAll({ where: { role: roles, status: "active" } });
    for (const u of users) if (inScope(await dadScope(u), record.organization)) ids.push(u.id);
  }
  ids = [...new Set(ids)].filter((id) => id !== event.actor_id);
  if (!ids.length) return;
  await Notification.bulkCreate(
    ids.map((userId) => ({ userId, organization: record.organization ?? "", actorId: event.actor_id, entityType: event.entity_type, entityId: record.id, event: n.event, message, dedupe_key: `wf:${event.id}:${userId}` })),
    { ignoreDuplicates: true },
  );
}

/* ---------- reads for registers ---------- */

/** A record's workflow events with engine context (oldest first). */
export async function instanceEvents(module, recordId) {
  return WorkflowEvent.findAll({ where: { entity_type: module, entity_id: recordId }, order: [["id", "ASC"]] });
}
