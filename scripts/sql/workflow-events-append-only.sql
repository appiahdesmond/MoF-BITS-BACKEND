-- Makes the workflow audit trail append-only at the database level (spec §40).
-- Run as a database administrator (needs TRIGGER, and SUPER or log_bin_trust_function_creators
-- when binary logging is enabled). Safe to re-run.
DROP TRIGGER IF EXISTS workflow_events_no_update;
DROP TRIGGER IF EXISTS workflow_events_no_delete;
CREATE TRIGGER workflow_events_no_update BEFORE UPDATE ON workflow_events FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'workflow_events is append-only';
CREATE TRIGGER workflow_events_no_delete BEFORE DELETE ON workflow_events FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'workflow_events is append-only';
