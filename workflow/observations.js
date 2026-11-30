// Structured PCMED review observations (spec §27–30) for lifecycles on a revised engine route.
//
//   Draft → Pending Authorisation → Authorised → Communicated → Responded → Under Assessment
//         → Resolved | Reopened (communicated again on the next return)        (+ Withdrawn, Rejected)
//
// - A Review Officer raises observations during review (Draft); submitting findings puts them
//   to the Unit Head (Pending Authorisation). The Unit Head authorises, amends, rejects or
//   withdraws them, and may raise authorised observations directly.
// - Only authorised observations are communicated, when PCMED formally returns the submission.
//   Draft and pending observations, rejections and internal remarks stay within PCMED.
// - DAD officers respond (amended, or justified without amendment) but never resolve.
//   Correction Required observations need a response before the DAD can resubmit.
// - The Review Officer (or the Unit Head reviewing) assesses responses: resolve or reopen.
// - Earlier wordings, responses and assessments are kept in review_observation_history; an
//   observation already communicated is revised visibly, never silently.
import { Op } from "sequelize";
import sequelize from "../config/database.js";
import { WorkflowEvent } from "../models/workflow.model.js";
import { ReviewObservation, ReviewObservationHistory, WorkflowInstance, WorkflowTask } from "../models/workflowEngine.model.js";
import { permissionsForRole } from "../utils/permissions.js";
import { ROLE_NAME } from "../utils/submissionTrack.js";
import { stageOf } from "./core.js";
import { adapterFor } from "./engine.js";

const fail = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const OPEN = ["Draft", "PendingAuthorisation", "Authorised", "Communicated", "Responded", "UnderAssessment", "Reopened"];
const CLOSED = ["Resolved", "Withdrawn", "Rejected"];
const PCMED_VIEW = ["pcmed.review", "pcmed.assign", "pcmed.decide", "pcmed.endorse", "pcmed.finalApprove"];
const text = (v, max, name) => {
  const s = String(v ?? "").trim();
  if (s.length > max) throw fail(`${name} is limited to ${max} characters`);
  return s;
};

/* ---------- hooks called by the engine inside its transaction ---------- */

/** Unresolved Correction Required observations of a lifecycle (blocks approval recommendations and onward submission). */
export const openCorrectionCount = (instanceId, transaction) => ReviewObservation.count({ where: { instance_id: instanceId, category: "CorrectionRequired", status: OPEN }, transaction });

/** Observations proposed by a Review Officer and not yet decided by the Unit Head. */
export const pendingAuthorisationCount = (instanceId, transaction) => ReviewObservation.count({ where: { instance_id: instanceId, status: "PendingAuthorisation" }, transaction });

/** Communicated Correction Required observations the DAD has not answered (blocks resubmission). */
export const unansweredCount = (instanceId, transaction) => ReviewObservation.count({ where: { instance_id: instanceId, category: "CorrectionRequired", status: "Communicated" }, transaction });

async function history(o, kind, payload, user, transaction, reason = null) {
  await ReviewObservationHistory.create({ observation_id: o.id, kind, payload, reason, by: user?.name ?? null, by_id: user?.id ?? null, submission_version: o.submission_version }, { transaction });
}
async function event(o, action, user, comment, details, transaction) {
  await WorkflowEvent.create(
    { entity_type: o.module, entity_id: o.record_id, organization: null, action, from_status: null, to_status: null, comment: comment || null, actor_id: user?.id ?? null, actor_name: user?.name ?? null, actor_role: user?.role ?? null, instance_id: o.instance_id, details: { observation: o.reference, ...details } },
    { transaction },
  );
}

/** Findings submitted: the officer's draft observations go to the Unit Head for authorisation. */
export async function proposeDrafts(instanceId, officerId, transaction) {
  const [n] = await ReviewObservation.update({ status: "PendingAuthorisation" }, { where: { instance_id: instanceId, raised_by_id: officerId, status: "Draft" }, transaction });
  return n;
}

/** Further review requested: proposals not yet decided go back to the officer as drafts. */
export async function returnProposals(instanceId, transaction) {
  await ReviewObservation.update({ status: "Draft" }, { where: { instance_id: instanceId, status: "PendingAuthorisation" }, transaction });
}

