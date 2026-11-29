// Workflow Definition Repository: configuration lifecycle (spec §12–13).
//   Draft → Pending Authorisation → Authorised → Scheduled | Active → Superseded  (or Rejected / returned to Draft)
// Published versions are immutable. A version is frozen when submitted for authorisation; editing
// a draft changes its hash, which invalidates earlier test runs (validation is always recomputed).
// The System Administrator configures; authorisation is independent of the author and submitter
// and never by an administrator.
import { Op } from "sequelize";
import sequelize from "../config/database.js";
import { WorkflowEvent } from "../models/workflow.model.js";
import { WorkflowDefinition, WorkflowDefinitionVersion, WorkflowInstance, WorkflowTestRun } from "../models/workflowEngine.model.js";
import { PERMISSIONS, permissionsForRole } from "../utils/permissions.js";
import { ROLES } from "../utils/pageAccess.js";
import { ROLE_NAME } from "../utils/submissionTrack.js";
import { simulate, validate } from "./core.js";
import { ENGINE_EFFECTS, adapterFor, hashConfig, registeredModules } from "./engine.js";
import { MANDATORY_STAGES } from "./definitions/workPlan.js";
import { SCENARIOS } from "./scenarios/workPlan.js";

const fail = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const OPEN = ["Draft", "PendingAuthorisation", "Authorised", "Scheduled"];

async function need(user, permission) {
  const perms = await permissionsForRole(user.role);
  if (!perms[permission]) throw fail("Your role cannot take this step", 403);
  return perms;
}

async function audit(version, action, user, comment, details, transaction, from = version.status) {
  await WorkflowEvent.create(
    { entity_type: "workflowDefinition", entity_id: version.id, organization: null, action, from_status: from, to_status: version.status, comment: comment || null, actor_id: user.id, actor_name: user.name, actor_role: user.role, details: details ?? null, definition_version_id: version.id },
    { transaction },
  );
}

/** Activate scheduled versions whose effective date has arrived; supersede what they replace. */
export async function activateDue(now = new Date()) {
  const due = await WorkflowDefinitionVersion.findAll({ where: { status: "Scheduled", effective_from: { [Op.lte]: now } }, order: [["effective_from", "ASC"]] });
  for (const v of due)
    await sequelize.transaction(async (transaction) => {
      await WorkflowDefinitionVersion.update({ status: "Superseded", superseded_at: now }, { where: { definition_id: v.definition_id, status: "Active", id: { [Op.ne]: v.id } }, transaction });
      const from = v.status;
      await v.update({ status: "Active" }, { transaction });
      await audit(v, "activated", { id: null, name: "BITS (scheduled activation)", role: null }, `Effective ${v.effective_from.toISOString().slice(0, 10)}`, null, transaction, from);
    });
}

/** What the repository knows for validation: modules, statuses, roles, permissions, effects. */
function contextFor(config, reference) {
  const adapter = adapterFor(config.module);
  return {
    modules: registeredModules(),
    statuses: adapter.statuses,
    editableStatuses: adapter.editableStatuses,
    roles: ROLES.filter((r) => r !== "admin"),
    permissions: PERMISSIONS.map((p) => p.key),
    effects: [...adapter.effects, ...ENGINE_EFFECTS],
    mandatoryStages: MANDATORY_STAGES[reference] ?? [],
  };
}

const versionDto = (v, extra = {}) => ({
  id: v.id,
  version: v.version,
  status: v.status,
  hash: v.config_hash,
  changeDescription: v.change_description,
  changeJustification: v.change_justification,
  basedOnVersionId: v.based_on_version_id,
  createdBy: v.created_by,
  createdAt: v.created_at,
  submittedBy: v.submitted_by,
  submittedAt: v.submitted_at,
  authorisedBy: v.authorised_by,
  authorisedAt: v.authorised_at,
  authorisationReference: v.authorisation_reference,
  rejectedBy: v.rejected_by,
  rejectedAt: v.rejected_at,
  rejectionReason: v.rejection_reason,
  effectiveFrom: v.effective_from,
  publishedBy: v.published_by,
  publishedAt: v.published_at,
  supersededAt: v.superseded_at,
  ...extra,
});

