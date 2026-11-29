// Consolidated Work Plan for PCMED and the executives (spec §38).
//
// Official consolidation contains only final plans: approved by the Chief Director (revised
// route) or verified by PCMED (legacy route), each identified by its basis. A provisional
// analytical view may add plans still with PCMED, and is labelled as such. Rules:
//   - one financial year and one planning stage at a time (Initial and Revised are never added);
//   - one version per DAD (the records PCMED reviewed: the review-lock snapshot of the latest
//     formal submission), so versions are never duplicated;
//   - figures by economic classification and funding source.
// Work Plan approval is not an appropriation, an expenditure authorisation or approval of the
// funding requested.
import Organization from "../models/organization.model.js";
import { NaturalAccount, WorkPlan, WorkPlanVersion } from "../models/workPlan.model.js";
import { WorkflowInstance } from "../models/workflowEngine.model.js";
import { permissionsForRole } from "../utils/permissions.js";
import { dadScope, inScope } from "../utils/dataScope.js";
import { WITH_PCMED_STATUSES, finalBasis, isFinal } from "../utils/workPlanStatus.js";
import { STATUS_LABEL } from "./workPlan.service.js";

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const VIEWERS = ["pcmed.review", "pcmed.approve", "pcmed.assign", "pcmed.decide", "pcmed.endorse", "pcmed.finalApprove"];
const NONE = "Not classified";
export const DISCLAIMER = "Work Plan approval is not a statutory appropriation, an expenditure authorisation or approval of the funding requested.";

/** The records PCMED reviewed for a plan: the latest formal submission's lock snapshot, else the submission itself. */
async function reviewedSnapshot(planId) {
  const rows = await WorkPlanVersion.findAll({ where: { work_plan_id: planId }, order: [["id", "ASC"]] });
  const formal = rows.filter((v) => v.status === "PendingReview");
  if (!formal.length) return null;
  const last = formal[formal.length - 1];
  const lock = rows.find((v) => v.status === "UnderReview" && v.id > last.id);
  return { row: lock ?? last, version: formal.length, locked: Boolean(lock) };
}

function aggregate(outputs, accounts) {
  const byClass = {};
  const byFund = {};
  let total = 0;
  let activities = 0;
  for (const o of outputs ?? [])
    for (const a of o.activities ?? []) {
      activities += 1;
      for (const q of a.quarters ?? [])
        for (const i of q.items ?? []) {
          const cents = i.amountCents ?? 0;
          total += cents;
          const cls = accounts.get(i.naturalAccountId)?.economic_classification ?? NONE;
          byClass[cls] = (byClass[cls] ?? 0) + cents;
          const fund = i.fundingSource || NONE;
          byFund[fund] = (byFund[fund] ?? 0) + cents;
        }
    }
  return { totalCents: total, outputs: (outputs ?? []).length, activities, byClass, byFund };
}

export async function consolidatedWorkPlans(user, { year, stage = "Initial", basis = "official" }) {
  const perms = await permissionsForRole(user.role);
  if (user.role !== "admin" && !VIEWERS.some((p) => perms[p])) throw fail("Consolidation is available to PCMED and the executives", 403);
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw fail("Choose a financial year");
  if (!["Initial", "Revised"].includes(stage)) throw fail("Choose the planning stage: Initial or Revised");
  if (!["official", "provisional"].includes(basis)) throw fail("Choose official or provisional consolidation");
  const scope = await dadScope(user);
  const [orgs, plans, accountsRows] = await Promise.all([Organization.findAll({ where: { status: "active" }, order: [["name", "ASC"]] }), WorkPlan.findAll({ where: { year: y, stage } }), NaturalAccount.findAll({ attributes: ["id", "economic_classification"] })]);
  const accounts = new Map(accountsRows.map((a) => [a.id, a]));
  const instances = new Map((await WorkflowInstance.findAll({ where: { module: "workPlan", record_id: plans.map((p) => p.id) } })).map((i) => [i.record_id, i]));
  const included = [];
  const excluded = [];
  const coverage = { dads: 0, final: 0, withPcmed: 0, withDad: 0, notStarted: 0 };
  for (const org of orgs) {
    if (!inScope(scope, org.name)) continue;
    const plan = plans.find((p) => p.organization === org.name);
    coverage.dads += 1;
    const final = plan && isFinal(plan.status);
    const atPcmed = plan && WITH_PCMED_STATUSES.includes(plan.status);
    if (!plan || plan.status === "Draft") coverage.notStarted += 1;
    else if (final) coverage.final += 1;
    else if (atPcmed) coverage.withPcmed += 1;
    else coverage.withDad += 1;
    const eligible = final || (basis === "provisional" && atPcmed);
    if (!eligible) {
      excluded.push({
        organization: org.name,
        planId: plan?.id ?? null,
        status: plan?.status ?? null,
        statusLabel: plan ? (STATUS_LABEL[plan.status] ?? plan.status) : "Not started",
        reason: !plan || plan.status === "Draft" ? "No submission" : atPcmed ? "With PCMED: not yet finally approved" : "With the DAD (in preparation, review or correction)",
      });
      continue;
    }
    const snap = await reviewedSnapshot(plan.id);
    if (!snap) {
      excluded.push({ organization: org.name, planId: plan.id, status: plan.status, statusLabel: STATUS_LABEL[plan.status] ?? plan.status, reason: "No submitted records found" });
      continue;
    }
    included.push({
      organization: org.name,
      planId: plan.id,
      reference: instances.get(plan.id)?.reference ?? `WP-${plan.year}-${String(plan.id).padStart(4, "0")}`,
      status: plan.status,
      statusLabel: STATUS_LABEL[plan.status] ?? plan.status,
      final,
      basis: finalBasis(plan.status) ?? "Provisional: with PCMED, not yet finally approved",
      version: snap.version,
      recordsAt: snap.row.created_at,
      records: snap.locked ? "Records reviewed (locked at review commencement)" : "Records as submitted",
      ...aggregate(snap.row.snapshot, accounts),
    });
  }
  const totals = { totalCents: 0, finalCents: 0, provisionalCents: 0, byClass: {}, byFund: {} };
  for (const r of included) {
    totals.totalCents += r.totalCents;
    totals[r.final ? "finalCents" : "provisionalCents"] += r.totalCents;
    for (const [k, v] of Object.entries(r.byClass)) totals.byClass[k] = (totals.byClass[k] ?? 0) + v;
    for (const [k, v] of Object.entries(r.byFund)) totals.byFund[k] = (totals.byFund[k] ?? 0) + v;
  }
  const keys = (field) => [...new Set(included.flatMap((r) => Object.keys(r[field])))].sort((a, b) => (a === NONE) - (b === NONE) || a.localeCompare(b));
  return {
    year: y,
    stage,
    basis,
    official: basis === "official",
    disclaimer: DISCLAIMER,
    classes: keys("byClass"),
    funds: keys("byFund"),
    included,
    excluded,
    totals,
    coverage,
  };
}
