// My Submissions: one read-only register of submission lifecycles across the workflow-enabled
// modules, and the Track Submission view of any one of them. It reads the modules' own records
// and the workflow audit trail (workflow_events); it never changes a record, never starts a
// review and keeps no copy of its own.
//
// A module joins by adding a definition to MODULES (its model, workflow stages, labels and
// links). One row per record = one lifecycle: resubmissions and amendments of a record stay in
// its row (the version counts formal submissions); a Revised Work Plan or a new ceiling
// distribution version is its own record and so its own row.
import { Op, QueryTypes } from "sequelize";
import sequelize from "../config/database.js";
import { WorkPlan, WorkPlanObservation, WorkPlanVersion } from "../models/workPlan.model.js";
import { CashPlan, CashPlanVersion } from "../models/cashPlan.model.js";
import { CeilingDistribution, CeilingDistributionVersion } from "../models/budgetCeiling.model.js";
import { dadScope, inScope } from "../utils/dataScope.js";
import { permissionsForRole } from "../utils/permissions.js";
import { accessForRole } from "../utils/pageAccess.js";
import { workflowHistory } from "../utils/workflowLog.js";
import { ROLE_NAME, actionRequired, buildStages, enteredAt, officerDirectory, responsibleFor, stageOf } from "../utils/submissionTrack.js";
import { engineTracker } from "../workflow/tracker.js";

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const toCents = (v) => Math.round(Number(v || 0) * 100);
const sumCents = (a) => a.reduce((x, y) => x + (Number(y) || 0), 0);
const enc = encodeURIComponent;

/* ---------- module workflow definitions ---------- */

// The DAD → PCMED chain shared by the Work Plan and the Cash Plan.
const dadChain = (prefix, { deferredLock }) => [
  { key: "entry", label: "Data Entry", role: "DAD Data Entry Officer", permission: `${prefix}.submit`, done: ["submit"], statuses: { Draft: "In preparation", Returned: "Revision in progress" } },
  {
    key: "dadReview",
    label: "DAD Review",
    role: "DAD Reviewer",
    permission: `${prefix}.review`,
    done: ["recommend"],
    statuses: deferredLock ? { PendingReview: "Awaiting review", UnderReview: "Review in progress" } : { PendingReview: "Awaiting review" },
    exclude: (r) => [r.submitted_by_id],
    holder: (r) => (r.status === "UnderReview" && r.dad_review_started_by ? { id: r.dad_review_started_by_id, name: r.dad_review_started_by } : null),
  },
  { key: "dadApproval", label: "DAD Approval", role: "DAD Approver", permission: `${prefix}.approve`, done: ["approve"], statuses: { PendingApproval: "Awaiting approval" }, exclude: (r) => [r.submitted_by_id, r.recommended_by_id] },
  { key: "pcmedReview", label: "PCMED Review", role: "PCMED Officer", permission: "pcmed.review", done: ["startVerification"], statuses: { SubmittedToPCMED: "Awaiting PCMED review" } },
  { key: "verification", label: "Verification", role: "PCMED Approving Officer", permission: "pcmed.approve", done: ["verify"], statuses: { UnderVerification: "Verification in progress" }, exclude: (r) => [r.reviewed_by_id] },
];

const DAD_CHAIN_LABEL = {
  Draft: "Draft",
  PendingReview: "Pending Review",
  UnderReview: "Under Review",
  PendingApproval: "Pending Approval",
  SubmittedToPCMED: "Submitted to PCMED",
  UnderVerification: "Under PCMED Verification",
  Returned: "Returned for Revision",
  Verified: "Verified",
};

