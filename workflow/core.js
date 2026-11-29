// Central Workflow Engine — pure core (no database). The live engine (engine.js), validation
// and the simulator all use these functions, so a definition is executed, validated and tested
// by the same rules.
//
// A definition (schema 1) is plain JSON:
//   { schema, module, scope, stages: [Stage], transitions: [Transition] }
//   Stage      { key, name, type: start|userTask|end, lane, status, role, permission, assignment, editable, timelineDays, description }
//              assignment: "role" (any eligible officer) | "assignee" (only the assigned officer)
//   Transition { key, from, action, label, to, kind, permission (string|string[]), condition, guards, effects, sod,
//                actorRef, clearsActors, requiresReason, notify }
//              kind: forward | return | assign | reassign | commence | complete
//              condition: routing rule (first matching transition for the action wins)
//              guards: [{ when: Condition, message }] — the action is unavailable unless each holds
//   Condition  { fact, op, value } | { all: [...] } | { any: [...] } | { not: Condition }
//
// Mandatory controls (not configurable; enforced here and in engine.js): backend permission,
// institutional scope, task ownership, segregation of duties on approvals, a reason for every
// return or reassignment, routes only along defined transitions, and an audit record per action.

export const OPERATORS = ["eq", "neq", "in", "notIn", "gt", "gte", "lt", "lte", "isEmpty", "notEmpty"];
export const STAGE_TYPES = ["start", "userTask", "end"];
export const TRANSITION_KINDS = ["forward", "return", "assign", "reassign", "commence", "complete"];
export const ASSIGNMENT_METHODS = ["role", "assignee"];
/** Kinds that always need a recorded reason, whatever the configuration says. */
export const REASON_KINDS = new Set(["return", "reassign"]);

/** Facts a condition may test (anything else is rejected by validation). */
export const FACTS = {
  returnedByPcmed: { label: "Previously returned by PCMED", type: "boolean" },
  recommendation: { label: "Review recommendation", type: "enum", values: ["ReturnForCorrection", "RecommendApproval"] },
  openCorrectionObservations: { label: "Unresolved observations", type: "number" },
  reviewMode: { label: "PCMED review mode", type: "enum", values: ["personal", "delegated"] },
  planningStage: { label: "Planning stage", type: "enum", values: ["Initial", "Revised"] },
  submissionVersion: { label: "Formal submission version", type: "number" },
};

/** Segregation-of-duties references: the officer who took an earlier step. */
export const SOD_REFS = {
  submitter: "Officer who submitted",
  recommender: "DAD Reviewer who recommended",
  dadApprover: "DAD Approving Officer who approved",
  verificationStarter: "PCMED officer who took it for verification",
  reviewOfficer: "PCMED Review Officer who reviewed",
  unitHead: "PCMED Unit Head who reviewed personally",
  director: "Director who endorsed",
};

const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);

/** Evaluate a structured condition against facts. Unknown operators or facts are false. */
export function evaluate(cond, facts) {
  if (!cond) return true;
  if (cond.all) return cond.all.every((c) => evaluate(c, facts));
  if (cond.any) return cond.any.some((c) => evaluate(c, facts));
  if (cond.not) return !evaluate(cond.not, facts);
  const v = facts[cond.fact];
  switch (cond.op) {
    case "eq":
      return v === cond.value;
    case "neq":
      return v !== cond.value;
    case "in":
      return asList(cond.value).includes(v);
    case "notIn":
      return !asList(cond.value).includes(v);
    case "gt":
      return Number(v) > Number(cond.value);
    case "gte":
      return Number(v) >= Number(cond.value);
    case "lt":
      return Number(v) < Number(cond.value);
    case "lte":
      return Number(v) <= Number(cond.value);
    case "isEmpty":
      return v === null || v === undefined || v === "" || v === 0;
    case "notEmpty":
      return !(v === null || v === undefined || v === "" || v === 0);
    default:
      return false;
  }
}

