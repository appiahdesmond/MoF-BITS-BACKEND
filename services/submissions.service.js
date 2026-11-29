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

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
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
    stages: dadChain("workPlan", { deferredLock: true }),
    statusLabel: DAD_CHAIN_LABEL,
    versions: { model: WorkPlanVersion, fk: "work_plan_id", where: { status: "PendingReview" } },
    type: (r) => (r.stage === "Revised" ? "Revised Work Plan" : "Initial Work Plan"),
    link: (r) => `/dashboard/planning/work-plan?year=${r.year}&dad=${enc(r.organization)}`,
    openObservations: (r) => WorkPlanObservation.count({ where: { work_plan_id: r.id, resolved_at: null } }),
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
  },
};

export const MODULE_KEYS = Object.keys(MODULES);
const orgOf = (def, r) => (def.organization ? def.organization(r) : r.organization);
// Financial years before the current one are closed: kept for historical retrieval, read-only.
const currentYear = () => new Date().getFullYear();
const closedYear = (year) => year < currentYear();
// PCMED's internal working remarks are not shown to DAD officers.
const INTERNAL_FOR_DADS = new Set(["startVerification"]);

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
      const responsible = responsibleFor(def, r, dir);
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
        statusLabel: def.statusLabel[r.status] ?? r.status,
        category: category(def, r.status),
        currentWith: { name: responsible.name, role: responsible.role, assigned: responsible.assigned, eligible: responsible.officers.length, completed: Boolean(responsible.completed) },
        stageSince: statusSince(def, r, events.entered),
        lastActivityAt: events.last.get(r.id) ?? r.updated_at,
        actionRequired: actionRequired(def, r, user, ctx.perms),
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
export async function trackSubmission(user, module, id) {
  const def = MODULES[module];
  if (!def) throw fail("Unknown submission type", 404);
  const ctx = await context(user);
  if (!canSeeModule(user, def, ctx)) throw fail("You do not have access to this submission", 403);
  const r = await def.model.findByPk(id);
  if (!r) throw fail("Submission not found", 404);
  if (!inUserScope(def, r, ctx)) throw fail("This submission belongs to a DAD outside your data scope", 403);

  const [events, versions, dir, observations] = await Promise.all([workflowHistory(def.entityType, r.id), versionCounts(def, [r.id]), officerDirectory(), def.openObservations ? def.openObservations(r) : 0]);
  const closed = closedYear(r.year);
  const since = r.status === def.final ? null : (enteredAt(events, r.status) ?? statusSince(def, r, new Map()));
  const responsible = responsibleFor(def, r, dir);
  const mine = actionRequired(def, r, user, ctx.perms);
  const access = !closed && def.editable.has(r.status) && (user.role === "admin" || ctx.perms[def.editPermission]) ? "Editable" : "Read-only";
  const stage = stageOf(def, r.status);
  const dadUser = !ctx.perms["pcmed.review"] && !ctx.perms["pcmed.approve"] && user.role !== "admin";

  // Which formal submission (review round) each event belongs to.
  let round = 0;
  const history = events.map((e) => {
    if (e.action === "submit") round += 1;
    const hidden = dadUser && INTERNAL_FOR_DADS.has(e.action);
    return { ...e, round: round || null, actorRoleName: ROLE_NAME[e.actorRole] ?? e.actorRole ?? null, comment: hidden ? null : e.comment, details: hidden ? null : e.details };
  });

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
    statusLabel: def.statusLabel[r.status] ?? r.status,
    completed: r.status === def.final,
    closedYear: closed,
    actionRequired: mine,
    receivedAt: r.submitted_at,
    receivedBy: r.submitted_by,
    receivedByRole: r.submitted_by_id ? dir.roleName(r.submitted_by_id) : null,
    access,
    instruction: instructionFor(def, r, { access, mine, stage, responsible, observations, closed }),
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
    stages: buildStages(def, r, events, dir, since),
    history,
  };
}