const MODULES = {
  workPlan: {
    module: "workPlan",
    entityType: "workPlan",
    page: "workPlan",
    moduleLabel: "Annual Work Plan",
    noun: "Work Plan",
    prefix: "WP",
    model: WorkPlan,
    scoped: true,
    final: "Verified",
    deferredLock: true,
    editPermission: "workPlan.edit",
    editable: new Set(["Draft", "Returned", "PendingReview"]),
    // Lifecycles on a revised (engine) definition are tracked by workflow/tracker.js; this chain is the legacy route.
    engine: true,
    stages: dadChain("workPlan", { deferredLock: true }),
    statusLabel: DAD_CHAIN_LABEL,
    versions: { model: WorkPlanVersion, fk: "work_plan_id", where: { status: "PendingReview" } },
    type: (r) => (r.stage === "Revised" ? "Revised Work Plan" : "Initial Work Plan"),
    link: (r) => `/dashboard/planning/work-plan?year=${r.year}&dad=${enc(r.organization)}`,
    openObservations: (r) => WorkPlanObservation.count({ where: { work_plan_id: r.id, resolved_at: null } }),
    history: {
      model: WorkPlanVersion,
      fk: "work_plan_id",
      formal: (v) => v.status === "PendingReview",
      lock: (v) => v.status === "UnderReview",
      total: (v) => toCents(v.total),
      // Saved amendments while Pending Review are part of the current submission.
      live: async (r) => {
        const [row] = await sequelize.query(
          "SELECT COALESCE(SUM(ci.amount), 0) AS total FROM work_plan_cost_items ci JOIN work_plan_quarter_activities q ON q.id = ci.quarter_activity_id JOIN work_plan_activities a ON a.id = q.activity_id JOIN work_plan_outputs o ON o.id = a.output_id WHERE o.work_plan_id = :id",
          { replacements: { id: r.id }, type: QueryTypes.SELECT },
        );
        return toCents(row.total);
      },
      summary: (v) =>
        (v.snapshot ?? []).map((o) => {
          const activities = (o.activities ?? []).map((a) => ({ label: a.description, amountCents: sumCents((a.quarters ?? []).flatMap((q) => (q.items ?? []).map((i) => i.amountCents))) }));
          return { label: o.output, amountCents: sumCents(activities.map((a) => a.amountCents)), children: activities };
        }),
      levels: ["Main Output", "Annual Activity"],
    },
  },
  cashPlan: {
    module: "cashPlan",
    entityType: "cashPlan",
    page: "cashPlan",
    moduleLabel: "Annual Cash Plan",
    noun: "Cash Plan",
    prefix: "CP",
    model: CashPlan,
    scoped: true,
    final: "Verified",
    deferredLock: false,
    editPermission: "cashPlan.edit",
    editable: new Set(["Draft", "Returned"]),
    stages: dadChain("cashPlan", { deferredLock: false }),
    statusLabel: DAD_CHAIN_LABEL,
    versions: { model: CashPlanVersion, fk: "cash_plan_id" },
    type: () => "Cash Plan",
    link: (r) => `/dashboard/budget/cash-plan?year=${r.year}&dad=${enc(r.organization)}`,
    history: {
      model: CashPlanVersion,
      fk: "cash_plan_id",
      formal: () => true,
      lock: () => false,
      total: (v) => sumCents((v.snapshot ?? []).flatMap((l) => Object.values(l.monthsCents ?? {}))),
      summary: (v) => {
        const groups = new Map();
        for (const l of v.snapshot ?? []) {
          const g = groups.get(l.economicClassification) ?? groups.set(l.economicClassification, []).get(l.economicClassification);
          g.push({ label: [l.activityCode, l.activity].filter(Boolean).join(" · ") || "Unassigned activity", amountCents: sumCents(Object.values(l.monthsCents ?? {})) });
        }
        return [...groups].map(([label, children]) => ({ label, amountCents: sumCents(children.map((c) => c.amountCents)), children }));
      },
      levels: ["Economic classification", "Activity/Operation"],
    },
  },
  budgetCeiling: {
    module: "budgetCeiling",
    entityType: "budgetCeiling",
    page: "budgetCeilings",
    viewPermissions: ["ceilings.view", "ceilings.prepare", "ceilings.recommend", "ceilings.endorse", "ceilings.approve"],
    moduleLabel: "Budget Ceilings",
    noun: "Distribution",
    prefix: "BC",
    model: CeilingDistribution,
    scoped: false,
    organization: () => "PCMED",
    final: "Approved",
    deferredLock: false,
    editPermission: "ceilings.prepare",
    editable: new Set(["Draft", "Returned"]),
    stages: [
      { key: "entry", label: "Preparation", role: "PCMED Officer", permission: "ceilings.prepare", done: ["submit"], statuses: { Draft: "In preparation", Returned: "Revision in progress" } },
      { key: "recommendation", label: "Recommendation", role: "PCMED Approving Officer", permission: "ceilings.recommend", done: ["recommend"], statuses: { PendingRecommendation: "Awaiting recommendation" }, exclude: (r) => [r.submitted_by_id] },
      { key: "endorsement", label: "Endorsement", role: "Chief Director", permission: "ceilings.endorse", done: ["endorse"], statuses: { PendingEndorsement: "Awaiting endorsement" }, exclude: (r) => [r.submitted_by_id, r.recommended_by_id] },
      { key: "approval", label: "Final Approval", role: "Hon. Deputy Minister", permission: "ceilings.approve", done: ["approve"], statuses: { PendingApproval: "Awaiting final approval" }, exclude: (r) => [r.submitted_by_id, r.recommended_by_id, r.endorsed_by_id] },
    ],
    statusLabel: { Draft: "Draft", PendingRecommendation: "Pending Recommendation", PendingEndorsement: "Pending Endorsement", PendingApproval: "Pending Approval", Returned: "Returned for Revision", Approved: "Approved" },
    versions: { model: CeilingDistributionVersion, fk: "distribution_id" },
    type: (r) => `Ceiling Distribution · version ${r.version}`,
    link: (r) => `/dashboard/planning/budget-ceilings?year=${r.year}`,
    history: {
      model: CeilingDistributionVersion,
      fk: "distribution_id",
      formal: () => true,
      lock: () => false,
      total: (v) => sumCents((v.snapshot?.allocations ?? []).flatMap((a) => Object.values(a.amounts ?? {}).map((c) => c ?? 0))),
      summary: (v) => (v.snapshot?.allocations ?? []).map((a) => ({ label: a.organization, amountCents: sumCents(Object.values(a.amounts ?? {}).map((c) => c ?? 0)), children: [] })),
      levels: ["DAD"],
    },
  },
};