/** A condition in words, for registers, traces and audit records. */
export function describeCondition(cond) {
  if (!cond) return "Always";
  if (cond.all) return cond.all.map(describeCondition).join(" and ");
  if (cond.any) return `(${cond.any.map(describeCondition).join(" or ")})`;
  if (cond.not) return `not (${describeCondition(cond.not)})`;
  const f = FACTS[cond.fact]?.label ?? cond.fact;
  const ops = { eq: "is", neq: "is not", in: "is one of", notIn: "is not one of", gt: ">", gte: "≥", lt: "<", lte: "≤", isEmpty: "is empty", notEmpty: "is not empty" };
  return ["isEmpty", "notEmpty"].includes(cond.op) ? `${f} ${ops[cond.op]}` : `${f} ${ops[cond.op] ?? cond.op} ${asList(cond.value).join(", ")}`;
}

export const stageOf = (def, key) => def.stages.find((s) => s.key === key) ?? null;
export const stageForStatus = (def, status) => def.stages.find((s) => s.status === status) ?? null;
export const actionsFrom = (def, stageKey) => [...new Set(def.transitions.filter((t) => t.from === stageKey).map((t) => t.action))];

/** The transition an action takes from a stage, given the facts (decision rules in order). */
export function route(def, stageKey, action, facts) {
  const candidates = def.transitions.filter((t) => t.from === stageKey && t.action === action);
  if (!candidates.length) return { error: "notPermitted" };
  const t = candidates.find((c) => evaluate(c.condition, facts));
  return t ? { transition: t } : { error: "noRoute" };
}

/**
 * Why `actor` may not take `transition` now (empty list = permitted). Pure: the caller supplies
 * the actor's permissions, the open task, the record's earlier actors and the facts.
 *   actor   { id, role }
 *   perms   { permission: boolean }
 *   task    { assigneeId } | null
 *   actors  { submitter: id, recommender: id, ... }
 */
export function blockers(def, transition, { actor, perms, task, actors = {}, facts = {}, reason, input = {} }) {
  const out = [];
  const stage = stageOf(def, transition.from);
  for (const p of asList(transition.permission)) if (!perms[p]) out.push({ code: "permission", message: `Your role does not hold the permission “${p}”` });
  // Only the assigned officer acts on an assigned task (supervisory actions excepted).
  if (stage?.assignment === "assignee" && !["reassign"].includes(transition.kind) && task?.assigneeId && task.assigneeId !== actor.id)
    out.push({ code: "notAssigned", message: "This task is assigned to another officer" });
  for (const ref of asList(transition.sod)) if (actors[ref] && actors[ref] === actor.id) out.push({ code: "sod", message: `Segregation of duties: you are the ${SOD_REFS[ref]?.toLowerCase() ?? ref}` });
  for (const g of asList(transition.guards)) if (!evaluate(g.when, facts)) out.push({ code: "guard", message: g.message });
  if ((REASON_KINDS.has(transition.kind) || transition.requiresReason) && reason !== undefined && !String(reason ?? "").trim())
    out.push({ code: "reason", message: "A reason is required" });
  if (["assign", "reassign"].includes(transition.kind) && input.officerId !== undefined && !input.officerId) out.push({ code: "officer", message: "Choose an officer" });
  return out;
}

/* ---------- validation (spec §14) ---------- */

const issue = (severity, element, message, fix) => ({ severity, element, message, fix });

/**
 * Validate a definition. `ctx` supplies what the repository knows: roles, permissions and the
 * effects the module adapter can execute. Returns [{ severity: error|warning, element, message, fix }].
 */
