BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS security_report_schedules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id VARCHAR(100) NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    cadence TEXT NOT NULL CHECK (cadence IN ('WEEKLY','MONTHLY')),
    enabled BOOLEAN NOT NULL,
    notify BOOLEAN NOT NULL,
    actor_id BIGINT NOT NULL,
    locale TEXT NOT NULL CHECK (locale IN ('zh-CN','en-US')),
    next_run_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (customer_id, cadence)
);
CREATE INDEX IF NOT EXISTS idx_security_report_schedule_due
    ON security_report_schedules(next_run_at) WHERE enabled;

CREATE TABLE IF NOT EXISTS security_reports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    schedule_id UUID REFERENCES security_report_schedules(id) ON DELETE SET NULL,
    customer_id VARCHAR(100) NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    tenant_id BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id BIGINT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('WEEKLY','MONTHLY','CUSTOM','HOST')),
    locale TEXT NOT NULL CHECK (locale IN ('zh-CN','en-US')),
    host_mac VARCHAR(17),
    range_start TIMESTAMPTZ NOT NULL,
    range_end TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    facts JSONB NOT NULL,
    narrative TEXT,
    delivery_state TEXT NOT NULL DEFAULT 'NOT_REQUESTED' CHECK (
        delivery_state IN ('NOT_REQUESTED','PENDING','SENDING','SENT','FAILED','UNCONFIGURED')),
    delivery_attempts INTEGER NOT NULL DEFAULT 0,
    delivery_due_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (range_start < range_end),
    CHECK ((kind = 'HOST') = (host_mac IS NOT NULL)),
    UNIQUE (schedule_id, range_end)
);
CREATE INDEX IF NOT EXISTS idx_security_report_history
    ON security_reports(tenant_id,customer_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS idx_security_report_delivery_due
    ON security_reports(delivery_due_at) WHERE delivery_state IN ('PENDING','SENDING');

-- Cover report and triage alert aggregation without rewriting existing alerts.
CREATE OR REPLACE FUNCTION tds_report_alert_customer(metadata TEXT) RETURNS TEXT
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE SET search_path = pg_catalog, pg_temp AS $function$
BEGIN
    RETURN COALESCE(metadata::jsonb->>'customerId', metadata::jsonb->>'customer_id');
EXCEPTION WHEN invalid_text_representation THEN
    RETURN NULL;
END
$function$;
CREATE INDEX IF NOT EXISTS idx_alerts_customer_created
    ON alerts (tds_report_alert_customer(metadata), created_at DESC);

INSERT INTO tds_schema_migrations(migration_name) VALUES ('54-security-reports.sql')
ON CONFLICT (migration_name) DO NOTHING;
COMMIT;