export const MODULE_KEYS = Object.keys(MODULES);
const orgOf = (def, r) => (def.organization ? def.organization(r) : r.organization);
// Financial years before the current one are closed: kept for historical retrieval, read-only.
const currentYear = () => new Date().getFullYear();
const closedYear = (year) => year < currentYear();
// PCMED's internal working remarks are not shown to DAD officers.
// PCMED-internal steps: DAD officers see that they happened, not their remarks or findings.
const INTERNAL_FOR_DADS = new Set(["startVerification", "assign", "reassign", "commence", "reviewPersonally", "submitFindings", "furtherReview", "personalReviewCompleted", "returnToUnitHead", "returnToDirector"]);
// PCMED observation steps DAD officers do not see at all (drafts, proposals and internal decisions).
const HIDDEN_FOR_DADS = new Set(["observationRaised", "observationAmended", "observationAuthorised", "observationRejected", "observationDeleted"]);
const PCMED_PERMISSIONS = ["pcmed.review", "pcmed.approve", "pcmed.assign", "pcmed.decide", "pcmed.endorse", "pcmed.finalApprove"];

/* ---------- access ---------- */

async function context(user) {
  const [perms, pages, scope] = await Promise.all([permissionsForRole(user.role), accessForRole(user.role), dadScope(user)]);
  return { perms, pages, scope };
}
function canSeeModule(user, def, ctx) {
  if (user.role === "admin") return true;
  if (!ctx.pages[def.page]) return false;
  return !def.viewPermissions || def.viewPermissions.some((p) => ctx.perms[p]);
}
const inUserScope = (def, r, ctx) => !def.scoped || inScope(ctx.scope, r.organization);