export function validate(def, ctx) {
  const out = [];
  const stages = def?.stages ?? [];
  const transitions = def?.transitions ?? [];
  if (def?.schema !== 1) out.push(issue("error", null, "Unsupported definition schema", "Use schema 1"));
  if (!ctx.modules.includes(def?.module)) out.push(issue("error", null, `Unknown module “${def?.module}”`, "Choose a workflow-enabled module"));

  const keys = new Map();
  for (const s of stages) {
    if (!s.key || !/^[a-zA-Z][\w-]{0,59}$/.test(s.key)) out.push(issue("error", s.key, "Stage reference is missing or invalid", "Use letters, digits, - or _ (max 60)"));
    if (keys.has(s.key)) out.push(issue("error", s.key, `Duplicate stage reference “${s.key}”`, "Give each stage a unique reference"));
    keys.set(s.key, s);
    if (!STAGE_TYPES.includes(s.type)) out.push(issue("error", s.key, `Unsupported stage type “${s.type}”`, `Use one of: ${STAGE_TYPES.join(", ")}`));
    if (!s.name) out.push(issue("error", s.key, "Stage has no name", "Name the stage"));
    if (!ctx.statuses.includes(s.status)) out.push(issue("error", s.key, `Status “${s.status}” is not a status of this module`, "Map the stage to a module status"));
    if (s.type === "userTask") {
      if (!ctx.roles.includes(s.role)) out.push(issue("error", s.key, `Responsible role “${s.role ?? "none"}” does not exist`, "Choose a responsible role"));
      if (!ctx.permissions.includes(s.permission)) out.push(issue("error", s.key, `Stage permission “${s.permission ?? "none"}” does not exist`, "Choose the permission that identifies eligible officers"));
      if (!ASSIGNMENT_METHODS.includes(s.assignment)) out.push(issue("error", s.key, `Unsupported assignment method “${s.assignment}”`, `Use one of: ${ASSIGNMENT_METHODS.join(", ")}`));
    }
  }
  const starts = stages.filter((s) => s.type === "start");
  const ends = stages.filter((s) => s.type === "end");
  if (starts.length !== 1) out.push(issue("error", null, `A workflow needs exactly one start event (found ${starts.length})`, "Keep one start stage"));
  if (!ends.length) out.push(issue("error", null, "No completion (end) event", "Add an end stage"));

  const groups = new Map();
  const tkeys = new Set();
  for (const t of transitions) {
    const el = t.key ?? `${t.from}→${t.to}`;
    if (!t.key || tkeys.has(t.key)) out.push(issue("error", el, "Transition reference missing or duplicated", "Give each transition a unique reference"));
    tkeys.add(t.key);
    if (!keys.has(t.from)) out.push(issue("error", el, `Source stage “${t.from}” does not exist`, "Connect the transition to an existing stage"));
    if (!keys.has(t.to)) out.push(issue("error", el, `Destination “${t.to}” does not exist`, "Choose an existing destination"));
    if (keys.get(t.from)?.type === "end") out.push(issue("error", el, "A transition leaves a completion event", "Remove it; completed workflows do not continue"));
    if (!TRANSITION_KINDS.includes(t.kind)) out.push(issue("error", el, `Unsupported transition kind “${t.kind}”`, `Use one of: ${TRANSITION_KINDS.join(", ")}`));
    for (const p of asList(t.permission)) if (!ctx.permissions.includes(p)) out.push(issue("error", el, `Permission “${p}” does not exist`, "Choose an existing permission"));
    if (!asList(t.permission).length) out.push(issue("error", el, "No permission controls this action", "Every action needs a backend permission"));
    for (const e of asList(t.effects)) if (!ctx.effects.includes(e)) out.push(issue("error", el, `Effect “${e}” cannot be executed by the ${def.module} module`, "Remove the effect or choose a supported one"));
    for (const r of [...asList(t.actorRef), ...asList(t.clearsActors)]) if (!SOD_REFS[r]) out.push(issue("error", el, `Unknown officer reference “${r}”`, "Use a defined reference"));
    for (const r of asList(t.sod)) if (!SOD_REFS[r]) out.push(issue("error", el, `Unknown segregation-of-duties reference “${r}”`, "Use a defined reference"));
    checkCondition(t.condition, el, out);
    for (const g of asList(t.guards)) {
      checkCondition(g.when, el, out);
      if (!g.message) out.push(issue("error", el, "A guard has no explanation for users", "Explain why the action is unavailable"));
    }
    const k = `${t.from}|${t.action}`;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  // Decision rules: one action from one stage must always lead somewhere.
  for (const [k, ts] of groups) {
    const [from, action] = k.split("|");
    if (ts.length > 1 && ts.some((t, i) => i < ts.length - 1 && !t.condition)) out.push(issue("error", `${from}`, `Action “${action}” has an unconditional rule before others, so later rules never apply`, "Put conditional rules first and the default last"));
    if (ts.length > 1 && ts[ts.length - 1].condition) out.push(issue("error", `${from}`, `Action “${action}” has no default route when no condition matches`, "Add a final rule without a condition"));
  }

  // Reachability from the start, and a path to completion from every stage (loops are allowed).
  const next = (k) => transitions.filter((t) => t.from === k).map((t) => t.to);
  const reach = new Set();
  const stack = starts.map((s) => s.key);
  while (stack.length) {
    const k = stack.pop();
    if (reach.has(k)) continue;
    reach.add(k);
    stack.push(...next(k));
  }
  for (const s of stages) if (!reach.has(s.key)) out.push(issue("error", s.key, `Stage “${s.name}” cannot be reached from the start`, "Connect it or remove it"));
  const endKeys = new Set(ends.map((s) => s.key));
  const canFinish = new Set(endKeys);
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of transitions) if (canFinish.has(t.to) && !canFinish.has(t.from)) (canFinish.add(t.from), (grew = true));
  }
  for (const s of stages) if (s.type !== "end" && reach.has(s.key) && !canFinish.has(s.key)) out.push(issue("error", s.key, `Dead end: no route from “${s.name}” leads to completion`, "Add a route onward or back into the main flow"));
  for (const s of stages) if (s.type === "userTask" && !next(s.key).length) out.push(issue("error", s.key, `Stage “${s.name}” has no actions`, "Add at least one action"));

  // Approval authority: every route to completion passes the module's mandatory approval stages,
  // and approvals are segregated from the submission.
  for (const required of ctx.mandatoryStages ?? []) {
    if (!keys.has(required)) {
      out.push(issue("error", null, `Mandatory approval stage “${required}” is missing`, "Restore the mandatory stage"));
      continue;
    }
    // Remove the stage: if completion is still reachable from the start, it can be bypassed.
    const seen = new Set();
    const st = starts.map((s) => s.key);
    while (st.length) {
      const k = st.pop();
      if (seen.has(k) || k === required) continue;
      seen.add(k);
      st.push(...next(k));
    }
    if ([...endKeys].some((e) => seen.has(e))) out.push(issue("error", required, `Approval bypass: completion is reachable without “${keys.get(required).name}”`, "Route every path to completion through this stage"));
  }
  for (const t of transitions) {
    if (t.kind === "forward" && keys.get(t.from)?.lane === "DAD" && keys.get(t.from)?.type === "userTask" && t.actorRef !== "submitter" && !asList(t.sod).includes("submitter"))
      out.push(issue("error", t.key, "A DAD review or approval step does not exclude the submitting officer", "Add segregation of duties: submitter"));
    if (REASON_KINDS.has(t.kind) && t.requiresReason === false) out.push(issue("warning", t.key, "Returns and reassignments always require a reason; the setting is ignored", "Remove requiresReason: false"));
  }
  // Locking consistency: a submitted record is editable only before review starts, and only
  // the DAD correction stage reopens it.
  for (const s of stages) if (s.editable && !(ctx.editableStatuses ?? []).includes(s.status)) out.push(issue("error", s.key, `Records cannot be editable at status “${s.status}”`, "Only draft, correction and pre-review stages may be editable"));
  for (const t of transitions) if (t.kind === "return" && !keys.get(t.to)?.editable && keys.get(t.to)?.lane === "DAD") out.push(issue("warning", t.key, "A return to the DAD lands on a stage where records stay locked", "Return to the DAD correction stage"));
  return out;
}

