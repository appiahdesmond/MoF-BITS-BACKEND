// Central Workflow Engine tables (migration 20261130120000-workflow-engine.js).
import { DataTypes } from "sequelize";
import sequelize from "../config/database.js";

const stamps = { timestamps: true, underscored: true, createdAt: "created_at", updatedAt: "updated_at" };

export const DEFINITION_STATUSES = ["Draft", "PendingAuthorisation", "Authorised", "Scheduled", "Active", "Superseded", "Rejected"];

/** A workflow (e.g. WF-WP-INITIAL) in the Workflow Definition Repository. */
export const WorkflowDefinition = sequelize.define(
  "WorkflowDefinition",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    reference: { type: DataTypes.STRING(40), allowNull: false, unique: true },
    module: { type: DataTypes.STRING(40), allowNull: false },
    name: { type: DataTypes.STRING(200), allowNull: false },
    description: DataTypes.TEXT,
    process_owner: DataTypes.STRING(200),
    final_authority: DataTypes.STRING(200),
    created_by: DataTypes.STRING,
  },
  { tableName: "workflow_definitions", ...stamps },
);

/** One version of a workflow's executable configuration. Immutable once submitted for authorisation. */
export const WorkflowDefinitionVersion = sequelize.define(
  "WorkflowDefinitionVersion",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    definition_id: { type: DataTypes.INTEGER, allowNull: false },
    version: { type: DataTypes.INTEGER, allowNull: false },
    status: { type: DataTypes.ENUM(...DEFINITION_STATUSES), allowNull: false, defaultValue: "Draft" },
    config: { type: DataTypes.JSON, allowNull: false },
    config_hash: { type: DataTypes.CHAR(64), allowNull: false },
    change_description: DataTypes.TEXT,
    change_justification: DataTypes.TEXT,
    based_on_version_id: DataTypes.INTEGER,
    created_by: DataTypes.STRING,
    created_by_id: DataTypes.INTEGER,
    submitted_by: DataTypes.STRING,
    submitted_by_id: DataTypes.INTEGER,
    submitted_at: DataTypes.DATE,
    validation: DataTypes.JSON,
    authorised_by: DataTypes.STRING,
    authorised_by_id: DataTypes.INTEGER,
    authorised_at: DataTypes.DATE,
    authorisation_reference: DataTypes.STRING(100),
    rejected_by: DataTypes.STRING,
    rejected_at: DataTypes.DATE,
    rejection_reason: DataTypes.TEXT,
    effective_from: DataTypes.DATE,
    published_by: DataTypes.STRING,
    published_by_id: DataTypes.INTEGER,
    published_at: DataTypes.DATE,
    superseded_at: DataTypes.DATE,
  },
  { tableName: "workflow_definition_versions", ...stamps },
);

/** Simulation results, bound to the exact configuration (hash) they were run on. */
export const WorkflowTestRun = sequelize.define(
  "WorkflowTestRun",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    version_id: { type: DataTypes.INTEGER, allowNull: false },
    config_hash: { type: DataTypes.CHAR(64), allowNull: false },
    passed: { type: DataTypes.BOOLEAN, allowNull: false },
    results: { type: DataTypes.JSON, allowNull: false },
    run_by: DataTypes.STRING,
    run_by_id: DataTypes.INTEGER,
  },
  { tableName: "workflow_test_runs", ...stamps },
);

/** A record's workflow lifecycle, pinned to the definition version it started under. */
export const WorkflowInstance = sequelize.define(
  "WorkflowInstance",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    definition_version_id: { type: DataTypes.INTEGER, allowNull: false },
    module: { type: DataTypes.STRING(40), allowNull: false },
    record_id: { type: DataTypes.INTEGER, allowNull: false },
    reference: { type: DataTypes.STRING(40), allowNull: false },
    organization: DataTypes.STRING,
    stage: { type: DataTypes.STRING(60), allowNull: false },
    stage_entered_at: { type: DataTypes.DATE, allowNull: false },
    submission_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    review_mode: DataTypes.STRING(20),
    actors: DataTypes.JSON,
    completed_at: DataTypes.DATE,
    legacy: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
  },
  { tableName: "workflow_instances", ...stamps },
);

/** Work waiting on (or done by) an officer at one stage. One open task per instance. */
export const WorkflowTask = sequelize.define(
  "WorkflowTask",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    instance_id: { type: DataTypes.INTEGER, allowNull: false },
    open_instance_id: { type: DataTypes.INTEGER, unique: true },
    stage: { type: DataTypes.STRING(60), allowNull: false },
    role: DataTypes.STRING(40),
    permission: DataTypes.STRING(60),
    assignee_id: DataTypes.INTEGER,
    assignee_name: DataTypes.STRING,
    assigned_by_id: DataTypes.INTEGER,
    assigned_by: DataTypes.STRING,
    assigned_at: DataTypes.DATE,
    instructions: DataTypes.TEXT,
    due_at: DataTypes.DATE,
    started_at: DataTypes.DATE,
    completed_at: DataTypes.DATE,
    completed_by_id: DataTypes.INTEGER,
    completed_by: DataTypes.STRING,
    outcome: DataTypes.STRING(60),
    submission_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
  },
  { tableName: "workflow_tasks", ...stamps },
);