/* ---------- register ---------- */

async function versionCounts(def, ids) {
  if (!ids.length) return new Map();
  const { model, fk, where = {} } = def.versions;
  const rows = await model.findAll({ where: { ...where, [fk]: ids }, attributes: [fk, [sequelize.fn("COUNT", sequelize.col("id")), "n"]], group: [fk], raw: true });
  return new Map(rows.map((r) => [r[fk], Number(r.n)]));
}

/** Per record: when it entered each status (status changes only) and its latest activity. */
async function eventIndex(entityType, ids) {
  if (!ids.length) return { entered: new Map(), last: new Map() };
  const [entered, last] = await Promise.all([
    sequelize.query(
      "SELECT entity_id AS id, to_status AS status, MAX(created_at) AS at FROM workflow_events WHERE entity_type = :t AND entity_id IN (:ids) AND to_status IS NOT NULL AND (from_status IS NULL OR from_status <> to_status) GROUP BY entity_id, to_status",
      { replacements: { t: entityType, ids }, type: QueryTypes.SELECT },
    ),
    sequelize.query("SELECT entity_id AS id, MAX(created_at) AS at FROM workflow_events WHERE entity_type = :t AND entity_id IN (:ids) GROUP BY entity_id", { replacements: { t: entityType, ids }, type: QueryTypes.SELECT }),
  ]);
  return { entered: new Map(entered.map((e) => [`${e.id}|${e.status}`, e.at])), last: new Map(last.map((e) => [e.id, e.at])) };
}

/** When the record entered its current status: the audit trail, else the status's own timestamp. */
function statusSince(def, r, enteredMap) {
  if (r.status === def.final) return null;
  const fromTrail = enteredMap.get(`${r.id}|${r.status}`);
  if (fromTrail) return fromTrail;
  const field = { PendingReview: "submitted_at", PendingRecommendation: "submitted_at", UnderReview: "dad_review_started_at", Returned: "returned_at", PendingApproval: def.module === "budgetCeiling" ? "endorsed_at" : "recommended_at", PendingEndorsement: "recommended_at", SubmittedToPCMED: "dad_approved_at", UnderVerification: "review_started_at" }[r.status];
  return (field && r[field]) || null;
}

const category = (def, status) => (status === def.final ? "completed" : status === "Returned" ? "returned" : "inProgress");

/** The authorised submissions of every module the user can open, most urgent first. */
export async function listSubmissions(user) {
  const ctx = await context(user);
  const dir = await officerDirectory();
  const rows = [];
  for (const def of Object.values(MODULES)) {
    if (!canSeeModule(user, def, ctx)) continue;
    // Submissions only: a draft that was never submitted is not tracked here.
    const records = (await def.model.findAll({ where: { submitted_at: { [Op.ne]: null } } })).filter((r) => inUserScope(def, r, ctx));
    const ids = records.map((r) => r.id);
    const [versions, events] = await Promise.all([versionCounts(def, ids), eventIndex(def.entityType, ids)]);
    for (const r of records) {
      const eng = def.engine ? await engineTracker(user, def.module, r, dir) : null;
      const responsible = eng?.responsible ?? responsibleFor(def, r, dir);
      rows.push({
        id: `${def.module}:${r.id}`,
        module: def.module,
        recordId: r.id,
        moduleLabel: def.moduleLabel,
        type: def.type(r),
        reference: `${def.prefix}-${r.year}-${String(r.id).padStart(4, "0")}`,
        organization: orgOf(def, r),
        year: r.year,
        version: versions.get(r.id) || 1,
        submittedAt: r.submitted_at,
        submittedBy: r.submitted_by,
        status: r.status,
        statusLabel: eng?.statusLabel ?? def.statusLabel[r.status] ?? r.status,
        category: eng ? (eng.completed ? "completed" : r.status === "Returned" ? "returned" : "inProgress") : category(def, r.status),
        currentWith: { name: responsible.name, role: responsible.role, assigned: responsible.assigned, eligible: responsible.officers.length, completed: Boolean(responsible.completed) },
        stageSince: eng ? eng.since : statusSince(def, r, events.entered),
        lastActivityAt: events.last.get(r.id) ?? r.updated_at,
        actionRequired: eng ? eng.actionRequired : actionRequired(def, r, user, ctx.perms),
        closedYear: closedYear(r.year),
      });
    }
  }
  rows.sort((a, b) => Number(b.actionRequired) - Number(a.actionRequired) || new Date(b.lastActivityAt) - new Date(a.lastActivityAt));
  return {
    rows,
    currentYear: currentYear(),
    modules: Object.values(MODULES)
      .filter((def) => canSeeModule(user, def, ctx))
      .map((d) => ({ key: d.module, label: d.moduleLabel })),
  };
}

