import { DataTypes } from "sequelize";
import sequelize from "../config/database.js";
import User from "./users.js";

/** One step in a record's approval workflow (audit trail). */
export const WorkflowEvent = sequelize.define(
  "WorkflowEvent",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    entity_type: { type: DataTypes.STRING(20), allowNull: false },
    entity_id: { type: DataTypes.INTEGER, allowNull: false },
    organization: { type: DataTypes.STRING, allowNull: true },
    action: { type: DataTypes.STRING(30), allowNull: false },
    from_status: { type: DataTypes.STRING(30), allowNull: true },
    to_status: { type: DataTypes.STRING(30), allowNull: true },
    comment: { type: DataTypes.TEXT, allowNull: true },
    actor_id: { type: DataTypes.INTEGER, allowNull: true },
    actor_name: { type: DataTypes.STRING, allowNull: true },
    actor_role: { type: DataTypes.STRING(20), allowNull: true },
    // Structured audit detail: version, affected records, original and amended values.
    details: { type: DataTypes.JSON, allowNull: true },
    // Central workflow engine context (null on events recorded before it).
    instance_id: DataTypes.INTEGER,
    definition_version_id: DataTypes.INTEGER,
    submission_version: DataTypes.INTEGER,
    stage_from: DataTypes.STRING(60),
    stage_to: DataTypes.STRING(60),
    responsible_before_id: DataTypes.INTEGER,
    responsible_after_id: DataTypes.INTEGER,
    request_key: DataTypes.STRING(100), // idempotency key of the request that recorded it
  },
  {
    tableName: "workflow_events",
    timestamps: true,
    underscored: true,
    // Append-only audit trail: no update or deletion through the application (database triggers,
    // where installed, enforce the same below it).
    hooks: {
      beforeUpdate: () => {
        throw new Error("The workflow audit trail is append-only");
      },
      beforeBulkUpdate: () => {
        throw new Error("The workflow audit trail is append-only");
      },
      beforeDestroy: () => {
        throw new Error("The workflow audit trail is append-only");
      },
      beforeBulkDestroy: () => {
        throw new Error("The workflow audit trail is append-only");
      },
    },
  },
);

/** DADs a user is assigned to (data scope "assigned"). */
export const UserDadAssignment = sequelize.define(
  "UserDadAssignment",
  {
    id: { type: DataTypes.INTEGER, autoIncrement: true, primaryKey: true },
    user_id: { type: DataTypes.INTEGER, allowNull: false },
    organization: { type: DataTypes.STRING, allowNull: false },
  },
  { tableName: "user_dad_assignments", timestamps: true, underscored: true },
);

User.hasMany(UserDadAssignment, { foreignKey: "user_id", as: "dadAssignments", onDelete: "CASCADE" });
UserDadAssignment.belongsTo(User, { foreignKey: "user_id" });
