// Work Plan statuses by meaning, shared by downstream consumers (consolidation, budget ceilings,
// later planning modules and reports).
//
// A plan is FINAL when its authorised route is complete: "Approved" by the Chief Director on the
// revised PCMED route, or "Verified" by PCMED on the legacy route (the authority that route had;
// legacy verifications are never relabelled as Chief Director approvals).

export const FINAL_STATUSES = ["Verified", "Approved"];

/** With PCMED (received, under review or awaiting a decision), on either route. */
export const WITH_PCMED_STATUSES = ["SubmittedToPCMED", "UnderVerification", "ReceivedByPCMED", "ResubmittedToPCMED", "PCMEDPendingReview", "PCMEDUnderReview", "PendingUnitHeadDecision", "ReturnedForFurtherReview", "PendingDirectorReview", "PendingFinalApproval"];

/** Reached PCMED: with PCMED or final. */
export const AT_PCMED_STATUSES = [...WITH_PCMED_STATUSES, ...FINAL_STATUSES];

export const isFinal = (status) => FINAL_STATUSES.includes(status);

/** The authority behind a final plan, in words. */
export const finalBasis = (status) => (status === "Approved" ? "Approved by the Chief Director" : status === "Verified" ? "Verified by PCMED (legacy route)" : null);