/* ---------- Track Submission ---------- */

function instructionFor(def, r, { access, mine, stage, responsible, observations, closed }) {
  const noun = def.noun;
  if (closed && r.status !== def.final) return { title: `FY ${r.year} is closed`, text: `This ${noun} is kept as a historical record and is read-only. It was not completed before the financial year closed.` };
  if (r.status === def.final)
    return def.module === "budgetCeiling"
      ? { title: "Distribution approved", text: "The approved ceilings were communicated to the DADs. The distribution is read-only. No further action is required." }
      : { title: "Submission verified", text: "The submitted records are read-only. No further action is required." };
  if (r.status === "Returned") {
    const remarks = r.return_reason ? ` Remarks from ${r.returned_by ?? "the reviewing officer"}: “${r.return_reason}”.` : "";
    const open = observations ? ` ${observations} observation${observations === 1 ? " is" : "s are"} open.` : "";
    return mine
      ? { title: "Action required", text: `Address the review observations before resubmitting the records for review.${remarks}${open}` }
      : { title: "Returned for revision", text: `The submission is with ${responsible.name ?? "the preparer"} for revision. No action is currently required from you.${remarks}` };
  }
  if (r.status === "PendingReview" && def.deferredLock) {
    if (access === "Editable") return { title: "Awaiting DAD review", text: "You may continue editing until the Reviewer opens the submission. All saved changes will form part of the submission." };
    if (mine) return { title: "Action required", text: `The submission is awaiting your review. Opening the ${noun} for review locks it against amendments.` };
    return { title: "Awaiting DAD review", text: "The submission is awaiting commencement of review. No action is currently required from you." };
  }
  if (r.status === "UnderReview")
    return mine
      ? { title: "Review in progress", text: `You commenced this review. Recommend the ${noun} for approval or return it for revision.` }
      : { title: "Review in progress", text: "The submission is locked against amendments. No action is currently required from you." };
  if (mine) return { title: "Action required", text: `The submission is awaiting your ${stage.label.toLowerCase()}.` };
  return { title: stage.statuses[r.status] ?? def.statusLabel[r.status], text: `The submission is with the ${responsible.role ?? stage.role}. No action is currently required from you.` };
}

function primaryFor(def, r, { access, closed }) {
  const link = def.link(r);
  if (closed) return { label: "View Historical Record", link };
  if (access === "Editable" && r.status === "Returned") return { label: "Address Observations", link: `${link}&observations=1` };
  if (access === "Editable" && r.status === "PendingReview") return { label: "Continue Editing", link };
  return { label: `View ${def.noun}`, link };
}

