import { Router } from "express";
import { protectRoutes } from "../middleware/routesProtect.js";
import { requirePage } from "../utils/pageAccess.js";
import { adapterFor, eligibleOfficers, perform, stateFor } from "../workflow/engine.js";
import * as lifecycle from "../workflow/lifecycle.js";
import { actionableCounts, reviewContext, submissionRegister } from "../workflow/register.js";
import * as obs from "../workflow/observations.js";
import { ReviewObservation } from "../models/workflowEngine.model.js";

// Central Workflow Engine API.
//   /api/workflow/:module/:id/...  execution on a record (state, eligible officers, actions)
//   /api/workflows/...             the Workflow Definition Repository (register, versions, lifecycle)
// Permissions, scope, ownership and rules are enforced in the engine and lifecycle services.
const wrap = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (error.statusCode && error.statusCode < 500)
      return res.status(error.statusCode).json({ message: error.message, code: error.code, reasons: error.reasons, problems: error.problems, validation: error.validation, revision: error.revision });
    next(error);
  }
};
const PAGE = { workPlan: "workPlan" };
const modulePage = (req, res, next) => (PAGE[req.params.module] ? requirePage(PAGE[req.params.module])(req, res, next) : res.status(404).json({ message: "Unknown module" }));

export const execution = Router();
execution.use(protectRoutes);
// Central PCMED register (Review Workbench) and the user's actionable-task counts (sidebar).
execution.get("/register", wrap(async (req, res) => res.json(await submissionRegister(req.user))));
execution.get("/counts", wrap(async (req, res) => res.json(await actionableCounts(req.user))));
// Structured review observations (scope, stage and role checks in workflow/observations.js).
const observationPage = async (req, res, next) => {
  const o = await ReviewObservation.findByPk(Number(req.params.oid), { attributes: ["module"] });
  if (!o || !PAGE[o.module]) return res.status(404).json({ message: "Observation not found" });
  return requirePage(PAGE[o.module])(req, res, next);
};
const oid = (req) => Number(req.params.oid);
execution.delete("/observations/:oid", observationPage, wrap(async (req, res) => res.json(await obs.deleteDraft(req.user, oid(req)))));
execution.put("/observations/:oid", observationPage, wrap(async (req, res) => res.json(await obs.amendObservation(req.user, oid(req), req.body || {}))));
execution.post("/observations/:oid/decision", observationPage, wrap(async (req, res) => res.json(await obs.decideObservation(req.user, oid(req), req.body || {}))));
execution.post("/observations/:oid/withdraw", observationPage, wrap(async (req, res) => res.json(await obs.withdrawObservation(req.user, oid(req), req.body || {}))));
execution.post("/observations/:oid/response", observationPage, wrap(async (req, res) => res.json(await obs.respondToObservation(req.user, oid(req), req.body || {}))));
execution.post("/observations/:oid/assessment", observationPage, wrap(async (req, res) => res.json(await obs.assessObservation(req.user, oid(req), req.body || {}))));
execution.get("/:module/:id/observations", modulePage, wrap(async (req, res) => res.json(await obs.listObservations(req.user, req.params.module, Number(req.params.id)))));
execution.post("/:module/:id/observations", modulePage, wrap(async (req, res) => res.json(await obs.raiseObservation(req.user, req.params.module, Number(req.params.id), req.body || {}))));
// Original versus revised (PCMED and executives).
execution.get(
  "/:module/:id/comparison",
  modulePage,
  wrap(async (req, res) => {
    const ctx = await reviewContext(req.user, req.params.module, Number(req.params.id)); // internal-access check
    if (!ctx.received) return res.json({ available: false, reason: "This submission has not reached PCMED." });
    const adapter = adapterFor(req.params.module);
    const record = await adapter.load(req.user, Number(req.params.id));
    const { WorkflowInstance } = await import("../models/workflowEngine.model.js");
    const instance = await WorkflowInstance.findOne({ where: { module: req.params.module, record_id: record.id } });
    res.json(adapter.compareSubmissions ? await adapter.compareSubmissions(record, instance) : { available: false, reason: "Comparison is not available for this module." });
  }),
);
execution.get("/:module/:id/review", modulePage, wrap(async (req, res) => res.json(await reviewContext(req.user, req.params.module, Number(req.params.id)))));
execution.get(
  "/:module/:id/state",
  modulePage,
  wrap(async (req, res) => {
    const record = await adapterFor(req.params.module).load(req.user, Number(req.params.id));
    res.json(await stateFor(req.user, req.params.module, record));
  }),
);
execution.get("/:module/:id/officers", modulePage, wrap(async (req, res) => res.json(await eligibleOfficers(req.user, req.params.module, Number(req.params.id)))));
execution.post(
  "/:module/:id/actions/:action",
  modulePage,
  wrap(async (req, res) => {
    const { module, id, action } = req.params;
    const body = req.body || {};
    const result = await perform(req.user, module, Number(id), action, { reason: body.reason, input: body.input, submissionVersion: body.submissionVersion, revision: body.revision, requestKey: req.get("Idempotency-Key") || body.requestKey });
    const record = await adapterFor(module).load(req.user, Number(id));
    res.json({ replay: Boolean(result.replay), eventId: result.event?.id ?? null, state: await stateFor(req.user, module, record) });
  }),
);

export const definitions = Router();
definitions.use(protectRoutes);
definitions.get("/", wrap(async (req, res) => res.json(await lifecycle.listDefinitions(req.user))));
definitions.get("/versions/:vid", wrap(async (req, res) => res.json(await lifecycle.getVersion(req.user, Number(req.params.vid)))));
definitions.put("/versions/:vid", wrap(async (req, res) => res.json(await lifecycle.updateDraft(req.user, Number(req.params.vid), req.body || {}))));
for (const [path, fn] of [
  ["test", (u, id) => lifecycle.testVersion(u, id)],
  ["submit", (u, id, b) => lifecycle.submitForAuthorisation(u, id, b)],
  ["authorise", (u, id, b) => lifecycle.authorise(u, id, b)],
  ["reject", (u, id, b) => lifecycle.rejectVersion(u, id, b)],
  ["publish", (u, id, b) => lifecycle.publish(u, id, b)],
  ["withdraw", (u, id, b) => lifecycle.withdraw(u, id, b)],
])
  definitions.post(`/versions/:vid/${path}`, wrap(async (req, res) => res.json(await fn(req.user, Number(req.params.vid), req.body || {}))));
definitions.get("/:id", wrap(async (req, res) => res.json(await lifecycle.getDefinition(req.user, Number(req.params.id)))));
definitions.get("/:id/history", wrap(async (req, res) => res.json(await lifecycle.definitionHistory(req.user, Number(req.params.id)))));
definitions.post("/:id/versions", wrap(async (req, res) => res.json(await lifecycle.createDraft(req.user, Number(req.params.id), req.body || {}))));
