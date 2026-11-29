"use strict";

// Seeds the Workflow Definition Repository and pins existing Work Plan lifecycles.
//
//   WF-WP-LEGACY  v1  Active — the route in force before the engine, recorded as authorised by this
//                      migration (reference MIG-20261130-LEGACY), effective from the beginning.
//   WF-WP-INITIAL v1  Draft  — the revised PCMED route. It must be validated, tested, independently
//                      authorised and published before any submission uses it.
//
// Every Work Plan already submitted gets an instance pinned to the legacy version at the stage its
// status shows (no status is changed), with the officers recorded on the plan for segregation of
// duties. Plans never submitted get an instance on their first submission, under whichever
// definition is then in force.
import crypto from "crypto";
import { WORK_PLAN_INITIAL, WORK_PLAN_LEGACY } from "../workflow/definitions/workPlan.js";

const hash = (config) => crypto.createHash("sha256").update(JSON.stringify(config)).digest("hex");
const MIGRATION = "System migration (legacy behaviour)";

/** @type {import('sequelize-cli').Migration} */
export default {
  async up(queryInterface) {
    const q = queryInterface.sequelize;
    const t = await q.transaction();
    try {
      const insertDefinition = async ({ definition: d }) => {
        await q.query(
          "INSERT INTO workflow_definitions (reference, module, name, description, process_owner, final_authority, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
          { replacements: [d.reference, d.module, d.name, d.description, d.processOwner, d.finalAuthority, MIGRATION], transaction: t },
        );
        const [[row]] = await q.query("SELECT id FROM workflow_definitions WHERE reference = ?", { replacements: [d.reference], transaction: t });
        return row.id;
      };
      const legacyId = await insertDefinition(WORK_PLAN_LEGACY);
      await q.query(
        `INSERT INTO workflow_definition_versions (definition_id, version, status, config, config_hash, change_description, change_justification, created_by,
           submitted_by, submitted_at, authorised_by, authorised_at, authorisation_reference, effective_from, published_by, published_at)
         VALUES (?, 1, 'Active', ?, ?, ?, ?, ?, ?, NOW(), ?, NOW(), 'MIG-20261130-LEGACY', '2000-01-01 00:00:00', ?, NOW())`,
        {
          replacements: [legacyId, JSON.stringify(WORK_PLAN_LEGACY.config), hash(WORK_PLAN_LEGACY.config), "Existing approval route, recorded as configured when the central workflow engine was introduced.", "Preserve the route and meaning of decisions already taken.", MIGRATION, MIGRATION, MIGRATION, MIGRATION],
          transaction: t,
        },
      );
      const initialId = await insertDefinition(WORK_PLAN_INITIAL);
      await q.query(
        "INSERT INTO workflow_definition_versions (definition_id, version, status, config, config_hash, change_description, created_by) VALUES (?, 1, 'Draft', ?, ?, ?, ?)",
        { replacements: [initialId, JSON.stringify(WORK_PLAN_INITIAL.config), hash(WORK_PLAN_INITIAL.config), "Revised PCMED review and approval route (Unit Head receipt, personal or delegated review, Director endorsement, Chief Director approval).", MIGRATION], transaction: t },
      );

      const [[legacy]] = await q.query("SELECT id FROM workflow_definition_versions WHERE definition_id = ? AND version = 1", { replacements: [legacyId], transaction: t });
      const stageFor = Object.fromEntries(WORK_PLAN_LEGACY.config.stages.map((s) => [s.status, s]));
      const [plans] = await q.query(
        `SELECT p.*, (SELECT COUNT(*) FROM work_plan_versions v WHERE v.work_plan_id = p.id AND v.status = 'PendingReview') AS submissions
           FROM work_plans p WHERE p.submitted_at IS NOT NULL`,
        { transaction: t },
      );
      for (const p of plans) {
        const stage = stageFor[p.status];
        if (!stage) throw new Error(`Work plan ${p.id} has status ${p.status}, which the legacy route does not recognise; reconcile it first`);
        const actors = Object.fromEntries(
          [["submitter", p.submitted_by_id], ["recommender", p.recommended_by_id], ["dadApprover", p.dad_approved_by_id], ["verificationStarter", p.reviewed_by_id]].filter(([, v]) => v),
        );
        const ref = `WP-${p.year}-${String(p.id).padStart(4, "0")}`;
        await q.query(
          `INSERT INTO workflow_instances (definition_version_id, module, record_id, reference, organization, stage, stage_entered_at, submission_version, actors, completed_at, legacy)
           VALUES (?, 'workPlan', ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          { replacements: [legacy.id, p.id, ref, p.organization, stage.key, p.updated_at, Number(p.submissions), JSON.stringify(actors), stage.type === "end" ? (p.approved_at ?? p.updated_at) : null], transaction: t },
        );
        if (stage.type === "userTask") {
          const [[inst]] = await q.query("SELECT id FROM workflow_instances WHERE module = 'workPlan' AND record_id = ?", { replacements: [p.id], transaction: t });
          await q.query(
            "INSERT INTO workflow_tasks (instance_id, open_instance_id, stage, role, permission, submission_version, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            { replacements: [inst.id, inst.id, stage.key, stage.role, stage.permission, Number(p.submissions), stage.key === "dadReviewing" ? p.dad_review_started_at : stage.key === "pcmedVerifying" ? p.review_started_at : null], transaction: t },
          );
        }
      }
      await t.commit();
    } catch (error) {
      await t.rollback();
      throw error;
    }
  },

  async down(queryInterface) {
    const q = queryInterface.sequelize;
    const [[{ n }]] = await q.query("SELECT COUNT(*) n FROM workflow_instances WHERE legacy = 0");
    if (Number(n)) throw new Error(`${n} lifecycle(s) started under the engine; reconcile them before removing the seeded definitions`);
    await q.query("DELETE FROM review_findings");
    await q.query("DELETE FROM workflow_tasks");
    await q.query("DELETE FROM workflow_instances");
    await q.query("DELETE FROM workflow_test_runs");
    await q.query("DELETE FROM workflow_definition_versions");
    await q.query("DELETE FROM workflow_definitions");
  },
};
