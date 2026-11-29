// Integration test of structured review observations, the formal return, DAD responses,
// resubmission, original-versus-revised comparison and assessment, against a local API only.
//   TEST_PASSWORD=… node scripts/test-review-observations.mjs <unusedYear>
// Creates a Finance Headquarters test plan for the year and takes it through the revised route.
const API = process.env.API ?? "http://localhost:7005/api";
const year = Number(process.argv[2]);
const { TEST_PASSWORD } = process.env;
if (!year || !TEST_PASSWORD) throw new Error("Usage: TEST_PASSWORD=… test-review-observations.mjs <unusedYear>");

const login = async (u) => {
  const r = await fetch(`${API}/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: u, password: TEST_PASSWORD }) });
  if (r.status !== 200) throw new Error(`login ${u}: ${r.status}`);
  return r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
};
const call = async (cookie, method, path, body) => {
  const r = await fetch(API + path, { method, headers: { "Content-Type": "application/json", Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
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
const expect = async (name, [status, body], want) => {
  check(name, status === want, `${status} ${body?.message ?? JSON.stringify(body).slice(0, 160)}`);
  return body;
};

const U = {};
for (const u of ["dataentry", "reviewer", "approver", "pcmedrev", "pcmedrev2", "pcmedapp", "pcmeddir", "chiefdir"]) U[u] = await login(u);
const me = async (u) => {
  const [, b] = await call(U[u], "GET", "/auth/me");
  return b.user?.id ?? b.id;
};
const officer2 = await me("pcmedrev2");

// A fresh plan with one costed activity.
let [, d] = await call(U.dataentry, "GET", `/work-plans?year=${year}`);
if (d.plan?.status !== "Draft" || d.outputs?.length) throw new Error(`FY ${year} is in use`);
const [, ref] = await call(U.dataentry, "GET", `/work-plans/reference?year=${year}`);
[, d] = await call(U.dataentry, "POST", `/work-plans/${d.plan.id}/outputs`, { revision: d.plan.revision, objectiveId: ref.objectives[0].id, output: "TEST Observation output", meansOfVerification: "Reports" });
const outputId = d.outputs[0].id;
[, d] = await call(U.dataentry, "PUT", `/work-plans/${d.plan.id}/activities`, {
  revision: d.plan.revision,
  activity: { outputId, description: "TEST Training workshop", quarters: [{ quarter: 1, description: "TEST Q1 workshop", items: [{ naturalAccountId: ref.naturalAccounts[0].id, description: "Transport", fundingSource: "GOG", costingMethod: "quantity", quantity: 10, unitCost: 100, frequency: 1 }] }] },
});
const id = d.plan.id;
const activityId = d.outputs[0].activities[0].id;
const itemId = d.outputs[0].activities[0].quarters[0].items[0].id;
const act = (u, action, body = {}) => call(U[u], "POST", `/workflow/workPlan/${id}/actions/${action}`, body);
const observations = (u) => call(U[u], "GET", `/workflow/workPlan/${id}/observations`);
console.log(`— plan ${id} (FY ${year})`);
for (const [u, a] of [["dataentry", "submit"], ["reviewer", "startReview"], ["reviewer", "recommend"], ["approver", "approve"]]) await expect(`DAD ${a}`, await act(u, a), 200);
await expect("Unit Head assigns Review Officer 2", await act("pcmedapp", "assign", { input: { officerId: officer2 } }), 200);

console.log("\n— Raising observations");
await expect("assigned officer cannot raise before commencing", await call(U.pcmedrev2, "POST", `/workflow/workPlan/${id}/observations`, { category: "Advisory", finding: "x" }), 403);
await expect("officer commences", await act("pcmedrev2", "commence"), 200);
await expect("another officer cannot raise", await call(U.pcmedrev, "POST", `/workflow/workPlan/${id}/observations`, { category: "Advisory", finding: "x" }), 403);
await expect("DAD cannot raise", await call(U.dataentry, "POST", `/workflow/workPlan/${id}/observations`, { category: "Advisory", finding: "x" }), 403);
await expect("Correction Required needs a corrective action", await call(U.pcmedrev2, "POST", `/workflow/workPlan/${id}/observations`, { category: "CorrectionRequired", finding: "Unit cost above the benchmark" }), 400);
await expect("record outside the plan refused", await call(U.pcmedrev2, "POST", `/workflow/workPlan/${id}/observations`, { category: "Advisory", finding: "x", targetType: "activity", targetId: 1 }), 400);
let o = await expect(
  "officer raises a Correction Required observation on the activity",
  await call(U.pcmedrev2, "POST", `/workflow/workPlan/${id}/observations`, { category: "CorrectionRequired", targetType: "activity", targetId: activityId, field: "Unit cost", finding: "Transport unit cost above the benchmark", correctiveAction: "Apply the benchmark rate", evidenceReference: "Benchmark circular 2026/04" }),
  200,
);
o = await expect("officer raises an Advisory observation", await call(U.pcmedrev2, "POST", `/workflow/workPlan/${id}/observations`, { category: "Advisory", finding: "Consider naming the venue" }), 200);
const [corr, adv] = o.observations;
check("raised as drafts, targets labelled", corr.status === "Draft" && adv.status === "Draft" && /Training workshop/.test(corr.targetLabel), JSON.stringify(o.observations.map((x) => [x.status, x.targetLabel])));
await expect("officer revises own draft", await call(U.pcmedrev2, "PUT", `/workflow/observations/${adv.id}`, { finding: "Consider naming the venue and dates" }), 200);
await expect("approval recommendation blocked by the open correction", await act("pcmedrev2", "submitFindings", { input: { recommendation: "RecommendApproval", summary: "x", checklist: { a: true } } }), 409);
await expect("findings: return for correction", await act("pcmedrev2", "submitFindings", { input: { recommendation: "ReturnForCorrection", summary: "Costing above benchmark" } }), 200);
[, o] = await observations("pcmedapp");
check("submitting findings proposes the drafts", o.observations.every((x) => x.status === "PendingAuthorisation") && o.counts.pendingAuthorisation === 2, JSON.stringify(o.counts));
[, o] = await observations("dataentry");
check("DAD sees no proposed observations", o.observations.length === 0 && o.internal === false, JSON.stringify(o).slice(0, 200));

console.log("\n— Unit Head authorisation");
await expect("return blocked while proposals undecided", await act("pcmedapp", "approveReturn", { reason: "Correct costing" }), 409);
await expect("officer cannot authorise", await call(U.pcmedrev2, "POST", `/workflow/observations/${corr.id}/decision`, { decision: "authorise" }), 403);
await expect("Unit Head amends with a reason", await call(U.pcmedapp, "PUT", `/workflow/observations/${corr.id}`, { correctiveAction: "Apply the 2026 benchmark rate of GH₵80", reason: "Make the corrective action specific" }), 200);
await expect("Unit Head amendment without a reason refused", await call(U.pcmedapp, "PUT", `/workflow/observations/${corr.id}`, { finding: "x" }), 400);
await expect("Unit Head authorises the correction", await call(U.pcmedapp, "POST", `/workflow/observations/${corr.id}/decision`, { decision: "authorise" }), 200);
await expect("rejection needs a justification", await call(U.pcmedapp, "POST", `/workflow/observations/${adv.id}/decision`, { decision: "reject" }), 400);
await expect("Unit Head rejects the advisory", await call(U.pcmedapp, "POST", `/workflow/observations/${adv.id}/decision`, { decision: "reject", reason: "Not material" }), 200);
o = await expect("Unit Head raises an authorised Advisory", await call(U.pcmedapp, "POST", `/workflow/workPlan/${id}/observations`, { category: "Advisory", finding: "Attach the attendance plan" }), 200);
const own = o.observations.find((x) => x.raisedBy && x.status === "Authorised" && x.category === "Advisory");
check("Unit Head's own observation is authorised", Boolean(own), JSON.stringify(o.observations.map((x) => x.status)));
let r = await expect("Unit Head approves the return", await act("pcmedapp", "approveReturn", { reason: "Correct the transport costing" }), 200);

console.log("\n— DAD correction");
[, o] = await observations("dataentry");
check("DAD sees the 2 communicated observations, not the rejected one", o.observations.length === 2 && o.observations.every((x) => x.status === "Communicated") && !o.observations.some((x) => x.id === adv.id), JSON.stringify(o.observations.map((x) => [x.reference, x.status])));
check("DAD sees the amended wording, not internal history", o.observations.find((x) => x.id === corr.id)?.correctiveAction.includes("GH₵80") && o.observations.find((x) => x.id === corr.id)?.history.length === 0, JSON.stringify(o.observations[0]?.history));
await expect("resubmission blocked until the correction is answered", await call(U.dataentry, "POST", `/work-plans/${id}/submit`, {}), 400);
await expect("DAD Reviewer cannot respond (no edit permission)", await call(U.reviewer, "POST", `/workflow/observations/${corr.id}/response`, { responseType: "Amended", response: "x" }), 403);
await expect("DAD cannot resolve", await call(U.dataentry, "POST", `/workflow/observations/${corr.id}/assessment`, { outcome: "resolve", assessment: "done" }), 403);
// Amend the observed record and add an activity the observations did not ask for.
[, d] = await call(U.dataentry, "GET", `/work-plans?year=${year}`);
[, d] = await call(U.dataentry, "PATCH", `/work-plans/${id}/cost-items/${itemId}`, { revision: d.plan.revision, unitCost: 80 });
[, d] = await call(U.dataentry, "PUT", `/work-plans/${id}/activities`, {
  revision: d.plan.revision,
  activity: { outputId, description: "TEST Added during correction", quarters: [{ quarter: 2, description: "TEST Q2", items: [{ naturalAccountId: ref.naturalAccounts[0].id, description: "Stationery", fundingSource: "GOG", costingMethod: "quantity", quantity: 2, unitCost: 50, frequency: 1 }] }] },
});
await expect("DAD responds: amended", await call(U.dataentry, "POST", `/workflow/observations/${corr.id}/response`, { responseType: "Amended", response: "Unit cost set to GH₵80", evidence: "Revised costing sheet" }), 200);
await expect("DAD responds to the advisory: justified", await call(U.dataentry, "POST", `/workflow/observations/${own.id}/response`, { responseType: "Justified", response: "Attendance plan held by HR" }), 200);
await expect("resubmit", await call(U.dataentry, "POST", `/work-plans/${id}/submit`, { comment: "Costing corrected" }), 200);
for (const [u, a] of [["reviewer", "startReview"], ["reviewer", "recommend"]]) await expect(`DAD ${a}`, await act(u, a), 200);
r = await expect("DAD approves → resubmitted to PCMED", await act("approver", "approve"), 200);
check("stage Resubmitted to PCMED", r.state?.stage?.name === "Resubmitted to PCMED", r.state?.stage?.name);

console.log("\n— Assessment and comparison");
await expect("Unit Head assigns the previous officer", await act("pcmedapp", "assign", { input: { officerId: officer2 } }), 200);
await expect("officer commences", await act("pcmedrev2", "commence"), 200);
[, o] = await observations("pcmedrev2");
check("responses under assessment", o.observations.filter((x) => x.responseType).every((x) => x.status === "UnderAssessment"), JSON.stringify(o.observations.map((x) => [x.reference, x.status])));
const [cs, cmp] = await call(U.pcmedapp, "GET", `/workflow/workPlan/${id}/comparison`);
check("comparison available: version 1 → 2", cs === 200 && cmp.available && cmp.base.version === 1 && cmp.target.version === 2, JSON.stringify(cmp).slice(0, 200));
const amended = cmp.changes?.find((c) => c.kinds.includes("Amended") && c.level === "item");
const added = cmp.changes?.find((c) => c.kinds.includes("Added"));
check("amended cost item linked to the observation", amended?.coveredByObservation === true && amended.diffCents === -20000, JSON.stringify(amended));
check("added activity flagged outside the observations", added && added.coveredByObservation === false && cmp.counts.outsideObservations >= 1, JSON.stringify(cmp.counts));
await expect("DAD cannot see the comparison", await call(U.dataentry, "GET", `/workflow/workPlan/${id}/comparison`), 403);
await expect("approval still blocked: correction under assessment", await act("pcmedrev2", "submitFindings", { input: { recommendation: "RecommendApproval", summary: "x", checklist: { a: true } } }), 409);
await expect("reopen needs an explanation", await call(U.pcmedrev2, "POST", `/workflow/observations/${corr.id}/assessment`, { outcome: "reopen" }), 400);
await expect("officer resolves the correction", await call(U.pcmedrev2, "POST", `/workflow/observations/${corr.id}/assessment`, { outcome: "resolve", assessment: "Benchmark applied" }), 200);
await expect("findings: recommend approval", await act("pcmedrev2", "submitFindings", { input: { recommendation: "RecommendApproval", summary: "Corrections verified; added activity reasonable", checklist: { a: true } } }), 200);
await expect("Unit Head forwards (advisory open does not block)", await act("pcmedapp", "approveForward"), 200);
await expect("Director endorses", await act("pcmeddir", "endorse"), 200);
r = await expect("Chief Director approves", await act("chiefdir", "finalApprove"), 200);

console.log("\n— Records");
const [, tr] = await call(U.dataentry, "GET", `/submissions/workPlan/${id}/tracker`);
const dadActions = tr.history.map((e) => e.action);
check("DAD history hides drafts, proposals and internal decisions", !dadActions.some((a) => ["observationRaised", "observationAuthorised", "observationRejected", "observationAmended"].includes(a)) && dadActions.includes("observationResponded"), dadActions.join(","));
[, o] = await observations("pcmedapp");
const c = o.observations.find((x) => x.id === corr.id);
check("PCMED sees the full history of the correction", c.status === "Resolved" && c.history.some((h) => h.kind === "text") && c.history.some((h) => h.kind === "assessment"), JSON.stringify(c.history.map((h) => h.kind)));
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