/** Everything the Track Submission view shows for one record. Read-only: never starts a review. */
async function authorisedRecord(user, module, id) {
  const def = MODULES[module];
  if (!def) throw fail("Unknown submission type", 404);
  const ctx = await context(user);
  if (!canSeeModule(user, def, ctx)) throw fail("You do not have access to this submission", 403);
  const r = await def.model.findByPk(id);
  if (!r) throw fail("Submission not found", 404);
  if (!inUserScope(def, r, ctx)) throw fail("This submission belongs to a DAD outside your data scope", 403);
  return { def, ctx, r };
}

/** Audit events with the formal submission (version) each belongs to; PCMED's internal remarks hidden from DAD officers. */
function historyRows(events, ctx, user) {
  const dadUser = !PCMED_PERMISSIONS.some((p) => ctx.perms[p]) && user.role !== "admin";
  let round = 0;
  return events.filter((e) => !(dadUser && (HIDDEN_FOR_DADS.has(e.action) || (e.action === "observationWithdrawn" && !e.details?.communicated)))).map((e) => {
    if (e.action === "submit") round += 1;
    const hidden = dadUser && INTERNAL_FOR_DADS.has(e.action);
    return { ...e, round: round || null, actorRoleName: ROLE_NAME[e.actorRole] ?? e.actorRole ?? null, comment: hidden ? null : e.comment, details: hidden ? null : e.details };
  });
}

export async function trackSubmission(user, module, id) {
  const { def, ctx, r } = await authorisedRecord(user, module, id);

  const [events, versions, dir, observations] = await Promise.all([workflowHistory(def.entityType, r.id), versionCounts(def, [r.id]), officerDirectory(), def.openObservations ? def.openObservations(r) : 0]);
  const closed = closedYear(r.year);
  const eng = def.engine ? await engineTracker(user, def.module, r, dir) : null;
  const since = eng ? eng.since : r.status === def.final ? null : (enteredAt(events, r.status) ?? statusSince(def, r, new Map()));
  const responsible = eng?.responsible ?? responsibleFor(def, r, dir);
  const mine = eng ? eng.actionRequired : actionRequired(def, r, user, ctx.perms);
  const access = !closed && def.editable.has(r.status) && (user.role === "admin" || ctx.perms[def.editPermission]) ? "Editable" : "Read-only";
  const stage = eng ? { label: eng.stageName, statuses: { [r.status]: eng.stageName }, role: responsible.role } : stageOf(def, r.status);
  const history = historyRows(events, ctx, user);
  const round = history.filter((e) => e.action === "submit").length;

  return {
    module: def.module,
    recordId: r.id,
    moduleLabel: def.moduleLabel,
    noun: def.noun,
    reference: `${def.prefix}-${r.year}-${String(r.id).padStart(4, "0")}`,
    year: r.year,
    organization: orgOf(def, r),
    type: def.type(r),
    version: versions.get(r.id) || 1,
    round: round || null,
    status: r.status,
    statusLabel: eng?.statusLabel ?? def.statusLabel[r.status] ?? r.status,
    completed: eng ? eng.completed : r.status === def.final,
    closedYear: closed,
    workflow: eng ? { definition: eng.definition, stage: eng.stageName, submissionVersion: eng.submissionVersion, reviewMode: eng.reviewMode } : null,
    actionRequired: mine,
    receivedAt: r.submitted_at,
    receivedBy: r.submitted_by,
    receivedByRole: r.submitted_by_id ? dir.roleName(r.submitted_by_id) : null,
    access,
    instruction: eng?.completed
      ? { title: "Submission approved", text: "The Chief Director approved this submission. The records are read-only. No further action is required." }
      : instructionFor(def, r, { access, mine, stage, responsible, observations, closed }),
    primary: primaryFor(def, r, { access, closed }),
    link: def.link(r),
    tracksReviewStart: def.deferredLock,
    reviewStartedAt: def.deferredLock ? r.dad_review_started_at : null,
    reviewStartedBy: def.deferredLock ? r.dad_review_started_by : null,
    // Time waiting for the review to commence, kept apart from time under review.
    reviewWaitedMs: def.deferredLock && r.dad_review_started_at && r.submitted_at ? new Date(r.dad_review_started_at) - new Date(r.submitted_at) : null,
    stageSince: since,
    responsible,
    openObservations: observations,
    stages: eng?.stages ?? buildStages(def, r, events, dir, since),
    history,
  };
}