/** The Workflow Management register (spec §6). */
export async function listDefinitions(user) {
  await need(user, "workflow.view");
  await activateDue();
  const defs = await WorkflowDefinition.findAll({ include: [{ model: WorkflowDefinitionVersion, as: "versions" }], order: [["module", "ASC"], ["reference", "ASC"]] });
  return defs.map((d) => {
    const versions = [...d.versions].sort((a, b) => b.version - a.version);
    const active = versions.find((v) => v.status === "Active");
    const pending = versions.find((v) => OPEN.includes(v.status) && v.id !== active?.id);
    return {
      id: d.id,
      reference: d.reference,
      name: d.name,
      module: d.module,
      processOwner: d.process_owner,
      finalAuthority: d.final_authority,
      status: active ? "Active" : (pending?.status ?? versions[0]?.status ?? "Draft"),
      activeVersion: active ? { id: active.id, version: active.version, effectiveFrom: active.effective_from } : null,
      pendingVersion: pending ? { id: pending.id, version: pending.version, status: pending.status } : null,
    };
  });
}

export async function getDefinition(user, id) {
  await need(user, "workflow.view");
  await activateDue();
  const d = await WorkflowDefinition.findByPk(id, { include: [{ model: WorkflowDefinitionVersion, as: "versions" }] });
  if (!d) throw fail("Workflow not found", 404);
  const counts = await WorkflowInstance.findAll({ where: { definition_version_id: d.versions.map((v) => v.id) }, attributes: ["definition_version_id", [sequelize.fn("COUNT", sequelize.col("id")), "n"]], group: ["definition_version_id"], raw: true });
  const inUse = new Map(counts.map((c) => [c.definition_version_id, Number(c.n)]));
  return {
    id: d.id,
    reference: d.reference,
    name: d.name,
    module: d.module,
    description: d.description,
    processOwner: d.process_owner,
    finalAuthority: d.final_authority,
    roles: Object.fromEntries(ROLES.map((r) => [r, ROLE_NAME[r] ?? r])),
    versions: [...d.versions].sort((a, b) => b.version - a.version).map((v) => versionDto(v, { instances: inUse.get(v.id) ?? 0 })),
  };
}

async function loadVersion(id, transaction) {
  const v = await WorkflowDefinitionVersion.findByPk(id, { include: [{ model: WorkflowDefinition, as: "definition" }], transaction, lock: transaction ? transaction.LOCK.UPDATE : undefined });
  if (!v) throw fail("Workflow version not found", 404);
  return v;
}

/** One version with its configuration, live validation and the latest test run for its exact hash. */
export async function getVersion(user, id) {
  await need(user, "workflow.view");
  const v = await loadVersion(id);
  const issues = validate(v.config, contextFor(v.config, v.definition.reference));
  const test = await WorkflowTestRun.findOne({ where: { version_id: v.id }, order: [["id", "DESC"]] });
  return {
    ...versionDto(v),
    definition: { id: v.definition.id, reference: v.definition.reference, name: v.definition.name, module: v.definition.module },
    config: v.config,
    editable: v.status === "Draft",
    validation: { issues, errors: issues.filter((i) => i.severity === "error").length, warnings: issues.filter((i) => i.severity === "warning").length },
    test: test ? { id: test.id, passed: test.passed, current: test.config_hash === v.config_hash, at: test.created_at, by: test.run_by, results: test.results } : null,
    scenarios: (SCENARIOS[v.definition.reference] ?? []).map((s) => ({ id: s.id, name: s.name })),
  };
}

/** Start a new draft from the active version (or another version). One open version per workflow. */
export async function createDraft(user, definitionId, { basedOnVersionId, changeDescription }) {
  await need(user, "workflow.configure");
  const vid = await sequelize.transaction(async (transaction) => {
    const d = await WorkflowDefinition.findByPk(definitionId, { transaction, lock: transaction.LOCK.UPDATE });
    if (!d) throw fail("Workflow not found", 404);
    const versions = await WorkflowDefinitionVersion.findAll({ where: { definition_id: d.id }, transaction });
    const open = versions.find((v) => ["Draft", "PendingAuthorisation", "Authorised", "Scheduled"].includes(v.status));
    if (open) throw fail(`Version ${open.version} is already ${open.status === "Draft" ? "in draft" : open.status.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase()}; complete or withdraw it first`, 409);
    const base = basedOnVersionId ? versions.find((v) => v.id === Number(basedOnVersionId)) : (versions.find((v) => v.status === "Active") ?? [...versions].sort((a, b) => b.version - a.version)[0]);
    if (!base) throw fail("There is no version to start from", 409);
    const v = await WorkflowDefinitionVersion.create(
      {
        definition_id: d.id,
        version: Math.max(...versions.map((x) => x.version)) + 1,
        status: "Draft",
        config: base.config,
        config_hash: hashConfig(base.config),
        change_description: String(changeDescription ?? "").trim() || null,
        based_on_version_id: base.id,
        created_by: user.name,
        created_by_id: user.id,
      },
      { transaction },
    );
    await audit(v, "versionCreated", user, `Version ${v.version} drafted from version ${base.version}`, { basedOn: base.version }, transaction);
    return v.id;
  });
  return getVersion(user, vid);
}

