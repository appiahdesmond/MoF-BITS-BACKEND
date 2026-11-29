"use strict";

// Structured PCMED review observations (spec §27–30), for lifecycles on the revised route.
//   review_observations          the observation and its current state
//   review_observation_history   every earlier wording, response and assessment (never overwritten)
// Additive only. DAD-internal and legacy-route observations stay in work_plan_observations.

const STATUSES = ["Draft", "PendingAuthorisation", "Authorised", "Communicated", "Responded", "UnderAssessment", "Resolved", "Reopened", "Withdrawn", "Rejected"];

/** @type {import('sequelize-cli').Migration} */
export default {
  async up(queryInterface, S) {
    const q = queryInterface;
    const stamps = {
      created_at: { type: S.DATE, allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP") },
      updated_at: { type: S.DATE, allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP") },
    };
    await q.createTable("review_observations", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      reference: { type: S.STRING(40), allowNull: false, unique: true },
      instance_id: { type: S.INTEGER, allowNull: false, references: { model: "workflow_instances", key: "id" }, onDelete: "RESTRICT" },
      module: { type: S.STRING(40), allowNull: false },
      record_id: { type: S.INTEGER, allowNull: false },
      submission_version: { type: S.INTEGER, allowNull: false },
      target_type: { type: S.ENUM("plan", "output", "activity", "quarter", "item"), allowNull: false, defaultValue: "plan" },
      target_id: { type: S.INTEGER, allowNull: true },
      target_label: { type: S.STRING(300), allowNull: true },
      field: { type: S.STRING(100), allowNull: true },
      category: { type: S.ENUM("CorrectionRequired", "Advisory"), allowNull: false },
      finding: { type: S.TEXT, allowNull: false },
      corrective_action: { type: S.TEXT, allowNull: true },
      evidence_reference: { type: S.STRING(300), allowNull: true },
      status: { type: S.ENUM(...STATUSES), allowNull: false, defaultValue: "Draft" },
      text_version: { type: S.INTEGER, allowNull: false, defaultValue: 1 },
      raised_by: { type: S.STRING, allowNull: false },
      raised_by_id: { type: S.INTEGER, allowNull: false },
      raised_by_role: { type: S.STRING(40), allowNull: true },
      authorised_by: { type: S.STRING, allowNull: true },
      authorised_by_id: { type: S.INTEGER, allowNull: true },
      authorised_at: { type: S.DATE, allowNull: true },
      communicated_at: { type: S.DATE, allowNull: true },
      communicated_by: { type: S.STRING, allowNull: true },
      communicated_version: { type: S.INTEGER, allowNull: true },
      response_type: { type: S.ENUM("Amended", "Justified"), allowNull: true },
      response: { type: S.TEXT, allowNull: true },
      response_evidence: { type: S.STRING(300), allowNull: true },
      responded_by: { type: S.STRING, allowNull: true },
      responded_by_id: { type: S.INTEGER, allowNull: true },
      responded_at: { type: S.DATE, allowNull: true },
      assessment: { type: S.TEXT, allowNull: true },
      assessed_by: { type: S.STRING, allowNull: true },
      assessed_by_id: { type: S.INTEGER, allowNull: true },
      assessed_at: { type: S.DATE, allowNull: true },
      closed_reason: { type: S.TEXT, allowNull: true }, // withdrawal or rejection justification
      closed_by: { type: S.STRING, allowNull: true },
      closed_at: { type: S.DATE, allowNull: true },
      ...stamps,
    });
    await q.addIndex("review_observations", ["instance_id", "status"], { name: "ro_instance_status" });
    await q.createTable("review_observation_history", {
      id: { type: S.INTEGER, autoIncrement: true, primaryKey: true },
      observation_id: { type: S.INTEGER, allowNull: false, references: { model: "review_observations", key: "id" }, onDelete: "RESTRICT" },
      kind: { type: S.ENUM("text", "response", "assessment", "status"), allowNull: false },
      payload: { type: S.JSON, allowNull: false },
      reason: { type: S.TEXT, allowNull: true },
      by: { type: S.STRING, allowNull: true },
      by_id: { type: S.INTEGER, allowNull: true },
      submission_version: { type: S.INTEGER, allowNull: true },
      created_at: { type: S.DATE, allowNull: false, defaultValue: S.literal("CURRENT_TIMESTAMP") },
    });
  },

  async down(queryInterface) {
    await queryInterface.dropTable("review_observation_history");
    await queryInterface.dropTable("review_observations");
  },
};
