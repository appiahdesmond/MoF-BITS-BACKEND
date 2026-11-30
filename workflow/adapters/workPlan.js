// Work Plan adapter for the Central Workflow Engine: loading and locking the plan within the
// user's scope, the facts decision rules may test, and the record-level effects (validation,
// submission versions, the review lock and snapshot, stamps and returns). Ported unchanged from
// the module's earlier advancePlan/returnPlan/startReview so existing behaviour is preserved.
import { WORK_PLAN_STATUSES, WorkPlanActivity, WorkPlanCostItem, WorkPlanObservation, WorkPlanOutput, WorkPlanQuarterActivity, WorkPlanVersion } from "../../models/workPlan.model.js";
import { STATUS_LABEL, describe, loadPlanForUser } from "../../services/workPlan.service.js";
import { registerAdapter } from "../engine.js";
import { NaturalAccount, StrategicObjective } from "../../models/workPlan.model.js";
import { compareTrees } from "../../utils/workPlanCompare.js";
import { observationTargets } from "../observations.js";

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
  editPermission: "workPlan.edit",
  /** Fields a cell-level observation may refer to, by record type (stable keys → labels). */
  observableFields: {
    output: { objective: "Adopted Objective", output: "Main Output", meansOfVerification: "Means of Verification" },
    activity: { description: "Annual Activity" },
    quarter: { description: "Quarterly Activity" },
    item: { description: "Cost Item", naturalAccountId: "Natural Account", fundingSource: "Funding Source", unitOfMeasure: "Unit of Measure", quantity: "Quantity", unitCost: "Unit Cost", frequency: "Frequency", amount: "Cost" },
  },
  /** The value of a field as submitted (display text), for the observation's record. */
  async fieldValue(plan, type, id, key, transaction) {
    if (type === "output") {
      const o = await WorkPlanOutput.findOne({ where: { id, work_plan_id: plan.id }, include: [{ model: StrategicObjective, as: "objective" }], transaction });
      if (!o) return null;
      return key === "objective" ? (o.objective ? `${o.objective.code} · ${o.objective.objective}` : null) : key === "output" ? o.output : o.means_of_verification;
    }
    if (type === "activity") return (await WorkPlanActivity.findByPk(id, { transaction }))?.description ?? null;
    if (type === "quarter") {
      const q = await WorkPlanQuarterActivity.findByPk(id, { transaction });
      return q ? `Q${q.quarter} · ${q.description ?? ""}` : null;
    }
    if (type === "item") {
      const i = await WorkPlanCostItem.findByPk(id, { include: [{ model: NaturalAccount, as: "naturalAccount" }], transaction });
      if (!i) return null;
      const v = { description: i.description, naturalAccountId: i.naturalAccount ? `${i.naturalAccount.code} · ${i.naturalAccount.description}` : null, fundingSource: i.funding_source, unitOfMeasure: i.unit_of_measure, quantity: i.quantity, unitCost: i.unit_cost, frequency: i.frequency, amount: i.amount }[key];
      return v === null || v === undefined ? null : String(v);
    }
    return null;
  },
  /** The label of a record of this plan (null when it is not part of it). */
  async recordLabel(plan, type, id, transaction) {
    if (!id) return null;
    if (type === "output") return (await WorkPlanOutput.findOne({ where: { id, work_plan_id: plan.id }, transaction }))?.output ?? null;
    if (type === "activity") {
      const a = await WorkPlanActivity.findByPk(id, { include: [{ model: WorkPlanOutput, as: "outputRecord", where: { work_plan_id: plan.id } }], transaction });
      return a ? `${a.outputRecord.output} › ${a.description}` : null;
    }
    if (type === "quarter") {
      const q = await WorkPlanQuarterActivity.findByPk(id, { include: [{ model: WorkPlanActivity, as: "activityRecord", include: [{ model: WorkPlanOutput, as: "outputRecord", where: { work_plan_id: plan.id } }] }], transaction });
      return q?.activityRecord ? `${q.activityRecord.description} › Q${q.quarter}${q.description ? ` ${q.description}` : ""}` : null;
    }
    if (type === "item") {
      const i = await WorkPlanCostItem.findByPk(id, { include: [{ model: WorkPlanQuarterActivity, as: "quarterActivity", include: [{ model: WorkPlanActivity, as: "activityRecord", include: [{ model: WorkPlanOutput, as: "outputRecord", where: { work_plan_id: plan.id } }] }] }], transaction });
      return i?.quarterActivity?.activityRecord ? `${i.quarterActivity.activityRecord.description} › Q${i.quarterActivity.quarter} › ${i.description || "cost item"}` : null;
    }
    return null;
  },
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
  /**
   * Original versus revised (spec §30): the records PCMED reviewed in the previous formal version
   * (its review-lock snapshot) against the resubmitted records (the current lock snapshot, or the
   * saved records until the DAD Reviewer locks them). Records are matched by their stable ids.
   * Each change is classified (added, removed, amended, rescheduled, reclassified) with its
   * financial effect, and flagged when no observation of this lifecycle refers to it.
   */
  async compareSubmissions(plan, instance) {
    const rows = await WorkPlanVersion.findAll({ where: { work_plan_id: plan.id }, order: [["id", "ASC"]] });
    const formal = rows.filter((v) => v.status === "PendingReview");
    const lockOf = (i) => rows.find((l) => l.status === "UnderReview" && l.id > formal[i].id && (!formal[i + 1] || l.id < formal[i + 1].id));
    const n = formal.length;
    if (n < 2) return { available: false, reason: "This is the first formal submission; there is no earlier version to compare." };
    const baseRow = lockOf(n - 2) ?? formal[n - 2];
    const targetRow = lockOf(n - 1);
    const target = targetRow ? targetRow.snapshot : (await describe(plan)).outputs;
    const accounts = new Map((await NaturalAccount.findAll({ attributes: ["id", "code", "description", "economic_classification"] })).map((a) => [a.id, a]));
    const cmp = compareTrees({ kind: "revised", outputs: baseRow.snapshot }, { kind: "revised", outputs: target }, { accounts });
    const targets = await observationTargets(instance.id);
    const linked = new Set(targets.filter((t) => t.target_type !== "plan").map((t) => `${t.target_type}:${t.target_id}`));
    const shown = (f, v) => (v === null || v === undefined ? "—" : f === "naturalAccountId" ? (accounts.get(v) ? `${accounts.get(v).code} ${accounts.get(v).description}` : v) : v);
    const changes = [];
    const ids = (node) => [`${node.level}:${node.id ?? node.originId}`, ...node.children.flatMap(ids)];
    const walk = (node, path, ancestors) => {
      const name = node.targetLabel ?? node.baseLabel ?? "";
      const here = [...ancestors, `${node.level}:${node.id ?? node.originId}`];
      const own = node.type === "Added" || node.type === "Removed" || node.changes.length > 0 || (node.level === "item" && node.diffCents !== 0);
      if (node.type !== "Retained" && own) {
        const covered = here.some((k) => linked.has(k)) || ids(node).some((k) => linked.has(k));
        const kinds = node.type === "Added" ? ["Added"] : node.type === "Removed" ? ["Removed"] : ["Amended", ...node.attrs.filter((a) => ["Rescheduled", "Reclassified"].includes(a) && node.changes.some((c) => (a === "Rescheduled" ? c.field === "quarter" : ["naturalAccountId", "fundingSource"].includes(c.field))))];
        changes.push({
          level: node.level,
          path: [...path, name].join(" › "),
          kinds,
          fields: node.changes.map((c) => ({ name: c.name, from: shown(c.field, c.from), to: shown(c.field, c.to) })),
          baseCents: node.baseCents,
          targetCents: node.targetCents,
          diffCents: node.diffCents,
          coveredByObservation: covered,
        });
      }
      if (node.type !== "Added" && node.type !== "Removed") node.children.forEach((c) => walk(c, [...path, name], here));
    };
    cmp.tree.forEach((n2) => walk(n2, [], []));
    const count = (k) => changes.filter((c) => c.kinds.includes(k)).length;
    return {
      available: true,
      base: { version: n - 1, kind: lockOf(n - 2) ? "reviewed (locked) records" : "as submitted", at: baseRow.created_at },
      target: { version: n, kind: targetRow ? "resubmitted (locked) records" : "resubmitted records (not yet locked)", at: targetRow?.created_at ?? null },
      baseCents: cmp.baseCents,
      targetCents: cmp.targetCents,
      diffCents: cmp.diffCents,
      counts: { added: count("Added"), removed: count("Removed"), amended: count("Amended"), rescheduled: count("Rescheduled"), reclassified: count("Reclassified"), outsideObservations: changes.filter((c) => !c.coveredByObservation).length },
      changes,
      observationsLinked: targets.length,
    };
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
