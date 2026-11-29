import { DataTypes } from "sequelize";
import sequelize from "../config/database.js";

const Notification = sequelize.define(
  "Notification",
  {
    id: {
      type: DataTypes.INTEGER,
      autoIncrement: true,
      primaryKey: true,
    },

    organization: {
      type: DataTypes.STRING,
      allowNull: false,
    },

    userId: {
      type: DataTypes.INTEGER,
      allowNull: false,
      references: {
        model: "users",
        key: "id",
      },
    },

    actorId: {
      type: DataTypes.INTEGER,
      allowNull: true,
      references: {
        model: "users",
        key: "id",
      },
    },

    entityType: {
      type: DataTypes.ENUM("revenue", "cash", "expenditure", "reallocation", "cashPlan", "workPlan"),
      allowNull: false,
    },

    entityId: {
      type: DataTypes.INTEGER,
      allowNull: false,
    },

    event: {
      type: DataTypes.ENUM(
        "created",
        "reviewed",
        "approved",
        "viewed",
        "returned",
        "resubmitted",
        "sent_to_pcmed",
        "pcmed_reviewed",
        "pcmed_approved",
        "pcmed_returned",
        "workflow_task",
        "workflow_returned",
        "workflow_completed",
      ),
      allowNull: false,
    },

    message: {
      type: DataTypes.STRING,
      allowNull: false,
    },

    // Idempotency: the same workflow event never notifies the same officer twice.
    dedupe_key: {
      type: DataTypes.STRING(191),
      allowNull: true,
      unique: true,
    },

    isRead: {
      type: DataTypes.BOOLEAN,
      defaultValue: false,
    },
  },
  {
    timestamps: true,
  },
);

export default Notification;