function checkCondition(cond, el, out) {
  if (!cond) return;
  if (cond.all || cond.any) return asList(cond.all ?? cond.any).forEach((c) => checkCondition(c, el, out));
  if (cond.not) return checkCondition(cond.not, el, out);
  if (!FACTS[cond.fact]) out.push(issue("error", el, `Unknown decision fact “${cond.fact}”`, `Use one of: ${Object.keys(FACTS).join(", ")}`));
  if (!OPERATORS.includes(cond.op)) out.push(issue("error", el, `Operator “${cond.op}” is not an approved operator`, `Use one of: ${OPERATORS.join(", ")}`));
  const f = FACTS[cond.fact];
  if (f?.type === "enum" && !["isEmpty", "notEmpty"].includes(cond.op) && asList(cond.value).some((v) => !f.values.includes(v)))
    out.push(issue("error", el, `“${cond.value}” is not a value of ${f.label}`, `Use one of: ${f.values.join(", ")}`));
}

/** Record who took a step (transition.actorRef) and forget refs a new round clears (clearsActors). */
export function applyActors(actors, transition, actorId) {
  for (const r of asList(transition.clearsActors)) delete actors[r];
  if (transition.actorRef) actors[transition.actorRef] = actorId;
  return actors;
}

/* ---------- simulation (spec §15) ---------- */

