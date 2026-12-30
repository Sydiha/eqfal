-- Migration 150: EQFAL-SEC-002 - audit_log becomes append-only at the database level.
--
-- Until now "audit rows are never updated or deleted" (migration 006) was enforced only by application code. This adds the same
-- protection system_audit_log has had since migration 075: any UPDATE or DELETE of a row, and any TRUNCATE (including one reached through
-- TRUNCATE ... CASCADE from companies/users), is refused with SQLSTATE 23514.
--
-- Verified before writing this migration: no production code, migration, backup/restore tool or maintenance script updates, deletes or truncates audit_log;
-- no foreign key references audit_log; its own foreign keys (companies, users) are NO ACTION, so rows were never removed by a cascade.
-- INSERT is untouched. Existing rows are not read or changed. Backup restore (pg_restore into an empty database) only INSERTs and is unaffected.
--
-- Scope note: this stops the application role and any injected SQL. A PostgreSQL superuser can still bypass it deliberately
-- (SET session_replication_role = replica, or DROP TRIGGER); that is intentional so disposable test databases can be cleaned.

CREATE OR REPLACE FUNCTION forbid_audit_log_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = '23514';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS audit_log_append_only ON audit_log;
CREATE TRIGGER audit_log_append_only
  BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_audit_log_change();

DROP TRIGGER IF EXISTS audit_log_no_truncate ON audit_log;
CREATE TRIGGER audit_log_no_truncate
  BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_audit_log_change();
