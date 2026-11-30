"use strict";

// Cell-level review observations: the stable field an observation refers to (e.g. "unitCost" on a
// cost item) and the value submitted when it was raised. Additive only.

/** @type {import('sequelize-cli').Migration} */
export default {
  async up(queryInterface, Sequelize) {
    await queryInterface.addColumn("review_observations", "field_key", { type: Sequelize.STRING(60), allowNull: true });
    await queryInterface.addColumn("review_observations", "submitted_value", { type: Sequelize.TEXT, allowNull: true });
    await queryInterface.addIndex("review_observations", ["instance_id", "target_type", "target_id", "field_key"], { name: "ro_cell" });
  },
  async down(queryInterface) {
    await queryInterface.removeIndex("review_observations", "ro_cell");
    await queryInterface.removeColumn("review_observations", "submitted_value");
    await queryInterface.removeColumn("review_observations", "field_key");
  },
};