/** Formal return to the DAD: authorised (and reopened) observations are communicated; the rest stay internal. */
export async function communicate(instance, user, now, transaction) {
  const rows = await ReviewObservation.findAll({ where: { instance_id: instance.id, status: ["Authorised", "Reopened"] }, transaction });
  for (const o of rows) {
    if (o.status === "Reopened" && o.response) await history(o, "response", { responseType: o.response_type, response: o.response, evidence: o.response_evidence, by: o.responded_by, at: o.responded_at }, user, transaction);
    await o.update({ status: "Communicated", communicated_at: now, communicated_by: user.name, communicated_version: instance.submission_version, response_type: null, response: null, response_evidence: null, responded_by: null, responded_by_id: null, responded_at: null }, { transaction });
  }
  return rows.map((o) => o.reference);
}

/** PCMED review of a resubmission commenced: the DAD's responses are now under assessment. */
export async function beginAssessment(instanceId, transaction) {
  await ReviewObservation.update({ status: "UnderAssessment" }, { where: { instance_id: instanceId, status: "Responded" }, transaction });
}

/* ---------- requests ---------- */

/** The record, its lifecycle and what the user may do with observations now. */
async function context(user, module, recordId, transaction) {
  const adapter = adapterFor(module);
  const record = await adapter.load(user, recordId, transaction);
  const instance = await WorkflowInstance.findOne({ where: { module, record_id: record.id }, transaction });
  if (!instance) throw fail("This submission has no review observations", 404);
  const def = (await instance.getDefinitionVersion({ transaction })).config;
  if (def.legacyAdminActions) throw fail("Observations on the legacy route are recorded on the work plan itself", 409);
  const stage = stageOf(def, instance.stage);
  const task = await WorkflowTask.findOne({ where: { open_instance_id: instance.id }, transaction });
  const perms = await permissionsForRole(user.role);
  const mineTask = task?.assignee_id === user.id;
  const can = {
    view: user.role === "admin" || PCMED_VIEW.some((p) => perms[p]),
    officer: stage.key === "officerReviewing" && mineTask && Boolean(perms["pcmed.review"]),
    unitHead: Boolean(perms["pcmed.decide"]) && user.role !== "admin" && (stage.key === "unitHeadDecision" || (stage.key === "personalReview" && mineTask)),
    respond: stage.key === "dadCorrection" && Boolean(perms[adapter.editPermission ?? `${module}.edit`]),
  };
  can.raise = can.officer || can.unitHead;
  can.assess = can.officer || (can.unitHead && stage.key === "personalReview") || (can.unitHead && stage.key === "unitHeadDecision");
  return { adapter, record, instance, stage, can, perms };
}

const dto = (o, internal) => ({
  id: o.id,
  reference: o.reference,
  version: o.submission_version,
  targetType: o.target_type,
  targetId: o.target_id,
  targetLabel: o.target_label,
  field: o.field,
  fieldKey: o.field_key,
  submittedValue: o.submitted_value,
  category: o.category,
  finding: o.finding,
  correctiveAction: o.corrective_action,
  evidenceReference: o.evidence_reference,
  status: o.status,
  textVersion: o.text_version,
  raisedBy: o.raised_by,
  raisedByRole: ROLE_NAME[o.raised_by_role] ?? o.raised_by_role,
  raisedAt: o.created_at,
  authorisedBy: o.authorised_by,
  authorisedAt: o.authorised_at,
  communicatedAt: o.communicated_at,
  communicatedVersion: o.communicated_version,
  responseType: o.response_type,
  response: o.response,
  responseEvidence: o.response_evidence,
  respondedBy: o.responded_by,
  respondedAt: o.responded_at,
  assessment: o.assessment,
  assessedBy: o.assessed_by,
  assessedAt: o.assessed_at,
  closedReason: internal || o.status === "Withdrawn" ? o.closed_reason : null,
  closedBy: o.closed_by,
  closedAt: o.closed_at,
  history: (o.history ?? [])
    // DAD officers see earlier communicated wordings and their own earlier responses, not internal drafts.
    .filter((h) => internal || (h.kind === "text" && h.payload.communicated) || h.kind === "response" || (h.kind === "assessment" && h.payload.communicated))
    .map((h) => ({ kind: h.kind, payload: h.payload, reason: internal ? h.reason : h.kind === "text" ? h.reason : null, by: h.by, at: h.created_at, version: h.submission_version })),
});