/** A Review Officer's technical findings and the Unit Head's decision on them. */
export const ReviewFinding = sequelize.define(
  "ReviewFinding",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    instance_id: { type: DataTypes.INTEGER, allowNull: false },
    task_id: { type: DataTypes.INTEGER, allowNull: false },
    submission_version: { type: DataTypes.INTEGER, allowNull: false },
    officer_id: { type: DataTypes.INTEGER, allowNull: false },
    officer: { type: DataTypes.STRING, allowNull: false },
    recommendation: { type: DataTypes.ENUM("ReturnForCorrection", "RecommendApproval"), allowNull: false },
    summary: { type: DataTypes.TEXT, allowNull: false },
    checklist: DataTypes.JSON,
    remarks: DataTypes.TEXT,
    decision: DataTypes.STRING(30),
    decided_by_id: DataTypes.INTEGER,
    decided_by: DataTypes.STRING,
    decided_at: DataTypes.DATE,
    override_reason: DataTypes.TEXT,
  },
  { tableName: "review_findings", ...stamps },
);

WorkflowDefinition.hasMany(WorkflowDefinitionVersion, { foreignKey: "definition_id", as: "versions" });
WorkflowDefinitionVersion.belongsTo(WorkflowDefinition, { foreignKey: "definition_id", as: "definition" });
WorkflowInstance.belongsTo(WorkflowDefinitionVersion, { foreignKey: "definition_version_id", as: "definitionVersion" });
WorkflowInstance.hasMany(WorkflowTask, { foreignKey: "instance_id", as: "tasks" });
WorkflowTask.belongsTo(WorkflowInstance, { foreignKey: "instance_id", as: "instance" });
ReviewFinding.belongsTo(WorkflowInstance, { foreignKey: "instance_id", as: "instance" });

export const OBSERVATION_STATUSES = ["Draft", "PendingAuthorisation", "Authorised", "Communicated", "Responded", "UnderAssessment", "Resolved", "Reopened", "Withdrawn", "Rejected"];

/** A structured PCMED review observation (migration 20261201120000-review-observations.js). */
export const ReviewObservation = sequelize.define(
  "ReviewObservation",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    reference: { type: DataTypes.STRING(40), allowNull: false, unique: true },
    instance_id: { type: DataTypes.INTEGER, allowNull: false },
    module: { type: DataTypes.STRING(40), allowNull: false },
    record_id: { type: DataTypes.INTEGER, allowNull: false },
    submission_version: { type: DataTypes.INTEGER, allowNull: false },
    target_type: { type: DataTypes.ENUM("plan", "output", "activity", "quarter", "item"), allowNull: false, defaultValue: "plan" },
    target_id: DataTypes.INTEGER,
    target_label: DataTypes.STRING(300),
    field: DataTypes.STRING(100),
    field_key: DataTypes.STRING(60), // stable field identifier (cell-level observations)
    submitted_value: DataTypes.TEXT, // the value submitted when the observation was raised
    category: { type: DataTypes.ENUM("CorrectionRequired", "Advisory"), allowNull: false },
    finding: { type: DataTypes.TEXT, allowNull: false },
    corrective_action: DataTypes.TEXT,
    evidence_reference: DataTypes.STRING(300),
    status: { type: DataTypes.ENUM(...OBSERVATION_STATUSES), allowNull: false, defaultValue: "Draft" },
    text_version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 1 },
    raised_by: { type: DataTypes.STRING, allowNull: false },
    raised_by_id: { type: DataTypes.INTEGER, allowNull: false },
    raised_by_role: DataTypes.STRING(40),
    authorised_by: DataTypes.STRING,
    authorised_by_id: DataTypes.INTEGER,
    authorised_at: DataTypes.DATE,
    communicated_at: DataTypes.DATE,
    communicated_by: DataTypes.STRING,
    communicated_version: DataTypes.INTEGER,
    response_type: DataTypes.ENUM("Amended", "Justified"),
    response: DataTypes.TEXT,
    response_evidence: DataTypes.STRING(300),
    responded_by: DataTypes.STRING,
    responded_by_id: DataTypes.INTEGER,
    responded_at: DataTypes.DATE,
    assessment: DataTypes.TEXT,
    assessed_by: DataTypes.STRING,
    assessed_by_id: DataTypes.INTEGER,
    assessed_at: DataTypes.DATE,
    closed_reason: DataTypes.TEXT,
    closed_by: DataTypes.STRING,
    closed_at: DataTypes.DATE,
  },
  { tableName: "review_observations", ...stamps },
);

/** Earlier wordings, responses, assessments and status changes of an observation (append-only). */
export const ReviewObservationHistory = sequelize.define(
  "ReviewObservationHistory",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    observation_id: { type: DataTypes.INTEGER, allowNull: false },
    kind: { type: DataTypes.ENUM("text", "response", "assessment", "status"), allowNull: false },
    payload: { type: DataTypes.JSON, allowNull: false },
    reason: DataTypes.TEXT,
    by: DataTypes.STRING,
    by_id: DataTypes.INTEGER,
    submission_version: DataTypes.INTEGER,
  },
  { tableName: "review_observation_history", timestamps: true, underscored: true, createdAt: "created_at", updatedAt: false },
);
ReviewObservation.hasMany(ReviewObservationHistory, { foreignKey: "observation_id", as: "history" });
