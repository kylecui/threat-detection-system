BEGIN;

ALTER TABLE public.device_status_history
    ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS raw_time VARCHAR(64),
    ADD COLUMN IF NOT EXISTS heartbeat_uid VARCHAR(64);

UPDATE public.device_status_history
SET received_at = COALESCE(created_at, report_time)
WHERE received_at IS NULL;

-- Preserve the matching text even if it contains an invalid calendar date.
WITH source AS MATERIALIZED (
    SELECT id, substring(raw_log FROM '(?:^|[,[:space:]])time[[:space:]]*=[[:space:]]*([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2})(?:[[:space:]]*(?:,|$))') AS raw
    FROM public.device_status_history
    WHERE raw_time IS NULL AND raw_log IS NOT NULL
)
UPDATE public.device_status_history AS history
SET raw_time = source.raw
FROM source
WHERE history.id = source.id AND source.raw IS NOT NULL;

CREATE OR REPLACE FUNCTION pg_temp.try_v1_heartbeat_time(value text)
RETURNS TIMESTAMPTZ
LANGUAGE plpgsql
STRICT
AS $$
DECLARE
    local_time TIMESTAMP;
BEGIN
    IF value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2}$' THEN
        RETURN NULL;
    END IF;
    local_time := CAST(value AS TIMESTAMP);
    IF to_char(local_time, 'YYYY-MM-DD HH24:MI:SS') <> value THEN
        RETURN NULL;
    END IF;
    RETURN local_time AT TIME ZONE 'Asia/Shanghai';
EXCEPTION
    WHEN invalid_datetime_format OR datetime_field_overflow THEN RETURN NULL;
END;
$$;

WITH parsed AS MATERIALIZED (
    SELECT id, pg_temp.try_v1_heartbeat_time(raw_time) AS sent
    FROM public.device_status_history
    WHERE sent_at IS NULL AND raw_time IS NOT NULL
)
UPDATE public.device_status_history AS history
SET sent_at = parsed.sent
FROM parsed
WHERE history.id = parsed.id AND parsed.sent IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_dsh_heartbeat_uid
    ON public.device_status_history (heartbeat_uid) WHERE heartbeat_uid IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_dsh_serial_received
    ON public.device_status_history (UPPER(dev_serial), received_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_dsh_customer_serial_received
    ON public.device_status_history (customer_id, UPPER(dev_serial), received_at DESC, id DESC);

-- Add the default after the backfill so old rows do not inherit the migration time.
ALTER TABLE public.topology_snapshots ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ;
UPDATE public.topology_snapshots SET received_at = snapshot_time WHERE received_at IS NULL;
ALTER TABLE public.topology_snapshots ALTER COLUMN received_at SET DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX IF NOT EXISTS idx_topology_snapshots_serial_received
    ON public.topology_snapshots (UPPER(device_id), received_at DESC, snapshot_id DESC);
CREATE INDEX IF NOT EXISTS idx_topology_snapshots_customer_serial_received
    ON public.topology_snapshots (customer_id, UPPER(device_id), received_at DESC, snapshot_id DESC);

INSERT INTO public.tds_schema_migrations (migration_name)
VALUES ('59-device-heartbeat-timestamps.sql')
ON CONFLICT (migration_name) DO NOTHING;

COMMIT;
