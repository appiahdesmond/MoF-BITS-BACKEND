// Work Plan workflow definitions, as seeded into the Workflow Definition Repository by migration
// 20261130130000. After seeding, the repository copy is authoritative and published versions are
// immutable; changing this file does not change a seeded definition.
//
// LEGACY: the route in force before the central engine (DAD review → DAD approval → PCMED
// verification). Existing submissions keep it until they complete.
// Review timelines are not set: the Ministry has not yet approved them (spec §36).
// INITIAL: the revised PCMED route (spec §16–18): Unit Head receipt, personal or delegated review,
// findings, Unit Head decision, Director endorsement, Chief Director approval.

const DAD_STAGES = [
  { key: "draft", name: "Preparation", type: "start", lane: "DAD", status: "Draft", role: "data_entry", permission: "workPlan.submit", assignment: "role", editable: true, description: "The Data Entry Officer prepares the work plan." },
  { key: "dadReview", name: "Pending DAD Review", type: "userTask", lane: "DAD", status: "PendingReview", role: "reviewer", permission: "workPlan.review", assignment: "role", editable: true, description: "Submitted; still editable by the Data Entry Officer until the DAD Reviewer opens it." },
  { key: "dadReviewing", name: "DAD Review", type: "userTask", lane: "DAD", status: "UnderReview", role: "reviewer", permission: "workPlan.review", assignment: "role", editable: false, description: "Review commenced; records locked." },
  { key: "dadApproval", name: "DAD Approval", type: "userTask", lane: "DAD", status: "PendingApproval", role: "approver", permission: "workPlan.approve", assignment: "role", editable: false, description: "The DAD Approving Officer approves and transmits the work plan to PCMED." },
  { key: "dadCorrection", name: "DAD Correction", type: "userTask", lane: "DAD", status: "Returned", role: "data_entry", permission: "workPlan.submit", assignment: "role", editable: true, description: "Returned for correction; records unlocked." },
];

// Interim: open observations are closed on resubmission, as before the engine. Phase 5 replaces
// this with DAD responses and PCMED assessment (spec §27–30).
const SUBMIT_EFFECTS = ["validateRecords", "stampSubmission", "createSubmissionVersion", "resolveObservationsOnSubmit"];
const notifyPermission = (permission, event, message) => ({ to: "permission", permission, event, message });

const DAD_TRANSITIONS = (afterApproval) => [
  { key: "T01", from: "draft", action: "submit", label: "Submit for Review", to: "dadReview", kind: "forward", permission: "workPlan.submit", actorRef: "submitter", clearsActors: ["recommender", "dadApprover", "verificationStarter"], effects: SUBMIT_EFFECTS, notify: notifyPermission("workPlan.review", "created", "{actor} submitted the {record} work plan for review") },
  { key: "T02", from: "dadCorrection", action: "submit", label: "Submit for Review", to: "dadReview", kind: "forward", permission: "workPlan.submit", actorRef: "submitter", clearsActors: ["recommender", "dadApprover", "verificationStarter"], effects: SUBMIT_EFFECTS, notify: notifyPermission("workPlan.review", "resubmitted", "{actor} resubmitted the {record} work plan for review") },
  { key: "T03", from: "dadReview", action: "startReview", label: "Commence Review", to: "dadReviewing", kind: "commence", permission: "workPlan.review", sod: ["submitter"], effects: ["commenceReview"], notify: notifyPermission("workPlan.submit", "viewed", "{actor} started reviewing the {record} work plan; editing is now locked") },
  { key: "T04", from: "dadReview", action: "return", label: "Return for Correction", to: "dadCorrection", kind: "return", permission: ["workPlan.return", "workPlan.review"], effects: ["returnToDad"], notify: notifyPermission("workPlan.submit", "returned", "{actor} returned the {record} work plan for correction: {reason}") },
  { key: "T05", from: "dadReviewing", action: "recommend", label: "Recommend for Approval", to: "dadApproval", kind: "forward", permission: "workPlan.review", sod: ["submitter"], actorRef: "recommender", effects: ["validateRecords", "stampRecommendation"], notify: notifyPermission("workPlan.approve", "reviewed", "{actor} recommended the {record} work plan for approval") },
  { key: "T06", from: "dadReviewing", action: "return", label: "Return for Correction", to: "dadCorrection", kind: "return", permission: ["workPlan.return", "workPlan.review"], effects: ["returnToDad"], notify: notifyPermission("workPlan.submit", "returned", "{actor} returned the {record} work plan for correction: {reason}") },
  ...afterApproval,
  { key: "T08", from: "dadApproval", action: "return", label: "Return for Correction", to: "dadCorrection", kind: "return", permission: ["workPlan.return", "workPlan.approve"], effects: ["returnToDad"], notify: notifyPermission("workPlan.submit", "returned", "{actor} returned the {record} work plan for correction: {reason}") },
];

