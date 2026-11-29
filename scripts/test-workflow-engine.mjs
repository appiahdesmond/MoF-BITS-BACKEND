// Integration test of the Central Workflow Engine against a running local API (never production).
//   node scripts/test-workflow-engine.mjs <legacyPlanId|-> <testYear>
// legacyPlanId: a test work plan on the legacy route at Under Review (DAD), or "-" to skip.
// testYear: an unused financial year; a Finance Headquarters test plan with one costed activity is
// created for it and taken through the revised route. Use a local database only.
// Needs the local test accounts dataentry, reviewer, approver, pcmedrev, pcmedrev2, pcmedapp,
// pcmeddir, chiefdir (password in TEST_PASSWORD) and admin (password in ADMIN_PASSWORD).
const API = process.env.API ?? "http://localhost:7005/api";
const [legacyArg, yearArg] = process.argv.slice(2);
const legacyId = legacyArg === "-" ? null : Number(legacyArg);
const testYear = Number(yearArg);
if (!testYear) throw new Error("Usage: test-workflow-engine.mjs <legacyPlanId|-> <testYear>");

const { TEST_PASSWORD, ADMIN_PASSWORD } = process.env;
if (!TEST_PASSWORD || !ADMIN_PASSWORD) throw new Error("Set TEST_PASSWORD and ADMIN_PASSWORD for the local test accounts");
const login = async (u, pw = TEST_PASSWORD) => {
  const r = await fetch(`${API}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: pw }) });
  if (r.status !== 200) throw new Error(`login ${u}: ${r.status}`);
  return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
};
const call = async (cookie, method, path, body, headers = {}) => {
  const r = await fetch(API + path, { method, headers: { "Content-Type": "application/json", Cookie: cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j;
  try {
    j = JSON.parse(t);
  } catch {
    j = t;
  }
  return [r.status, j];
};
let passed = 0;
let failed = 0;
const check = (name, ok, detail = "") => {
  ok ? passed++ : failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  ← ${detail}`}`);
};
const expect = async (name, [status, body], want, pick = (b) => b?.state?.stage?.name ?? b?.plan?.status) => {
  const ok = status === want;
  check(name, ok, `${status} ${typeof body === "string" ? body.slice(0, 120) : (body?.message ?? JSON.stringify(body).slice(0, 160))}`);
  return { status, body, at: ok && status < 300 ? pick(body) : null };
};

const U = {};
for (const u of ["dataentry", "reviewer", "approver", "pcmedrev", "pcmedrev2", "pcmedapp", "pcmeddir", "chiefdir"]) U[u] = await login(u);
U.admin = await login("admin", ADMIN_PASSWORD);

/* ---------- 1. Legacy route (pinned instance) keeps its behaviour ---------- */
let r;
if (legacyId) {
console.log("\n— Legacy route, plan", legacyId);
r = await expect("legacy: approver cannot recommend", await call(U.approver, "POST", `/work-plans/${legacyId}/recommend`, {}), 403);
r = await expect("legacy: reviewer recommends", await call(U.reviewer, "POST", `/work-plans/${legacyId}/recommend`, { comment: "Engine regression test" }), 200);
check("legacy: status Pending Approval", r.body?.plan?.status === "PendingApproval", r.body?.plan?.status);
r = await expect("legacy: approver approves → PCMED", await call(U.approver, "POST", `/work-plans/${legacyId}/approve`, {}), 200);
check("legacy: status Submitted to PCMED", r.body?.plan?.status === "SubmittedToPCMED", r.body?.plan?.status);
r = await expect("legacy: PCMED return without reason refused", await call(U.pcmedrev, "POST", `/work-plans/${legacyId}/return`, {}), 400);
r = await expect("legacy: PCMED takes for verification", await call(U.pcmedrev, "POST", `/work-plans/${legacyId}/start-verification`, {}), 200);
r = await expect("legacy: verifier ≠ starter (SoD) — pcmedrev cannot verify", await call(U.pcmedrev, "POST", `/work-plans/${legacyId}/verify`, {}), 403);
r = await expect("legacy: Unit Head verifies", await call(U.pcmedapp, "POST", `/work-plans/${legacyId}/verify`, {}), 200);
check("legacy: Verified (not Approved)", r.body?.plan?.status === "Verified", r.body?.plan?.status);
}

/* ---------- 2. Definition lifecycle ---------- */
console.log("\n— Definition lifecycle (WF-WP-INITIAL)");
let [, defs] = await call(U.admin, "GET", "/workflows");
const initial = defs.find((d) => d.reference === "WF-WP-INITIAL");
let vid = initial.pendingVersion?.id;
if (initial.activeVersion) console.log("(WF-WP-INITIAL already active — lifecycle steps skipped)");
else {
  await expect("lifecycle: data entry cannot view definitions", await call(U.dataentry, "GET", "/workflows"), 403);
  r = await expect("lifecycle: submit before testing refused", await call(U.admin, "POST", `/workflows/versions/${vid}/submit`, { changeJustification: "Revised PCMED route" }), 409);
  r = await expect("lifecycle: run mandatory scenarios", await call(U.admin, "POST", `/workflows/versions/${vid}/test`), 200, (b) => b.test?.passed);
  check("lifecycle: all scenarios pass", r.at === true, JSON.stringify(r.body?.test?.results?.filter((x) => !x.passed)?.map((x) => x.id)));
  r = await expect("lifecycle: submit for authorisation", await call(U.admin, "POST", `/workflows/versions/${vid}/submit`, { changeJustification: "Revised PCMED review hierarchy (test)" }), 200, (b) => b.status);
  r = await expect("lifecycle: frozen — draft edit refused", await call(U.admin, "PUT", `/workflows/versions/${vid}`, { changeDescription: "x" }), 409);
  r = await expect("lifecycle: administrator cannot authorise", await call(U.admin, "POST", `/workflows/versions/${vid}/authorise`, { reference: "X" }), 403);
  r = await expect("lifecycle: publish before authorisation refused", await call(U.admin, "POST", `/workflows/versions/${vid}/publish`, {}), 409);
  r = await expect("lifecycle: authorisation needs a reference", await call(U.chiefdir, "POST", `/workflows/versions/${vid}/authorise`, {}), 400);
  r = await expect("lifecycle: Chief Director authorises", await call(U.chiefdir, "POST", `/workflows/versions/${vid}/authorise`, { reference: "TEST-AUTH-001" }), 200, (b) => b.status);
  r = await expect("lifecycle: past effective date refused", await call(U.admin, "POST", `/workflows/versions/${vid}/publish`, { effectiveFrom: "2020-01-01" }), 400);
  r = await expect("lifecycle: publish now", await call(U.admin, "POST", `/workflows/versions/${vid}/publish`, {}), 200, (b) => b.status);
  check("lifecycle: version Active", r.at === "Active", r.at);
  r = await expect("lifecycle: published version immutable", await call(U.admin, "PUT", `/workflows/versions/${vid}`, { config: {} }), 409);
}

/* ---------- 3. Revised PCMED route ---------- */
// A fresh test plan with one valid costed activity.
let [, fresh] = await call(U.dataentry, "GET", `/work-plans?year=${testYear}`);
if (fresh.plan?.status !== "Draft" || fresh.outputs?.length) throw new Error(`FY ${testYear} already has a work plan in use; choose an unused year`);
const [, refData] = await call(U.dataentry, "GET", `/work-plans/reference?year=${testYear}`);
[, fresh] = await call(U.dataentry, "POST", `/work-plans/${fresh.plan.id}/outputs`, { revision: fresh.plan.revision, objectiveId: refData.objectives[0].id, output: "TEST Workflow engine output", meansOfVerification: "Reports" });
[, fresh] = await call(U.dataentry, "PUT", `/work-plans/${fresh.plan.id}/activities`, {
  revision: fresh.plan.revision,
  activity: { outputId: fresh.outputs[0].id, description: "TEST Workflow engine activity", quarters: [{ quarter: 1, description: "TEST Q1 workshop", items: [{ naturalAccountId: refData.naturalAccounts[0].id, description: "Transport", fundingSource: "GOG", costingMethod: "quantity", quantity: 5, unitCost: 100, frequency: 1 }] }] },
});
const revisedId = fresh.plan.id;
console.log("\n— Revised route, plan", revisedId, `(FY ${testYear})`);
const act = (who, action, body = {}, headers = {}) => call(U[who], "POST", `/workflow/workPlan/${revisedId}/actions/${action}`, body, headers);
const stage = (res) => res.body?.state?.stage?.name;
let [, plan] = await call(U.dataentry, "GET", `/workflow/workPlan/${revisedId}/state`);
check("revised: draft resolves to WF-WP-INITIAL", plan.definition?.reference === "WF-WP-INITIAL", JSON.stringify(plan.definition));
r = await expect("revised: submit", await call(U.dataentry, "POST", `/work-plans/${revisedId}/submit`, {}), 200);
r = await expect("revised: submitter's own review start refused (role)", await act("dataentry", "startReview"), 403);
await expect("revised: reviewer commences (lock)", await act("reviewer", "startReview"), 200);
await expect("revised: reviewer recommends", await act("reviewer", "recommend"), 200);
r = await expect("revised: approver approves → Received by PCMED", await act("approver", "approve"), 200);
check("revised: stage Received by PCMED", stage(r) === "Received by PCMED", stage(r));
let [, st] = await call(U.pcmedapp, "GET", `/workflow/workPlan/${revisedId}/state`);
check("revised: Unit Head offered Review Personally + Assign Officer", ["reviewPersonally", "assign"].every((a) => st.actions.some((x) => x.action === a && x.available)), JSON.stringify(st.actions.map((x) => x.action)));
[, st] = await call(U.pcmedrev, "GET", `/workflow/workPlan/${revisedId}/state`);
check("revised: Review Officer offered no actions at receipt", st.actions.length === 0, JSON.stringify(st.actions));
r = await expect("revised: administrator cannot take the PCMED decision", await act("admin", "reviewPersonally"), 403);
r = await expect("revised: Review Officer cannot assign", await act("pcmedrev", "assign", { input: { officerId: 1 } }), 403);
let [, officers] = await call(U.pcmedapp, "GET", `/workflow/workPlan/${revisedId}/officers`);
const meRev = await (async () => {
  const [, a] = await call(U.pcmedrev, "GET", "/auth/me");
  const [, b] = await call(U.pcmedrev2, "GET", "/auth/me");
  return [a.user?.id ?? a.id, b.user?.id ?? b.id];
})();
check("revised: eligible officers listed with workload", Array.isArray(officers) && officers.length >= 2 && officers.every((o) => typeof o.openReviews === "number"), JSON.stringify(officers));
r = await expect("revised: assign ineligible officer refused", await act("pcmedapp", "assign", { input: { officerId: 1 } }), 400);
r = await expect("revised: assign Review Officer 1", await act("pcmedapp", "assign", { input: { officerId: meRev[0], instructions: "Check costing against the ceiling" } }), 200);
check("revised: stage Pending Review, assigned", stage(r) === "Pending Review" && r.body?.state?.task?.assigneeId === meRev[0], JSON.stringify(r.body?.state?.task));
r = await expect("revised: reassign without reason refused", await act("pcmedapp", "reassign", { input: { officerId: meRev[1] } }), 400);
r = await expect("revised: reassign to Review Officer 2", await act("pcmedapp", "reassign", { reason: "Workload balancing", input: { officerId: meRev[1] } }), 200);
r = await expect("revised: former assignee cannot commence", await act("pcmedrev", "commence"), 403);
r = await expect("revised: assignee commences", await act("pcmedrev2", "commence"), 200);
check("revised: stage Under Review", stage(r) === "Under Review", stage(r));
r = await expect("revised: approval recommendation needs every check", await act("pcmedrev2", "submitFindings", { input: { recommendation: "RecommendApproval", summary: "Fine", checklist: { costing: true, ceiling: false } } }), 400);
r = await expect("revised: submit findings (approve)", await act("pcmedrev2", "submitFindings", { input: { recommendation: "RecommendApproval", summary: "Costing consistent", checklist: { costing: true, ceiling: true } } }), 200);
check("revised: Pending Unit Head Decision", stage(r) === "Pending Unit Head Decision", stage(r));
r = await expect("revised: Review Officer cannot forward", await act("pcmedrev2", "approveForward"), 403);
r = await expect("revised: further review", await act("pcmedapp", "furtherReview", { reason: "Confirm Q3 phasing" }), 200);
check("revised: back to the same officer", stage(r) === "Returned for Further Review" && r.body?.state?.task?.assigneeId === meRev[1], JSON.stringify(r.body?.state?.task));
await expect("revised: officer resumes", await act("pcmedrev2", "commence"), 200);
r = await expect("revised: findings (return)", await act("pcmedrev2", "submitFindings", { input: { recommendation: "ReturnForCorrection", summary: "Q3 phasing unsupported" } }), 200);
r = await expect("revised: forwarding against the recommendation needs a reason", await act("pcmedapp", "approveForward"), 400);
r = await expect("revised: stale decision (wrong version) refused", await act("pcmedapp", "approveReturn", { reason: "Correct Q3", submissionVersion: 99 }), 409);
r = await expect("revised: Unit Head approves return to DAD", await act("pcmedapp", "approveReturn", { reason: "Correct the Q3 phasing", submissionVersion: r.body?.state?.submissionVersion ?? 1 }), 200);
check("revised: DAD Correction (unlocked)", stage(r) === "DAD Correction", stage(r));

r = await expect("revised: resubmit", await call(U.dataentry, "POST", `/work-plans/${revisedId}/submit`, { comment: "Q3 phasing corrected" }), 200);
await expect("revised: DAD review again", await act("reviewer", "startReview"), 200);
await expect("revised: DAD recommends again", await act("reviewer", "recommend"), 200);
// Concurrency: two approvals at once with different keys — exactly one succeeds.
const [c1, c2] = await Promise.all([act("approver", "approve", {}, { "Idempotency-Key": `t-${Date.now()}-a` }), act("approver", "approve", {}, { "Idempotency-Key": `t-${Date.now()}-b` })]);
check("revised: concurrent approvals → one success, one conflict", [c1[0], c2[0]].sort().join(",") === "200,409", `${c1[0]} ${c2[0]} ${c2[1]?.message ?? c1[1]?.message}`);
const resub = c1[0] === 200 ? c1 : c2;
check("revised: resubmission routed to the Unit Head (rule)", resub[1]?.state?.stage?.name === "Resubmitted to PCMED", resub[1]?.state?.stage?.name);
[, officers] = await call(U.pcmedapp, "GET", `/workflow/workPlan/${revisedId}/officers`);
check("revised: previous officer suggested", officers.some((o) => o.id === meRev[1] && o.previous), JSON.stringify(officers));
const key = `t-${Date.now()}-personal`;
r = await expect("revised: Unit Head reviews personally", await act("pcmedapp", "reviewPersonally", {}, { "Idempotency-Key": key }), 200);
const replay = await act("pcmedapp", "reviewPersonally", {}, { "Idempotency-Key": key });
check("revised: retried request replays, no second decision", replay[0] === 200 && replay[1].replay === true && replay[1].eventId === r.body.eventId, JSON.stringify(replay[1]).slice(0, 200));
r = await expect("revised: approve & forward (personal)", await act("pcmedapp", "approveForward", { input: { summary: "Corrections verified" } }), 200);
check("revised: Pending Director Review", stage(r) === "Pending Director Review", stage(r));
r = await expect("revised: Director returns to the Unit Head", await act("pcmeddir", "returnToUnitHead", { reason: "Clarify the capex line" }), 200);
check("revised: back to the Unit Head's personal review (rule)", stage(r) === "Under Review (Unit Head)", stage(r));
await expect("revised: forward again", await act("pcmedapp", "approveForward"), 200);
await expect("revised: Director endorses", await act("pcmeddir", "endorse"), 200);
r = await expect("revised: Chief Director return needs a reason", await act("chiefdir", "returnToDirector"), 400);
await expect("revised: Chief Director returns to the Director", await act("chiefdir", "returnToDirector", { reason: "Confirm alignment with the MTEF" }), 200);
await expect("revised: Director endorses again", await act("pcmeddir", "endorse"), 200);
r = await expect("revised: Unit Head cannot give final approval", await act("pcmedapp", "finalApprove"), 403);
r = await expect("revised: Chief Director approves", await act("chiefdir", "finalApprove"), 200);
check("revised: Approved and completed", stage(r) === "Approved" && r.body?.state?.completed === true, JSON.stringify(r.body?.state?.stage));
r = await expect("revised: no action after completion", await act("chiefdir", "finalApprove"), 409);

/* ---------- 4. Audit and notifications ---------- */
console.log("\n— Audit and notifications");
const [, hist] = await call(U.dataentry, "GET", `/work-plans/${revisedId}/history`);
const actions = (hist.events ?? hist.data ?? hist).map((e) => e.action);
check("audit: personal review and decision recorded separately", actions.includes("personalReviewCompleted") && actions.includes("approveForward"), actions.join(","));
check("audit: one event per decision (replay not duplicated)", actions.filter((a) => a === "reviewPersonally").length === 1, actions.filter((a) => a === "reviewPersonally").length);
const [, notes] = await call(U.pcmedrev2, "GET", "/notifications");
const list = notes.data ?? notes.notifications ?? notes;
check("notifications: the reassigned officer was notified", Array.isArray(list) && list.some((n) => /reassigned the review/.test(n.message)), JSON.stringify(list).slice(0, 200));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