/** Observations of a submission as the user may see them, with what they may do. */
export async function listObservations(user, module, recordId) {
  const { instance, stage, can } = await context(user, module, recordId);
  const rows = await ReviewObservation.findAll({ where: { instance_id: instance.id }, include: [{ model: ReviewObservationHistory, as: "history" }], order: [["id", "ASC"], [{ model: ReviewObservationHistory, as: "history" }, "id", "ASC"]] });
  const internal = can.view;
  const visible = internal ? rows : rows.filter((o) => o.communicated_at && !["Draft", "PendingAuthorisation", "Rejected"].includes(o.status));
  return {
    internal,
    stage: stage.name,
    submissionVersion: instance.submission_version,
    can: { raise: can.raise, authorise: can.unitHead, withdraw: can.unitHead, assess: can.assess, respond: can.respond, unitHead: can.unitHead },
    observations: visible.map((o) => dto(o, internal)),
    counts: {
      openCorrection: rows.filter((o) => o.category === "CorrectionRequired" && OPEN.includes(o.status)).length,
      pendingAuthorisation: rows.filter((o) => o.status === "PendingAuthorisation").length,
      toCommunicate: rows.filter((o) => ["Authorised", "Reopened"].includes(o.status)).length,
      unanswered: rows.filter((o) => o.category === "CorrectionRequired" && o.status === "Communicated").length,
    },
  };
}

/** The affected record must belong to this submission; its label is taken from the record. */
async function target(adapter, record, body, transaction) {
  const type = body.targetType ?? "plan";
  if (type === "plan") return { target_type: "plan", target_id: null, target_label: adapter.label(record), field_key: null, submitted_value: null };
  if (!adapter.recordLabel) throw fail("Records of this module cannot be referenced", 400);
  const label = await adapter.recordLabel(record, type, Number(body.targetId), transaction);
  if (!label) throw fail("The affected record is not part of this submission", 400);
  const out = { target_type: type, target_id: Number(body.targetId), target_label: label.slice(0, 300), field_key: null, submitted_value: null };
  // Cell-level: a known field of that record; its label and the submitted value come from the record.
  if (body.fieldKey) {
    const f = adapter.observableFields?.[type]?.[body.fieldKey];
    if (!f) throw fail("That field cannot carry an observation", 400);
    out.field_key = body.fieldKey;
    out.field = f;
    out.submitted_value = (await adapter.fieldValue(record, type, Number(body.targetId), body.fieldKey, transaction))?.slice(0, 4000) ?? null;
  }
  return out;
}

function fields(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.category !== undefined) {
    if (!["CorrectionRequired", "Advisory"].includes(body.category)) throw fail("Choose the category: Correction Required or Advisory");
    out.category = body.category;
  }
  if (!partial || body.finding !== undefined) {
    out.finding = text(body.finding, 4000, "The review finding");
    if (!out.finding) throw fail("Describe the review finding");
  }
  if (!partial || body.correctiveAction !== undefined) {
    out.corrective_action = text(body.correctiveAction, 4000, "The required action") || null;
    if (!out.corrective_action) throw fail("State the required action");
  }
  if (!partial || body.field !== undefined) out.field = text(body.field, 100, "The field") || null;
  if (!partial || body.evidenceReference !== undefined) out.evidence_reference = text(body.evidenceReference, 300, "The evidence reference") || null;
  return out;
}

export async function raiseObservation(user, module, recordId, body) {
  return sequelize.transaction(async (transaction) => {
    const { adapter, record, instance, can } = await context(user, module, recordId, transaction);
    if (!can.raise) throw fail("Observations are raised by the officer conducting the review, or by the Unit Head when deciding", 403);
    const values = { ...fields(body), ...(await target(adapter, record, body, transaction)) };
    const n = (await ReviewObservation.count({ where: { instance_id: instance.id }, transaction })) + 1;
    const now = new Date();
    const o = await ReviewObservation.create(
      {
        ...values,
        reference: `OBS-${instance.reference}-${String(n).padStart(2, "0")}`,
        instance_id: instance.id,
        module,
        record_id: record.id,
        submission_version: instance.submission_version,
        // The Unit Head's own observations need no further authorisation.
        status: can.unitHead ? "Authorised" : "Draft",
        raised_by: user.name,
        raised_by_id: user.id,
        raised_by_role: user.role,
        ...(can.unitHead ? { authorised_by: user.name, authorised_by_id: user.id, authorised_at: now } : {}),
      },
      { transaction },
    );
    await event(o, "observationRaised", user, o.finding, { category: o.category, target: o.target_label, status: o.status }, transaction);
    return o.id;
  }).then(() => listObservations(user, module, recordId));
}