const meta = (reference, name, finalAuthority, description) => ({ reference, module: "workPlan", name, processOwner: "Director, PCMED", finalAuthority, description });

export const WORK_PLAN_LEGACY = {
  definition: meta("WF-WP-LEGACY", "Work Plan — legacy PCMED verification", "PCMED Unit Head (verification)", "The route in force before the central workflow engine. Retained for submissions already in progress and for Revised Work Plans until their revised route is confirmed."),
  config: {
    schema: 1,
    module: "workPlan",
    scope: { planningStages: ["Initial", "Revised"] },
    legacyAdminActions: true, // administrators could take every step before the engine; kept for this route only
    stages: [
      ...DAD_STAGES,
      { key: "pcmedVerification", name: "Submitted to PCMED", type: "userTask", lane: "PCMED", status: "SubmittedToPCMED", role: "pcmed_reviewer", permission: "pcmed.review", assignment: "role", editable: false, description: "Awaiting PCMED verification." },
      { key: "pcmedVerifying", name: "PCMED Verification", type: "userTask", lane: "PCMED", status: "UnderVerification", role: "pcmed_approver", permission: "pcmed.approve", assignment: "role", editable: false, description: "Taken for verification; awaiting verification." },
      { key: "verified", name: "Verified by PCMED", type: "end", lane: "PCMED", status: "Verified", description: "Verified by PCMED under the legacy route (not Chief Director approval)." },
    ],
    transitions: [
      ...DAD_TRANSITIONS([
        { key: "T07", from: "dadApproval", action: "approve", label: "Approve & Submit to PCMED", to: "pcmedVerification", kind: "forward", permission: "workPlan.approve", sod: ["submitter", "recommender"], actorRef: "dadApprover", effects: ["validateRecords", "stampDadApproval"], notify: notifyPermission("pcmed.review", "sent_to_pcmed", "{actor} approved the {record} work plan and submitted it to PCMED") },
      ]),
      { key: "T09", from: "pcmedVerification", action: "startVerification", label: "Take for Verification", to: "pcmedVerifying", kind: "commence", permission: "pcmed.review", actorRef: "verificationStarter", effects: ["stampVerificationStart"], notify: notifyPermission("pcmed.approve", "pcmed_reviewed", "{actor} took the {record} work plan for verification") },
      { key: "T10", from: "pcmedVerification", action: "return", label: "Return to DAD", to: "dadCorrection", kind: "return", permission: ["pcmed.return", "pcmed.review"], effects: ["returnToDad"], notify: notifyPermission("workPlan.submit", "pcmed_returned", "{actor} returned the {record} work plan for correction: {reason}") },
      { key: "T11", from: "pcmedVerifying", action: "verify", label: "Verify", to: "verified", kind: "complete", permission: "pcmed.approve", sod: ["verificationStarter"], effects: ["stampFinalApproval"], notify: notifyPermission("workPlan.submit", "pcmed_approved", "PCMED verified the {record} work plan") },
      { key: "T12", from: "pcmedVerifying", action: "return", label: "Return to DAD", to: "dadCorrection", kind: "return", permission: ["pcmed.return", "pcmed.approve"], effects: ["returnToDad"], notify: notifyPermission("workPlan.submit", "pcmed_returned", "{actor} returned the {record} work plan for correction: {reason}") },
    ],
  },
};

const notifyAssignee = (event, message) => ({ to: "assignee", event, message });
const OBS_GUARD = { when: { fact: "openCorrectionObservations", op: "eq", value: 0 }, message: "Unresolved observations must be resolved or formally withdrawn first" };
const RECEIPT_ACTIONS = (from, n) => [
  { key: `T${n}a`, from, action: "reviewPersonally", label: "Review Personally", to: "personalReview", kind: "commence", permission: "pcmed.assign", actorRef: "unitHead", effects: ["selfAssign", "setReviewModePersonal", "commencePcmedReview"] },
  { key: `T${n}b`, from, action: "assign", label: "Assign Officer", to: "officerReview", kind: "assign", permission: "pcmed.assign", effects: ["assignOfficer", "setReviewModeDelegated"], notify: notifyAssignee("workflow_task", "{actor} assigned you the review of the {record} work plan") },
];