/**
 * Run a scenario against a definition without touching any record. A scenario is a list of
 * steps { actor: { id, role }, action, facts?, reason?, input?, expect: "ok" | blocker code | "notPermitted" }
 * and starts at the start stage (or `scenario.at`). Returns { passed, trace }.
 */
export function simulate(def, scenario, { permissionsFor }) {
  let stage = scenario.at ?? def.stages.find((s) => s.type === "start")?.key;
  const actors = { ...(scenario.actors ?? {}) };
  let task = scenario.task ?? null;
  // The facts a fresh submission has in the live engine, unless the scenario says otherwise.
  let facts = { openCorrectionObservations: 0, returnedByPcmed: false, submissionVersion: 0, recommendation: null, reviewMode: null, ...(scenario.facts ?? {}) };
  const trace = [];
  let passed = true;
  for (const step of scenario.steps) {
    facts = { ...facts, ...(step.facts ?? {}) };
    const from = stage;
    const r = route(def, stage, step.action, facts);
    let outcome;
    let reasons = [];
    if (r.error) outcome = r.error;
    else {
      reasons = blockers(def, r.transition, { actor: step.actor, perms: permissionsFor(step.actor), task, actors, facts, reason: step.reason ?? "", input: step.input ?? {} });
      outcome = reasons.length ? reasons[0].code : "ok";
    }
    const ok = outcome === (step.expect ?? "ok");
    if (!ok) passed = false;
    if (outcome === "ok") {
      const t = r.transition;
      stage = t.to;
      applyActors(actors, t, step.actor.id);
      if (t.kind === "assign" || t.kind === "reassign") task = { assigneeId: step.input?.officerId ?? null };
      else if (t.effects?.includes("selfAssign")) task = { assigneeId: step.actor.id };
      else if (t.effects?.includes("assignPreviousOfficer")) task = { assigneeId: actors.reviewOfficer ?? task?.assigneeId ?? null };
      else if (t.kind !== "commence") task = null;
      if (t.effects?.includes("setReviewModePersonal")) facts.reviewMode = "personal";
      if (t.effects?.includes("setReviewModeDelegated")) facts.reviewMode = "delegated";
      if (t.kind === "return" && stageOf(def, t.from)?.lane !== "DAD") facts.returnedByPcmed = true;
    }
    trace.push({
      stage: stageOf(def, from)?.name ?? from,
      role: step.actor.role,
      action: step.action,
      condition: r.transition ? describeCondition(r.transition.condition) : "—",
      outcome,
      expected: step.expect ?? "ok",
      ok,
      next: stageOf(def, stage)?.name ?? stage,
      reasons: reasons.map((x) => x.message),
    });
  }
  if (scenario.expectEnd && stageOf(def, stage)?.key !== scenario.expectEnd) passed = false;
  return { passed, finalStage: stage, trace };
}