/** Save a draft's configuration. Published and submitted versions cannot change. */
export async function updateDraft(user, id, { config, changeDescription, changeJustification }) {
  await need(user, "workflow.configure");
  const vid = await sequelize.transaction(async (transaction) => {
    const v = await loadVersion(id, transaction);
    if (v.status !== "Draft") throw fail("Only a draft can be changed; this version is frozen", 409);
    const changes = {};
    if (config !== undefined) {
      if (!config || typeof config !== "object" || config.module !== v.definition.module) throw fail("The configuration must belong to the same module", 400);
      changes.config = config;
      changes.config_hash = hashConfig(config);
    }
    if (changeDescription !== undefined) changes.change_description = String(changeDescription ?? "").trim() || null;
    if (changeJustification !== undefined) changes.change_justification = String(changeJustification ?? "").trim() || null;
    const before = v.config_hash;
    await v.update(changes, { transaction });
    if (changes.config_hash && changes.config_hash !== before) await audit(v, "configurationChanged", user, "Draft configuration saved; earlier test results no longer apply", { hashBefore: before, hashAfter: v.config_hash }, transaction);
    return v.id;
  });
  return getVersion(user, vid);
}

/** Run the mandatory scenarios against the version's exact configuration (no records are touched). */
export async function testVersion(user, id) {
  await need(user, "workflow.configure");
  const v = await loadVersion(id);
  const scenarios = SCENARIOS[v.definition.reference] ?? [];
  if (!scenarios.length) throw fail("No mandatory test scenarios are defined for this workflow", 409);
  const perms = {};
  for (const r of ROLES) perms[r] = await permissionsForRole(r);
  const results = scenarios.map((s) => ({ id: s.id, name: s.name, ...simulate(v.config, s, { permissionsFor: (a) => perms[a.role] ?? {} }) }));
  const passed = results.every((r) => r.passed);
  await WorkflowTestRun.create({ version_id: v.id, config_hash: v.config_hash, passed, results, run_by: user.name, run_by_id: user.id });
  await audit(v, "tested", user, `${results.filter((r) => r.passed).length} of ${results.length} scenarios passed`, { passed, hash: v.config_hash });
  return getVersion(user, v.id);
}

async function readiness(v, transaction) {
  const issues = validate(v.config, contextFor(v.config, v.definition.reference));
  const errors = issues.filter((i) => i.severity === "error");
  const test = await WorkflowTestRun.findOne({ where: { version_id: v.id, config_hash: v.config_hash }, order: [["id", "DESC"]], transaction });
  const problems = [];
  if (errors.length) problems.push(`${errors.length} validation error${errors.length === 1 ? "" : "s"} remain`);
  if (!test) problems.push("the mandatory scenarios have not been run on this exact configuration");
  else if (!test.passed) problems.push("the latest test run did not pass");
  return { issues, problems, test };
}

export async function submitForAuthorisation(user, id, { changeJustification }) {
  await need(user, "workflow.configure");
  const vid = await sequelize.transaction(async (transaction) => {
    const v = await loadVersion(id, transaction);
    if (v.status !== "Draft") throw fail("Only a draft can be submitted for authorisation", 409);
    const justification = String(changeJustification ?? v.change_justification ?? "").trim();
    if (!justification) throw fail("Give the justification for the change", 400);
    const r = await readiness(v, transaction);
    if (r.problems.length) throw fail(`Not ready for authorisation: ${r.problems.join("; ")}`, 409, { problems: r.problems });
    const from = v.status;
    await v.update({ status: "PendingAuthorisation", change_justification: justification, submitted_by: user.name, submitted_by_id: user.id, submitted_at: new Date(), validation: { issues: r.issues, testRunId: r.test.id, hash: v.config_hash } }, { transaction });
    await audit(v, "submittedForAuthorisation", user, justification, { hash: v.config_hash, testRunId: r.test.id }, transaction, from);
    return v.id;
  });
  return getVersion(user, vid);
}

export async function authorise(user, id, { reference }) {
  await need(user, "workflow.authorise");
  if (user.role === "admin") throw fail("Administrators configure workflows; authorisation must come from the institutional authority", 403);
  const ref = String(reference ?? "").trim();
  if (!ref) throw fail("Give the authorisation reference (e.g. memo or minute number)", 400);
  const vid = await sequelize.transaction(async (transaction) => {
    const v = await loadVersion(id, transaction);
    if (v.status !== "PendingAuthorisation") throw fail("Only a version pending authorisation can be authorised", 409);
    if ([v.created_by_id, v.submitted_by_id].includes(user.id)) throw fail("Segregation of duties: you drafted or submitted this version", 403);
    if (v.validation?.hash !== v.config_hash) throw fail("The configuration differs from what was submitted", 409);
    const r = await readiness(v, transaction);
    if (r.problems.length) throw fail(`Cannot authorise: ${r.problems.join("; ")}`, 409);
    const from = v.status;
    await v.update({ status: "Authorised", authorised_by: user.name, authorised_by_id: user.id, authorised_at: new Date(), authorisation_reference: ref }, { transaction });
    await audit(v, "authorised", user, ref, { hash: v.config_hash }, transaction, from);
    return v.id;
  });
  return getVersion(user, vid);
}