export const WORK_PLAN_INITIAL = {
  definition: meta("WF-WP-INITIAL", "Initial Work Plan — PCMED review and approval", "Chief Director", "DAD preparation and internal approval, PCMED Unit Head receipt, personal or delegated technical review, Unit Head decision, Director endorsement and Chief Director approval."),
  config: {
    schema: 1,
    module: "workPlan",
    scope: { planningStages: ["Initial"] },
    stages: [
      ...DAD_STAGES,
      { key: "pcmedReceipt", name: "Received by PCMED", type: "userTask", lane: "PCMED", status: "ReceivedByPCMED", role: "pcmed_approver", permission: "pcmed.assign", assignment: "role", editable: false, description: "The Unit Head reviews personally or assigns a Review Officer." },
      { key: "pcmedResubmission", name: "Resubmitted to PCMED", type: "userTask", lane: "PCMED", status: "ResubmittedToPCMED", role: "pcmed_approver", permission: "pcmed.assign", assignment: "role", editable: false, description: "A corrected submission back with the Unit Head." },
      { key: "officerReview", name: "Pending Review", type: "userTask", lane: "PCMED", status: "PCMEDPendingReview", role: "pcmed_reviewer", permission: "pcmed.review", assignment: "assignee", editable: false, description: "Assigned to a Review Officer; review not yet commenced." },
      { key: "officerReviewing", name: "Under Review", type: "userTask", lane: "PCMED", status: "PCMEDUnderReview", role: "pcmed_reviewer", permission: "pcmed.review", assignment: "assignee", editable: false, description: "The Review Officer assesses the submission and submits findings to the Unit Head." },
      { key: "furtherReview", name: "Returned for Further Review", type: "userTask", lane: "PCMED", status: "ReturnedForFurtherReview", role: "pcmed_reviewer", permission: "pcmed.review", assignment: "assignee", editable: false, description: "The Unit Head asked the Review Officer to review further." },
      { key: "personalReview", name: "Under Review (Unit Head)", type: "userTask", lane: "PCMED", status: "PCMEDUnderReview", role: "pcmed_approver", permission: "pcmed.decide", assignment: "assignee", editable: false, description: "The Unit Head reviews personally." },
      { key: "unitHeadDecision", name: "Pending Unit Head Decision", type: "userTask", lane: "PCMED", status: "PendingUnitHeadDecision", role: "pcmed_approver", permission: "pcmed.decide", assignment: "role", editable: false, description: "The Unit Head decides on the Review Officer's findings." },
      { key: "director", name: "Pending Director Review", type: "userTask", lane: "Executive", status: "PendingDirectorReview", role: "pcmed_director", permission: "pcmed.endorse", assignment: "role", editable: false, description: "Directorate endorsement." },
      { key: "chiefDirector", name: "Pending Final Approval", type: "userTask", lane: "Executive", status: "PendingFinalApproval", role: "chief_director", permission: "pcmed.finalApprove", assignment: "role", editable: false, description: "Final approval." },
      { key: "approved", name: "Approved", type: "end", lane: "Executive", status: "Approved", description: "Approved by the Chief Director." },
    ],
    transitions: [
      ...DAD_TRANSITIONS([
        { key: "T07a", from: "dadApproval", action: "approve", label: "Approve & Submit to PCMED", to: "pcmedResubmission", kind: "forward", permission: "workPlan.approve", sod: ["submitter", "recommender"], actorRef: "dadApprover", condition: { fact: "returnedByPcmed", op: "eq", value: true }, effects: ["validateRecords", "stampDadApproval"], notify: notifyPermission("pcmed.assign", "resubmitted", "{actor} resubmitted the corrected {record} work plan to PCMED") },
        { key: "T07b", from: "dadApproval", action: "approve", label: "Approve & Submit to PCMED", to: "pcmedReceipt", kind: "forward", permission: "workPlan.approve", sod: ["submitter", "recommender"], actorRef: "dadApprover", effects: ["validateRecords", "stampDadApproval"], notify: notifyPermission("pcmed.assign", "sent_to_pcmed", "{actor} approved the {record} work plan and submitted it to PCMED") },
      ]),
      ...RECEIPT_ACTIONS("pcmedReceipt", 20),
      ...RECEIPT_ACTIONS("pcmedResubmission", 21),
      { key: "T22", from: "officerReview", action: "commence", label: "Commence Review", to: "officerReviewing", kind: "commence", permission: "pcmed.review", effects: ["commencePcmedReview"] },
      { key: "T23", from: "officerReview", action: "reassign", label: "Reassign Officer", to: "officerReview", kind: "reassign", permission: "pcmed.assign", effects: ["assignOfficer"], notify: notifyAssignee("workflow_task", "{actor} reassigned the review of the {record} work plan to you") },
      { key: "T24", from: "officerReviewing", action: "submitFindings", label: "Submit Review Findings", to: "unitHeadDecision", kind: "forward", permission: "pcmed.review", actorRef: "reviewOfficer", effects: ["recordFindings"], guards: [{ when: { any: [{ fact: "recommendation", op: "neq", value: "RecommendApproval" }, { fact: "openCorrectionObservations", op: "eq", value: 0 }] }, message: "Approval cannot be recommended while observations remain unresolved" }], notify: notifyPermission("pcmed.decide", "workflow_task", "{actor} submitted review findings on the {record} work plan") },
      { key: "T25", from: "officerReviewing", action: "reassign", label: "Reassign Officer", to: "officerReview", kind: "reassign", permission: "pcmed.assign", effects: ["assignOfficer"], notify: notifyAssignee("workflow_task", "{actor} reassigned the review of the {record} work plan to you") },
      { key: "T26", from: "furtherReview", action: "commence", label: "Resume Review", to: "officerReviewing", kind: "commence", permission: "pcmed.review", effects: ["commencePcmedReview"] },
      { key: "T27", from: "furtherReview", action: "reassign", label: "Reassign Officer", to: "officerReview", kind: "reassign", permission: "pcmed.assign", effects: ["assignOfficer"], notify: notifyAssignee("workflow_task", "{actor} reassigned the review of the {record} work plan to you") },
      { key: "T28", from: "unitHeadDecision", action: "furtherReview", label: "Return to Officer for Further Review", to: "furtherReview", kind: "return", permission: "pcmed.decide", effects: ["decideFindings", "assignPreviousOfficer"], notify: notifyAssignee("workflow_task", "{actor} returned the {record} work plan to you for further review: {reason}") },
      { key: "T29", from: "unitHeadDecision", action: "approveReturn", label: "Approve Return to DAD", to: "dadCorrection", kind: "return", permission: ["pcmed.decide", "pcmed.return"], effects: ["decideFindings", "returnToDad"], notify: notifyPermission("workPlan.submit", "workflow_returned", "PCMED returned the {record} work plan for correction: {reason}") },
      { key: "T30", from: "unitHeadDecision", action: "approveForward", label: "Approve Review & Forward to Director", to: "director", kind: "forward", permission: "pcmed.decide", effects: ["decideFindings"], guards: [OBS_GUARD], notify: notifyPermission("pcmed.endorse", "workflow_task", "{actor} approved the review of the {record} work plan and forwarded it for endorsement") },
      { key: "T31", from: "personalReview", action: "returnForCorrection", label: "Return to DAD for Correction", to: "dadCorrection", kind: "return", permission: ["pcmed.decide", "pcmed.return"], effects: ["recordPersonalReview", "returnToDad"], notify: notifyPermission("workPlan.submit", "workflow_returned", "PCMED returned the {record} work plan for correction: {reason}") },
      { key: "T32", from: "personalReview", action: "approveForward", label: "Approve Review & Forward to Director", to: "director", kind: "forward", permission: "pcmed.decide", effects: ["recordPersonalReview"], guards: [OBS_GUARD], notify: notifyPermission("pcmed.endorse", "workflow_task", "{actor} approved the review of the {record} work plan and forwarded it for endorsement") },
      { key: "T33a", from: "director", action: "returnToUnitHead", label: "Return to Unit Head", to: "personalReview", kind: "return", permission: "pcmed.endorse", condition: { fact: "reviewMode", op: "eq", value: "personal" }, effects: ["assignPreviousUnitHead"], notify: notifyAssignee("workflow_returned", "{actor} returned the {record} work plan to you: {reason}") },
      { key: "T33b", from: "director", action: "returnToUnitHead", label: "Return to Unit Head", to: "unitHeadDecision", kind: "return", permission: "pcmed.endorse", notify: notifyPermission("pcmed.decide", "workflow_returned", "{actor} returned the {record} work plan to the Unit Head: {reason}") },
      { key: "T34", from: "director", action: "endorse", label: "Endorse & Submit to Chief Director", to: "chiefDirector", kind: "forward", permission: "pcmed.endorse", actorRef: "director", notify: notifyPermission("pcmed.finalApprove", "workflow_task", "{actor} endorsed the {record} work plan for final approval") },
      { key: "T35", from: "chiefDirector", action: "returnToDirector", label: "Return to Director", to: "director", kind: "return", permission: "pcmed.finalApprove", notify: notifyPermission("pcmed.endorse", "workflow_returned", "{actor} returned the {record} work plan to the Director: {reason}") },
      { key: "T36", from: "chiefDirector", action: "finalApprove", label: "Approve Submission", to: "approved", kind: "complete", permission: "pcmed.finalApprove", sod: ["director"], effects: ["stampFinalApproval"], notify: notifyPermission("workPlan.submit", "workflow_completed", "The Chief Director approved the {record} work plan") },
    ],
  },
};

/** Stages every route to completion must pass (approval-bypass check). */
export const MANDATORY_STAGES = { "WF-WP-INITIAL": ["dadApproval", "director", "chiefDirector"], "WF-WP-LEGACY": ["dadApproval", "pcmedVerifying"] };