async function loadObservation(user, id, transaction) {
  const o = await ReviewObservation.findByPk(id, { transaction, lock: transaction.LOCK.UPDATE });
  if (!o) throw fail("Observation not found", 404);
  const ctx = await context(user, o.module, o.record_id, transaction);
  if (ctx.instance.id !== o.instance_id) throw fail("Observation not found", 404);
  return { o, ...ctx };
}

/** Edit: the author while it is a draft; the Unit Head at any open status, with a reason once proposed. */
export async function amendObservation(user, id, body) {
  let where;
  await sequelize.transaction(async (transaction) => {
    const { o, can, adapter, record } = await loadObservation(user, id, transaction);
    where = o;
    const author = o.status === "Draft" && o.raised_by_id === user.id && can.raise;
    if (!author && !(can.unitHead && OPEN.includes(o.status))) throw fail("You cannot amend this observation at its current status", 403);
    const reason = text(body.reason, 2000, "The reason");
    if (!author && !reason) throw fail("Give the reason for amending the observation");
    if (["Communicated", "Responded", "UnderAssessment"].includes(o.status)) throw fail("This observation is with the DAD; withdraw it and raise a new one, or amend it after assessment (reopen)", 409);
    const before = { category: o.category, finding: o.finding, correctiveAction: o.corrective_action, field: o.field, evidenceReference: o.evidence_reference, target: o.target_label, communicated: Boolean(o.communicated_at), textVersion: o.text_version };
    const values = { ...fields(body, { partial: true }) };
    if (body.targetType !== undefined) Object.assign(values, await target(adapter, record, body, transaction));
    await history(o, "text", before, user, transaction, reason || "Draft revised by its author");
    await o.update({ ...values, text_version: o.text_version + 1 }, { transaction });
    await event(o, "observationAmended", user, reason || null, { textVersion: o.text_version, communicatedBefore: before.communicated }, transaction);
  });
  return listObservations(user, where.module, where.record_id);
}

/** Unit Head decisions on proposed observations: authorise, or reject with a justification. */
export async function decideObservation(user, id, { decision, reason }) {
  let o;
  await sequelize.transaction(async (transaction) => {
    const ctx = await loadObservation(user, id, transaction);
    o = ctx.o;
    if (!ctx.can.unitHead) throw fail("Only the Unit Head decides on proposed observations", 403);
    if (!["PendingAuthorisation", "Draft"].includes(o.status) || o.raised_by_id === user.id) throw fail("Only observations proposed by a Review Officer await your decision", 409);
    if (o.status === "Draft") throw fail("The Review Officer has not yet submitted this observation", 409);
    const why = text(reason, 2000, "The justification");
    if (decision === "authorise") {
      await o.update({ status: "Authorised", authorised_by: user.name, authorised_by_id: user.id, authorised_at: new Date() }, { transaction });
      await event(o, "observationAuthorised", user, why || null, null, transaction);
    } else if (decision === "reject") {
      if (!why) throw fail("Give the justification for rejecting the observation");
      await history(o, "status", { from: o.status, to: "Rejected" }, user, transaction, why);
      await o.update({ status: "Rejected", closed_reason: why, closed_by: user.name, closed_at: new Date() }, { transaction });
      await event(o, "observationRejected", user, why, null, transaction);
    } else throw fail("Unknown decision");
  });
  return listObservations(user, o.module, o.record_id);
}

/** Formal withdrawal with justification (Unit Head). A communicated observation stays visible to the DAD as withdrawn. */
export async function withdrawObservation(user, id, { reason }) {
  let o;
  await sequelize.transaction(async (transaction) => {
    const ctx = await loadObservation(user, id, transaction);
    o = ctx.o;
    if (!ctx.can.unitHead) throw fail("Only the Unit Head withdraws observations", 403);
    if (!OPEN.includes(o.status)) throw fail("This observation is already closed", 409);
    const why = text(reason, 2000, "The justification");
    if (!why) throw fail("Give the justification for withdrawing the observation");
    await history(o, "status", { from: o.status, to: "Withdrawn", communicated: Boolean(o.communicated_at) }, user, transaction, why);
    await o.update({ status: "Withdrawn", closed_reason: why, closed_by: user.name, closed_at: new Date() }, { transaction });
    await event(o, "observationWithdrawn", user, why, { communicated: Boolean(o.communicated_at) }, transaction);
  });
  return listObservations(user, o.module, o.record_id);
}

