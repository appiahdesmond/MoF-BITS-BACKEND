"use strict";

// Deferred locking of Work Plan submissions: a submitted plan stays editable (Pending Review)
// until the DAD Reviewer opens it; that moment (Under Review) locks it and is recorded.
// The audit trail gains a structured details field (versions, original and amended values).

const BEFORE = ["Draft", "PendingReview", "PendingApproval", "SubmittedToPCMED", "UnderVerification", "Returned", "Verified"];
const AFTER = ["Draft", "PendingReview", "UnderReview", "PendingApproval", "SubmittedToPCMED", "UnderVerification", "Returned", "Verified"];

/** @type {import('sequelize-cli').Migration} */
export default {
  async up(queryInterface, Sequelize) {
    const t = await queryInterface.sequelize.transaction();
    try {
      await queryInterface.changeColumn("work_plans", "status", { type: Sequelize.ENUM(...AFTER), allowNull: false, defaultValue: "Draft" }, { transaction: t });
      await queryInterface.addColumn("work_plans", "dad_review_started_at", { type: Sequelize.DATE, allowNull: true }, { transaction: t });
      await queryInterface.addColumn("work_plans", "dad_review_started_by", { type: Sequelize.STRING, allowNull: true }, { transaction: t });
      await queryInterface.addColumn("work_plans", "dad_review_started_by_id", { type: Sequelize.INTEGER, allowNull: true }, { transaction: t });
      await queryInterface.addColumn("workflow_events", "details", { type: Sequelize.JSON, allowNull: true }, { transaction: t });
      await t.commit();
    } catch (error) {
      await t.rollback();
      throw error;
    }
  },

  async down(queryInterface, Sequelize) {
    await queryInterface.removeColumn("workflow_events", "details");
    for (const c of ["dad_review_started_at", "dad_review_started_by", "dad_review_started_by_id"]) await queryInterface.removeColumn("work_plans", c);
    await queryInterface.sequelize.query("UPDATE work_plans SET status = 'PendingReview' WHERE status = 'UnderReview'");
    await queryInterface.changeColumn("work_plans", "status", { type: Sequelize.ENUM(...BEFORE), allowNull: false, defaultValue: "Draft" });
  },
};