/** Return for amendment (back to Draft) or reject outright. */
export async function rejectVersion(user, id, { reason, final }) {
  await need(user, "workflow.authorise");
  if (user.role === "admin") throw fail("Administrators cannot take authorisation decisions", 403);
  const why = String(reason ?? "").trim();
  if (!why) throw fail("Give the reason", 400);
  const vid = await sequelize.transaction(async (transaction) => {
    const v = await loadVersion(id, transaction);
    if (!["PendingAuthorisation", "Authorised"].includes(v.status)) throw fail("Only a version awaiting authorisation or publication can be returned or rejected", 409);
    const from = v.status;
    await v.update({ status: final ? "Rejected" : "Draft", rejected_by: user.name, rejected_at: new Date(), rejection_reason: why, authorised_by: null, authorised_by_id: null, authorised_at: null, authorisation_reference: null }, { transaction });
    await audit(v, final ? "rejected" : "returnedForAmendment", user, why, null, transaction, from);
    return v.id;
  });
  return getVersion(user, vid);
}

/** Publish an authorised version now (Active) or from a future date (Scheduled). */
export async function publish(user, id, { effectiveFrom }) {
  await need(user, "workflow.publish");
  const now = new Date();
  const when = effectiveFrom ? new Date(effectiveFrom) : now;
  if (Number.isNaN(when.getTime())) throw fail("Give a valid effective date", 400);
  if (when < new Date(now.getTime() - 60e3)) throw fail("The effective date cannot be in the past", 400);
  const vid = await sequelize.transaction(async (transaction) => {
    const v = await loadVersion(id, transaction);
    if (v.status !== "Authorised") throw fail("Only an authorised version can be published", 409);
    if (v.validation?.hash !== v.config_hash) throw fail("The configuration differs from what was authorised", 409);
    const scheduled = when > now;
    if (!scheduled) await WorkflowDefinitionVersion.update({ status: "Superseded", superseded_at: now }, { where: { definition_id: v.definition_id, status: "Active" }, transaction });
    const from = v.status;
    await v.update({ status: scheduled ? "Scheduled" : "Active", effective_from: when, published_by: user.name, published_by_id: user.id, published_at: now }, { transaction });
    await audit(v, scheduled ? "scheduled" : "published", user, `Effective ${when.toISOString().slice(0, 16).replace("T", " ")}`, null, transaction, from);
    return v.id;
  });
  return getVersion(user, vid);
}

/** Withdraw a draft or a version awaiting authorisation (it is kept, marked Rejected). */
export async function withdraw(user, id, { reason }) {
  await need(user, "workflow.configure");
  const vid = await sequelize.transaction(async (transaction) => {
    const v = await loadVersion(id, transaction);
    if (!["Draft", "PendingAuthorisation"].includes(v.status)) throw fail("Only a draft or a version awaiting authorisation can be withdrawn", 409);
    const from = v.status;
    await v.update({ status: "Rejected", rejected_by: user.name, rejected_at: new Date(), rejection_reason: String(reason ?? "").trim() || "Withdrawn by the configuration author" }, { transaction });
    await audit(v, "withdrawn", user, v.rejection_reason, null, transaction, from);
    return v.id;
  });
  return getVersion(user, vid);
}

/** The configuration audit trail of a workflow (all versions). */
export async function definitionHistory(user, id) {
  await need(user, "workflow.view");
  const ids = (await WorkflowDefinitionVersion.findAll({ where: { definition_id: id }, attributes: ["id", "version"] })).map((v) => [v.id, v.version]);
  const ver = new Map(ids);
  const rows = await WorkflowEvent.findAll({ where: { entity_type: "workflowDefinition", entity_id: [...ver.keys()] }, order: [["id", "ASC"]] });
  return rows.map((r) => ({ id: r.id, version: ver.get(r.entity_id), action: r.action, from: r.from_status, to: r.to_status, comment: r.comment, actor: r.actor_name, actorRole: ROLE_NAME[r.actor_role] ?? r.actor_role, details: r.details, at: r.createdAt }));
}