/** DAD response while the submission is returned for correction (editable until resubmission). */
export async function respondToObservation(user, id, { responseType, response, evidence }) {
  let o;
  await sequelize.transaction(async (transaction) => {
    const ctx = await loadObservation(user, id, transaction);
    o = ctx.o;
    if (!ctx.can.respond) throw fail("Responses are recorded by the DAD while the submission is returned for correction", 403);
    if (!["Communicated", "Responded"].includes(o.status)) throw fail("This observation is not awaiting a response", 409);
    if (!["Amended", "Justified"].includes(responseType)) throw fail("Say whether the records were amended or why no amendment is needed");
    const r = text(response, 4000, "The response");
    if (!r) throw fail(responseType === "Justified" ? "Give the justification for not amending the records" : "Describe the amendment made");
    if (o.status === "Responded") await history(o, "response", { responseType: o.response_type, response: o.response, evidence: o.response_evidence, by: o.responded_by, at: o.responded_at, superseded: true }, user, transaction);
    await o.update({ status: "Responded", response_type: responseType, response: r, response_evidence: text(evidence, 300, "The evidence reference") || null, responded_by: user.name, responded_by_id: user.id, responded_at: new Date() }, { transaction });
    await event(o, "observationResponded", user, r, { responseType }, transaction);
  });
  return listObservations(user, o.module, o.record_id);
}

/** PCMED assessment of a response: resolve, or reopen (communicated again on the next return). */
export async function assessObservation(user, id, { outcome, assessment }) {
  let o;
  await sequelize.transaction(async (transaction) => {
    const ctx = await loadObservation(user, id, transaction);
    o = ctx.o;
    if (!ctx.can.assess) throw fail("Responses are assessed by the officer conducting the review", 403);
    const assessable = ["Responded", "UnderAssessment"].includes(o.status) || (o.status === "Communicated" && o.category === "Advisory") || (o.status === "Authorised" && ctx.can.unitHead) || (["Draft"].includes(o.status) && o.raised_by_id === user.id);
    if (!assessable || !["resolve", "reopen"].includes(outcome)) throw fail("This observation cannot be assessed now", 409);
    if (outcome === "reopen" && !o.communicated_at) throw fail("Only an observation already communicated to the DAD can be reopened", 409);
    const note = text(assessment, 4000, "The assessment");
    if (!note) throw fail(outcome === "reopen" ? "Explain why the response is not sufficient" : "Record the assessment");
    const now = new Date();
    await history(o, "assessment", { outcome, assessment: note, response: o.response, responseType: o.response_type, communicated: Boolean(o.communicated_at) }, user, transaction);
    await o.update({ status: outcome === "resolve" ? "Resolved" : "Reopened", assessment: note, assessed_by: user.name, assessed_by_id: user.id, assessed_at: now }, { transaction });
    await event(o, outcome === "resolve" ? "observationResolved" : "observationReopened", user, note, null, transaction);
  });
  return listObservations(user, o.module, o.record_id);
}

/** Records changed since the reviewed version that no observation of this lifecycle refers to. */
export async function observationTargets(instanceId) {
  const rows = await ReviewObservation.findAll({ where: { instance_id: instanceId, status: { [Op.notIn]: ["Draft", "PendingAuthorisation", "Rejected"] } }, attributes: ["target_type", "target_id", "reference", "status"] });
  return rows;
}

export const OBSERVATION_STATES = { OPEN, CLOSED };

/** Remove a draft observation (its author, before it is proposed to the Unit Head). Audited. */
export async function deleteDraft(user, id) {
  let o;
  await sequelize.transaction(async (transaction) => {
    const ctx = await loadObservation(user, id, transaction);
    o = ctx.o;
    if (o.status !== "Draft" || o.raised_by_id !== user.id || !ctx.can.raise) throw fail("Only the author can remove a draft observation", 403);
    await event(o, "observationDeleted", user, o.finding, { target: o.target_label, field: o.field }, transaction);
    await ReviewObservationHistory.destroy({ where: { observation_id: o.id }, transaction });
    await o.destroy({ transaction });
  });
  return listObservations(user, o.module, o.record_id);
}