/* ---------- Version History ---------- */

/**
 * Formal submission versions (one per submit; amendments while Pending Review stay in their
 * version), each with its original submitted amount, the current or final amount, amendment
 * count and the snapshot locked when review commenced. Read-only.
 */
export async function versionHistory(user, module, id) {
  const { def, ctx, r } = await authorisedRecord(user, module, id);
  const h = def.history;
  const [events, rows] = await Promise.all([workflowHistory(def.entityType, r.id), h.model.findAll({ where: { [h.fk]: r.id }, attributes: ["id", "status", "created_by", "created_at", ...(h.model === WorkPlanVersion ? ["total"] : ["snapshot"])], order: [["id", "ASC"]] })]);
  const history = historyRows(events, ctx, user);
  const submits = history.filter((e) => e.action === "submit");
  const formal = rows.filter(h.formal);
  const locks = rows.filter(h.lock);
  const live = h.live && r.status === "PendingReview" ? await h.live(r) : null;
  const versions = formal.map((v, i) => {
    const n = i + 1;
    const next = formal[i + 1];
    const roundEvents = history.filter((e) => e.round === n);
    const amendments = roundEvents.filter((e) => e.action === "amend");
    // Snapshots are stored in order, so the lock of this version lies between it and the next.
    const lock = locks.find((l) => l.id > v.id && (!next || l.id < next.id));
    const latest = !next;
    const transitions = roundEvents.filter((e) => e.to && e.from !== e.to);
    const outcome = latest ? r.status : (transitions.at(-1)?.to ?? null);
    const originalCents = h.total(v);
    const lastAmend = amendments.at(-1);
    // Current (still pending) or final amount: live costing while Pending Review, else the
    // snapshot locked at review commencement, else the last recorded amendment, else unchanged.
    const currentCents =
      latest && live !== null ? live : lock ? h.total(lock) : lastAmend?.details?.totalAfter !== undefined ? Math.round(lastAmend.details.totalAfter * 100) : originalCents;
    const submit = submits[i];
    return {
      id: v.id,
      number: n,
      latest,
      type: def.type(r),
      status: outcome,
      statusLabel: outcome ? (def.statusLabel[outcome] ?? outcome) : null,
      currentLabel: latest && r.status === "PendingReview" ? "Current amount" : "Final submitted amount",
      originalCents,
      currentCents,
      netCents: currentCents - originalCents,
      submittedBy: submit?.actor ?? v.created_by,
      submittedByRole: submit?.actorRoleName ?? null,
      submittedAt: submit?.at ?? v.created_at,
      amendments: amendments.length,
      lastAmendedAt: lastAmend?.at ?? null,
      lockedAt: lock?.created_at ?? null,
      lockedBy: lock?.created_by ?? null,
      lockSnapshotId: lock?.id ?? null,
    };
  });
  return {
    module: def.module,
    noun: def.noun,
    type: def.type(r),
    organization: orgOf(def, r),
    year: r.year,
    status: r.status,
    statusLabel: def.statusLabel[r.status] ?? r.status,
    levels: h.levels,
    versions: versions.reverse(),
    history,
  };
}

/** One immutable snapshot (as submitted, or as locked at review commencement), summarised. */
export async function versionSnapshot(user, module, id, versionId) {
  const { def, r } = await authorisedRecord(user, module, id);
  const h = def.history;
  const v = await h.model.findOne({ where: { id: versionId, [h.fk]: r.id } });
  if (!v) throw fail("Version not found", 404);
  return { id: v.id, kind: h.lock(v) ? "locked" : "submitted", at: v.created_at, by: v.created_by, totalCents: h.total(v), levels: h.levels, rows: h.summary(v) };
}
