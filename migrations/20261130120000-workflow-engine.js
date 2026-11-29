"use strict";

// Central Workflow Engine (Phase 2). Additive only: new tables and nullable columns, a new role
// and new status values. Nothing existing is renamed, removed or rewritten.
//
//   workflow_definitions / workflow_definition_versions — the Workflow Definition Repository
//   workflow_instances / workflow_tasks                 — execution (one instance per record lifecycle)
//   review_findings                                     — Review Officer findings and Unit Head decisions
//   workflow_test_runs                                  — simulation results bound to a definition hash
//   workflow_events (+ columns, append-only trigger)    — the protected audit trail
//   notifications.dedupe_key                            — idempotent notifications
//
// Roles: pcmed_reviewer is now the PCMED Review Officer, pcmed_approver the PCMED Unit Head, and
// pcmed_director (Director, PCMED) is added. Existing users and decisions keep their role codes.

const ROLES_BEFORE = "'admin','data_entry','approver','reviewer','pcmed_reviewer','pcmed_approver','minister','deputy_minister','chief_director'";
const ROLES_AFTER = `${ROLES_BEFORE},'pcmed_director'`;

const WP_BEFORE = ["Draft", "PendingReview", "UnderReview", "PendingApproval", "SubmittedToPCMED", "UnderVerification", "Returned", "Verified"];
// Revised PCMED workflow statuses (spec §19). Legacy statuses stay for records on the legacy route.
const WP_AFTER = [
  ...WP_BEFORE,
  "ReceivedByPCMED",
  "ResubmittedToPCMED",
  "PCMEDPendingReview",
  "PCMEDUnderReview",
  "PendingUnitHeadDecision",
  "ReturnedForFurtherReview",
  "PendingDirectorReview",
  "PendingFinalApproval",
  "Approved",
];

const EVENTS_BEFORE = ["created", "reviewed", "approved", "viewed", "returned", "resubmitted", "sent_to_pcmed", "pcmed_reviewed", "pcmed_approved", "pcmed_returned"];
const EVENTS_AFTER = [...EVENTS_BEFORE, "workflow_task", "workflow_returned", "workflow_completed"];

