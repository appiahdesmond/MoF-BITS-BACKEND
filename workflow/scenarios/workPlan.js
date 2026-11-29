// Mandatory simulation scenarios (spec §15) for the Work Plan workflows. A version cannot be
// submitted for authorisation until every scenario for its definition passes against that exact
// configuration (bound by hash). Simulated officers are fictitious ids; nothing touches records.
//
// Not simulated here: concurrent decisions, idempotent retries and definition-version pinning,
// which are tested against the live engine (scripts/test-workflow-engine.mjs); expired
// delegation awaits the delegation register (Phase 7).

const A = {
  dataEntry: { id: 1, role: "data_entry" },
  dadReviewer: { id: 2, role: "reviewer" },
  dadApprover: { id: 3, role: "approver" },
  unitHead: { id: 10, role: "pcmed_approver" },
  officerA: { id: 11, role: "pcmed_reviewer" },
  officerB: { id: 12, role: "pcmed_reviewer" },
  director: { id: 20, role: "pcmed_director" },
  chief: { id: 30, role: "chief_director" },
};
const s = (actor, action, extra = {}) => ({ actor, action, reason: "Reason recorded", ...extra });

const DAD_ROUND = [s(A.dataEntry, "submit"), s(A.dadReviewer, "startReview"), s(A.dadReviewer, "recommend"), s(A.dadApprover, "approve")];
const EXECUTIVE = [s(A.director, "endorse"), s(A.chief, "finalApprove")];
const findings = (actor, recommendation, obs = 0) => s(actor, "submitFindings", { facts: { recommendation, openCorrectionObservations: obs } });

