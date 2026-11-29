// Work Plan adapter for the Central Workflow Engine: loading and locking the plan within the
// user's scope, the facts decision rules may test, and the record-level effects (validation,
// submission versions, the review lock and snapshot, stamps and returns). Ported unchanged from
// the module's earlier advancePlan/returnPlan/startReview so existing behaviour is preserved.
import { WORK_PLAN_STATUSES, WorkPlanObservation, WorkPlanVersion } from "../../models/workPlan.model.js";
import { STATUS_LABEL, describe, loadPlanForUser } from "../../services/workPlan.service.js";
import { registerAdapter } from "../engine.js";

const fail = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const totalCents = (outputs) => outputs.reduce((s, o) => s + o.activities.reduce((s2, a) => s2 + a.quarters.reduce((s3, q) => s3 + q.items.reduce((s4, i) => s4 + i.amountCents, 0), 0), 0), 0);

/** The plan's state (tree, validation, ceiling), loaded once per action. */
async function state(ctx) {
  ctx.state ??= await describe(ctx.record, ctx.transaction);
  return ctx.state;
}

const EFFECTS = {
  async validateRecords(ctx) {
    const s = await state(ctx);
    if (s.validation.errors.length) throw fail(`The work plan has ${s.validation.errors.length} issue${s.validation.errors.length === 1 ? "" : "s"} to resolve first`, 400, { validation: s.validation });
  },
  async stampSubmission({ user, now, reason, changes, details, record }) {
    Object.assign(changes, {
      submission_remarks: reason || null,
      submitted_by: user.name,
      submitted_by_id: user.id,
      submitted_at: now,
      return_reason: null,
      returned_stage: null,
      recommended_by: null,
      recommended_by_id: null,
      recommended_at: null,
      dad_approved_by: null,
      dad_approved_by_id: null,
      dad_approved_at: null,
      reviewed_by: null,
      reviewed_by_id: null,
      review_started_at: null,
      dad_review_started_at: null,
      dad_review_started_by: null,
      dad_review_started_by_id: null,
    });
    details.resubmission = record.status === "Returned";
  },
  async resolveObservationsOnSubmit({ record, now, transaction }) {
    await WorkPlanObservation.update({ resolved_at: now }, { where: { work_plan_id: record.id, resolved_at: null }, transaction });
  },
  async createSubmissionVersion(ctx) {
    const s = await state(ctx);
    const { record, user, transaction, instance } = ctx;
    // The version row is written after the status change (applyStatus) so it carries the new revision.
    ctx.after.push(async () => {
      await WorkPlanVersion.create({ work_plan_id: record.id, revision: record.revision, status: "PendingReview", total: (totalCents(s.outputs) / 100).toFixed(2), snapshot: s.outputs, created_by: user.name, created_by_id: user.id }, { transaction });
      const n = await WorkPlanVersion.count({ where: { work_plan_id: record.id, status: "PendingReview" }, transaction });
      ctx.instanceChanges = { ...(ctx.instanceChanges ?? {}), submission_version: n };
      instance.submission_version = n;
      ctx.details.version = n;
    });
  },
  async commenceReview(ctx) {
    const { record, user, now, transaction } = ctx;
    Object.assign(ctx.changes, { dad_review_started_at: now, dad_review_started_by: user.name, dad_review_started_by_id: user.id });
    ctx.comment = "Review commenced; records locked";
    ctx.after.push(async () => {
      const s = await describe(record, transaction);
      const total = totalCents(s.outputs);
      const v = await WorkPlanVersion.create({ work_plan_id: record.id, revision: record.revision, status: "UnderReview", total: (total / 100).toFixed(2), snapshot: s.outputs, created_by: user.name, created_by_id: user.id }, { transaction });
      Object.assign(ctx.details, { locked: true, snapshotVersionId: v.id, revision: record.revision, total: total / 100 });
    });
  },
  async stampRecommendation({ user, now, reason, changes }) {
    Object.assign(changes, { recommended_by: user.name, recommended_by_id: user.id, recommended_at: now, recommendation_comment: reason || null });
  },
  async stampDadApproval({ user, now, changes }) {
    Object.assign(changes, { dad_approved_by: user.name, dad_approved_by_id: user.id, dad_approved_at: now });
  },
  async stampVerificationStart({ user, now, changes }) {
    Object.assign(changes, { reviewed_by: user.name, reviewed_by_id: user.id, review_started_at: now });
  },
  async commencePcmedReview({ user, now, changes, details, record }) {
    Object.assign(changes, { reviewed_by: user.name, reviewed_by_id: user.id, review_started_at: record.review_started_at ?? now });
    details.reviewCommenced = true;
  },
  async stampFinalApproval({ user, now, reason, changes }) {
    Object.assign(changes, { approved_by: user.name, approved_by_id: user.id, approved_at: now, approval_comment: reason || null });
  },
  async returnToDad({ user, now, reason, changes, details, record }) {
    Object.assign(changes, { return_reason: reason, returned_by: user.name, returned_at: now, returned_stage: record.status });
    Object.assign(details, { unlocked: true });
  },
};

registerAdapter({
  module: "workPlan",
  noun: "work plan",
  statuses: WORK_PLAN_STATUSES,
  editableStatuses: ["Draft", "Returned", "PendingReview"],
  effects: Object.keys(EFFECTS),
  statusLabel: (s) => STATUS_LABEL[s] ?? s,
  scopeOf: (plan) => ({ planningStage: plan.stage }),
  reference: (plan) => `WP-${plan.year}-${String(plan.id).padStart(4, "0")}`,
  label: (plan) => `${plan.organization} FY ${plan.year}${plan.stage === "Revised" ? " Revised" : ""}`,
  load: (user, id, transaction) => loadPlanForUser(user, id, transaction),
  async facts(plan, transaction) {
    return {
      planningStage: plan.stage,
      openCorrectionObservations: await WorkPlanObservation.count({ where: { work_plan_id: plan.id, resolved_at: null }, transaction }),
    };
  },
  /** A Revised Work Plan over its ceiling cannot move forward at any step. */
  async guardForward(ctx) {
    const s = await state(ctx);
    if (s.ceiling?.errors.length) throw fail("The work plan exceeds the approved ceiling", 400, { validation: s.validation });
  },
  /** A submission is checked against exactly what the officer saw. */
  checkStale(plan, transition, opts) {
    if (transition.action === "submit" && opts.revision !== undefined && Number(opts.revision) !== plan.revision)
      throw fail("This work plan changed since you opened it. Reload and check it before submitting.", 409, { code: "stale", revision: plan.revision });
  },
  effect: (name, ctx) => {
    const fn = EFFECTS[name];
    if (!fn) throw fail(`The work plan cannot execute “${name}”`, 500);
    return fn(ctx);
  },
  async applyStatus(ctx, status) {
    await ctx.record.update({ ...ctx.changes, status, revision: ctx.record.revision + 1, updated_by: ctx.user.name, updated_by_id: ctx.user.id }, { transaction: ctx.transaction });
    for (const fn of ctx.after) await fn();
  },
});