const stamps = (S) => ({
  created_at: { type: S.DATE, allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP") },
  updated_at: { type: S.DATE, allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP") },
});

/** @type {import('sequelize-cli').Migration} */
export default {
  async up(queryInterface, Sequelize) {
    const q = queryInterface;
    const S = Sequelize;
    await q.sequelize.query(`ALTER TABLE users MODIFY role ENUM(${ROLES_AFTER}) DEFAULT 'data_entry'`);
    await q.changeColumn("work_plans", "status", { type: S.ENUM(...WP_AFTER), allowNull: false, defaultValue: "Draft" });
    await q.changeColumn("Notifications", "event", { type: S.ENUM(...EVENTS_AFTER), allowNull: false });
    await q.addColumn("Notifications", "dedupe_key", { type: S.STRING(191), allowNull: true, unique: true });

    await q.createTable("workflow_definitions", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      reference: { type: S.STRING(40), allowNull: false, unique: true },
      module: { type: S.STRING(40), allowNull: false },
      name: { type: S.STRING(200), allowNull: false },
      description: { type: S.TEXT, allowNull: true },
      process_owner: { type: S.STRING(200), allowNull: true },
      final_authority: { type: S.STRING(200), allowNull: true },
      created_by: { type: S.STRING, allowNull: true },
      ...stamps(S),
    });

    await q.createTable("workflow_definition_versions", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      definition_id: { type: S.INTEGER, allowNull: false, references: { model: "workflow_definitions", key: "id" }, onDelete: "RESTRICT" },
      version: { type: S.INTEGER, allowNull: false },
      status: { type: S.ENUM("Draft", "PendingAuthorisation", "Authorised", "Scheduled", "Active", "Superseded", "Rejected"), allowNull: false, defaultValue: "Draft" },
      config: { type: S.JSON, allowNull: false },
      config_hash: { type: S.CHAR(64), allowNull: false },
      change_description: { type: S.TEXT, allowNull: true },
      change_justification: { type: S.TEXT, allowNull: true },
      based_on_version_id: { type: S.INTEGER, allowNull: true },
      created_by: { type: S.STRING, allowNull: true },
      created_by_id: { type: S.INTEGER, allowNull: true },
      submitted_by: { type: S.STRING, allowNull: true },
      submitted_by_id: { type: S.INTEGER, allowNull: true },
      submitted_at: { type: S.DATE, allowNull: true },
      validation: { type: S.JSON, allowNull: true }, // the validation result the submission was frozen with
      authorised_by: { type: S.STRING, allowNull: true },
      authorised_by_id: { type: S.INTEGER, allowNull: true },
      authorised_at: { type: S.DATE, allowNull: true },
      authorisation_reference: { type: S.STRING(100), allowNull: true },
      rejected_by: { type: S.STRING, allowNull: true },
      rejected_at: { type: S.DATE, allowNull: true },
      rejection_reason: { type: S.TEXT, allowNull: true },
      effective_from: { type: S.DATE, allowNull: true },
      published_by: { type: S.STRING, allowNull: true },
      published_by_id: { type: S.INTEGER, allowNull: true },
      published_at: { type: S.DATE, allowNull: true },
      superseded_at: { type: S.DATE, allowNull: true },
      ...stamps(S),
    });
    await q.addIndex("workflow_definition_versions", ["definition_id", "version"], { unique: true, name: "wdv_definition_version" });

    await q.createTable("workflow_test_runs", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      version_id: { type: S.INTEGER, allowNull: false, references: { model: "workflow_definition_versions", key: "id" }, onDelete: "RESTRICT" },
      config_hash: { type: S.CHAR(64), allowNull: false },
      passed: { type: S.BOOLEAN, allowNull: false },
      results: { type: S.JSON, allowNull: false },
      run_by: { type: S.STRING, allowNull: true },
      run_by_id: { type: S.INTEGER, allowNull: true },
      ...stamps(S),
    });

    await q.createTable("workflow_instances", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      definition_version_id: { type: S.INTEGER, allowNull: false, references: { model: "workflow_definition_versions", key: "id" }, onDelete: "RESTRICT" },
      module: { type: S.STRING(40), allowNull: false },
      record_id: { type: S.INTEGER, allowNull: false },
      reference: { type: S.STRING(40), allowNull: false },
      organization: { type: S.STRING, allowNull: true },
      stage: { type: S.STRING(60), allowNull: false },
      stage_entered_at: { type: S.DATE, allowNull: false },
      submission_version: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      review_mode: { type: S.STRING(20), allowNull: true }, // personal | delegated (current PCMED round)
      actors: { type: S.JSON, allowNull: true }, // { submitter: userId, recommender: userId, ... } for segregation of duties
      completed_at: { type: S.DATE, allowNull: true },
      legacy: { type: S.BOOLEAN, allowNull: false, defaultValue: false }, // created by migration for an existing record
      ...stamps(S),
    });
    await q.addIndex("workflow_instances", ["module", "record_id"], { unique: true, name: "wi_module_record" });

    await q.createTable("workflow_tasks", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      instance_id: { type: S.INTEGER, allowNull: false, references: { model: "workflow_instances", key: "id" }, onDelete: "RESTRICT" },
      // Equals instance_id while the task is open, NULL once closed: one open task per instance.
      open_instance_id: { type: S.INTEGER, allowNull: true, unique: true },
      stage: { type: S.STRING(60), allowNull: false },
      role: { type: S.STRING(40), allowNull: true },
      permission: { type: S.STRING(60), allowNull: true },
      assignee_id: { type: S.INTEGER, allowNull: true },
      assignee_name: { type: S.STRING, allowNull: true },
      assigned_by_id: { type: S.INTEGER, allowNull: true },
      assigned_by: { type: S.STRING, allowNull: true },
      assigned_at: { type: S.DATE, allowNull: true },
      instructions: { type: S.TEXT, allowNull: true },
      due_at: { type: S.DATE, allowNull: true },
      started_at: { type: S.DATE, allowNull: true },
      completed_at: { type: S.DATE, allowNull: true },
      completed_by_id: { type: S.INTEGER, allowNull: true },
      completed_by: { type: S.STRING, allowNull: true },
      outcome: { type: S.STRING(60), allowNull: true },
      submission_version: { type: S.INTEGER, allowNull: false, defaultValue: 0 },
      ...stamps(S),
    });
    await q.addIndex("workflow_tasks", ["assignee_id", "completed_at"], { name: "wt_assignee_open" });

    await q.createTable("review_findings", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      instance_id: { type: S.INTEGER, allowNull: false, references: { model: "workflow_instances", key: "id" }, onDelete: "RESTRICT" },
      task_id: { type: S.INTEGER, allowNull: false, references: { model: "workflow_tasks", key: "id" }, onDelete: "RESTRICT" },
      submission_version: { type: S.INTEGER, allowNull: false },
      officer_id: { type: S.INTEGER, allowNull: false },
      officer: { type: S.STRING, allowNull: false },
      recommendation: { type: S.ENUM("ReturnForCorrection", "RecommendApproval"), allowNull: false },
      summary: { type: S.TEXT, allowNull: false },
      checklist: { type: S.JSON, allowNull: true },
      remarks: { type: S.TEXT, allowNull: true },
      decision: { type: S.STRING(30), allowNull: true }, // furtherReview | approveReturn | approveForward
      decided_by_id: { type: S.INTEGER, allowNull: true },
      decided_by: { type: S.STRING, allowNull: true },
      decided_at: { type: S.DATE, allowNull: true },
      override_reason: { type: S.TEXT, allowNull: true },
      ...stamps(S),
    });

    for (const [name, type] of [
      ["instance_id", S.INTEGER],
      ["definition_version_id", S.INTEGER],
      ["submission_version", S.INTEGER],
      ["stage_from", S.STRING(60)],
      ["stage_to", S.STRING(60)],
      ["responsible_before_id", S.INTEGER],
      ["responsible_after_id", S.INTEGER],
      ["request_key", S.STRING(100)],
    ])
      await q.addColumn("workflow_events", name, { type, allowNull: true });
    // A retried request (same idempotency key) cannot record the same decision twice.
    await q.addIndex("workflow_events", ["request_key"], { unique: true, name: "we_request_key" });

    // The audit trail is append-only. The application refuses changes (model hooks); the database
    // triggers below need the TRIGGER privilege and, with binary logging on, SUPER or
    // log_bin_trust_function_creators. Where the migration account lacks them a DBA installs
    // scripts/sql/workflow-events-append-only.sql.
    try {
      await q.sequelize.query(`CREATE TRIGGER workflow_events_no_update BEFORE UPDATE ON workflow_events FOR EACH ROW
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'workflow_events is append-only'`);
      await q.sequelize.query(`CREATE TRIGGER workflow_events_no_delete BEFORE DELETE ON workflow_events FOR EACH ROW
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'workflow_events is append-only'`);
    } catch (error) {
      console.warn(`[workflow-engine] Append-only triggers not installed (${error.parent?.code ?? error.message}); ask a DBA to run scripts/sql/workflow-events-append-only.sql`);
    }
  },

  async down(queryInterface, Sequelize) {
    const q = queryInterface;
    await q.sequelize.query("DROP TRIGGER IF EXISTS workflow_events_no_update");
    await q.sequelize.query("DROP TRIGGER IF EXISTS workflow_events_no_delete");
    await q.removeIndex("workflow_events", "we_request_key");
    for (const c of ["instance_id", "definition_version_id", "submission_version", "stage_from", "stage_to", "responsible_before_id", "responsible_after_id", "request_key"])
      await q.removeColumn("workflow_events", c);
    for (const t of ["review_findings", "workflow_tasks", "workflow_instances", "workflow_test_runs", "workflow_definition_versions", "workflow_definitions"]) await q.dropTable(t);
    await q.removeColumn("Notifications", "dedupe_key");
    // Records on the revised route cannot go back to a status the old ENUM lacks: refuse instead of rewriting them.
    const [[{ n }]] = await q.sequelize.query(`SELECT COUNT(*) n FROM work_plans WHERE status NOT IN (${WP_BEFORE.map((s) => `'${s}'`).join(",")})`);
    if (Number(n)) throw new Error(`${n} work plan(s) are on the revised PCMED workflow; reconcile them before rolling back`);
    await q.changeColumn("work_plans", "status", { type: Sequelize.ENUM(...WP_BEFORE), allowNull: false, defaultValue: "Draft" });
    await q.sequelize.query(`DELETE FROM Notifications WHERE event IN ('workflow_task','workflow_returned','workflow_completed')`);
    await q.changeColumn("Notifications", "event", { type: Sequelize.ENUM(...EVENTS_BEFORE), allowNull: false });
    await q.sequelize.query("UPDATE users SET status = 'inactive', role = 'pcmed_approver' WHERE role = 'pcmed_director'");
    await q.sequelize.query(`ALTER TABLE users MODIFY role ENUM(${ROLES_BEFORE}) DEFAULT 'data_entry'`);
  },
};