export const INITIAL_SCENARIOS = [
  { id: "personal", name: "Personal review by the Unit Head to final approval", expectEnd: "approved", steps: [...DAD_ROUND, s(A.unitHead, "reviewPersonally"), s(A.unitHead, "approveForward"), ...EXECUTIVE] },
  {
    id: "delegated",
    name: "Delegated review, findings recommending approval, endorsement and approval",
    expectEnd: "approved",
    steps: [...DAD_ROUND, s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }), s(A.officerA, "commence"), findings(A.officerA, "RecommendApproval"), s(A.unitHead, "approveForward"), ...EXECUTIVE],
  },
  {
    id: "returnResubmit",
    name: "Return to DAD, correction, internal approval and resubmission to the Unit Head",
    expectEnd: "approved",
    steps: [
      ...DAD_ROUND,
      s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }),
      s(A.officerA, "commence"),
      findings(A.officerA, "ReturnForCorrection", 2),
      s(A.unitHead, "approveForward", { expect: "guard" }),
      s(A.unitHead, "approveReturn"),
      ...DAD_ROUND.map((x) => ({ ...x, facts: { openCorrectionObservations: 0 } })),
      s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }),
      s(A.officerA, "commence"),
      findings(A.officerA, "RecommendApproval"),
      s(A.unitHead, "approveForward"),
      ...EXECUTIVE,
    ],
  },
  {
    id: "reassign",
    name: "Assignment and reassignment with a reason; only the current assignee may act",
    steps: [
      ...DAD_ROUND,
      s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }),
      s(A.unitHead, "reassign", { input: { officerId: A.officerB.id }, reason: "", expect: "reason" }),
      s(A.unitHead, "reassign", { input: { officerId: A.officerB.id } }),
      s(A.officerA, "commence", { expect: "notAssigned" }),
      s(A.officerB, "commence"),
    ],
  },
  {
    id: "furtherReview",
    name: "Unit Head returns findings to the officer for further review",
    expectEnd: "approved",
    steps: [
      ...DAD_ROUND,
      s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }),
      s(A.officerA, "commence"),
      findings(A.officerA, "RecommendApproval"),
      s(A.unitHead, "furtherReview"),
      s(A.officerB, "commence", { expect: "notAssigned" }),
      s(A.officerA, "commence"),
      findings(A.officerA, "RecommendApproval"),
      s(A.unitHead, "approveForward"),
      ...EXECUTIVE,
    ],
  },
  {
    id: "higherReturns",
    name: "Director returns to the Unit Head; Chief Director returns to the Director",
    expectEnd: "approved",
    steps: [
      ...DAD_ROUND,
      s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }),
      s(A.officerA, "commence"),
      findings(A.officerA, "RecommendApproval"),
      s(A.unitHead, "approveForward"),
      s(A.director, "returnToUnitHead"),
      s(A.unitHead, "approveForward"),
      s(A.director, "endorse"),
      s(A.chief, "returnToDirector", { reason: "", expect: "reason" }),
      s(A.chief, "returnToDirector"),
      ...EXECUTIVE,
    ],
  },
  { id: "directorReturnPersonal", name: "Director return after a personal review goes back to the Unit Head's review", expectEnd: "personalReview", steps: [...DAD_ROUND, s(A.unitHead, "reviewPersonally"), s(A.unitHead, "approveForward"), s(A.director, "returnToUnitHead")] },
  {
    id: "permissions",
    name: "Officers cannot take actions outside their authority",
    steps: [
      s(A.dataEntry, "submit"),
      s(A.dataEntry, "startReview", { expect: "permission" }),
      s(A.dadReviewer, "startReview"),
      s(A.dadReviewer, "recommend"),
      s(A.dadReviewer, "approve", { expect: "permission" }),
      s(A.dadApprover, "approve"),
      s(A.officerA, "assign", { input: { officerId: A.officerA.id }, expect: "permission" }),
      s(A.director, "endorse", { expect: "notPermitted" }),
      s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }),
      s(A.officerA, "commence"),
      s(A.officerA, "approveForward", { expect: "notPermitted" }),
      findings(A.officerA, "RecommendApproval"),
      s(A.officerA, "approveForward", { expect: "permission" }),
      s(A.unitHead, "approveForward"),
      s(A.unitHead, "endorse", { expect: "permission" }),
    ],
  },
  { id: "segregation", name: "The submitting officer cannot review their own submission", actors: {}, steps: [{ ...s({ id: 2, role: "data_entry" }, "submit") }, s(A.dadReviewer, "startReview", { expect: "sod" })] },
  {
    id: "observations",
    name: "Unresolved observations block an approval recommendation and onward submission",
    steps: [
      ...DAD_ROUND,
      s(A.unitHead, "assign", { input: { officerId: A.officerA.id } }),
      s(A.officerA, "commence"),
      { ...findings(A.officerA, "RecommendApproval", 1), expect: "guard" },
      findings(A.officerA, "ReturnForCorrection", 1),
      s(A.unitHead, "approveForward", { expect: "guard" }),
      s(A.unitHead, "approveReturn", { reason: "", expect: "reason" }),
      s(A.unitHead, "approveReturn"),
    ],
  },
];

export const LEGACY_SCENARIOS = [
  { id: "verify", name: "DAD approval and PCMED verification", expectEnd: "verified", steps: [...DAD_ROUND, s(A.officerA, "startVerification"), s(A.unitHead, "verify")] },
  { id: "pcmedReturn", name: "PCMED return and resubmission", steps: [...DAD_ROUND, s(A.officerA, "return", { reason: "", expect: "reason" }), s(A.officerA, "return"), s(A.dataEntry, "submit")] },
  { id: "segregation", name: "Submitter cannot review; recommender cannot approve", steps: [s({ id: 2, role: "data_entry" }, "submit"), s(A.dadReviewer, "startReview", { expect: "sod" })] },
  { id: "permissions", name: "Officers cannot take actions outside their authority", steps: [s(A.dataEntry, "submit"), s(A.dadApprover, "startReview", { expect: "permission" }), s(A.dadReviewer, "startReview"), s(A.dataEntry, "recommend", { expect: "permission" })] },
];

export const SCENARIOS = { "WF-WP-INITIAL": INITIAL_SCENARIOS, "WF-WP-LEGACY": LEGACY_SCENARIOS };
