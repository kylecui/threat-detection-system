BEGIN;

-- The exception handler for legacy malformed metadata starts a subtransaction.
-- PostgreSQL cannot execute it in a parallel query.
ALTER FUNCTION public.tds_report_alert_customer(TEXT) PARALLEL UNSAFE;

INSERT INTO tds_schema_migrations(migration_name) VALUES ('56-report-alert-json-parallel-safety.sql')
ON CONFLICT (migration_name) DO NOTHING;
COMMIT;
