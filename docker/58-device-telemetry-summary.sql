BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(173815, 58);

CREATE TABLE IF NOT EXISTS public.device_telemetry_summary (
    customer_id VARCHAR(100) NOT NULL,
    dev_serial_upper TEXT NOT NULL,
    last_attack_at TIMESTAMPTZ,
    last_ingested_at TIMESTAMPTZ,
    last_threat_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (customer_id, dev_serial_upper)
);

-- Assessments are scoped by customer and attacker MAC, without a device ID.
-- Keeping the MAC's device set and assessment watermark on the same row lets
-- either arrival order (including concurrent transactions) propagate the result.
CREATE TABLE IF NOT EXISTS public.device_telemetry_mac (
    customer_id VARCHAR(100) NOT NULL,
    attack_mac VARCHAR(17) NOT NULL,
    dev_serials TEXT[] NOT NULL DEFAULT '{}',
    last_threat_at TIMESTAMPTZ,
    PRIMARY KEY (customer_id, attack_mac)
);

COMMENT ON TABLE public.device_telemetry_summary IS
    'Last-observed telemetry watermarks. Raw event deletion or partition expiry does not rewind them.';

CREATE OR REPLACE FUNCTION public.tds_record_device_attacks() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        -- Include historical ownership backfills, but skip unrelated column edits.
        IF NOT EXISTS (
            SELECT FROM telemetry_batch n LEFT JOIN telemetry_before o USING (id)
            WHERE (n.customer_id, UPPER(n.dev_serial), n.attack_mac, n.event_timestamp, n.received_at)
                IS DISTINCT FROM
                  (o.customer_id, UPPER(o.dev_serial), o.attack_mac, o.event_timestamp, o.received_at)
        ) THEN RETURN NULL;
        END IF;
    END IF;

    WITH batch AS MATERIALIZED (
        SELECT customer_id, UPPER(dev_serial) AS serial, attack_mac,
               MAX(event_timestamp) AS attack_at, MAX(received_at) AS ingested_at
        FROM telemetry_batch
        GROUP BY customer_id, UPPER(dev_serial), attack_mac
    ), macs AS (
        SELECT customer_id, attack_mac, array_agg(serial ORDER BY serial) AS serials
        FROM batch GROUP BY customer_id, attack_mac
    ), new_links AS (
        INSERT INTO public.device_telemetry_mac AS dst (customer_id, attack_mac, dev_serials)
        SELECT m.customer_id, m.attack_mac, m.serials
        FROM macs m LEFT JOIN public.device_telemetry_mac prior USING (customer_id, attack_mac)
        WHERE prior.customer_id IS NULL OR NOT (prior.dev_serials @> m.serials)
        ORDER BY m.customer_id, m.attack_mac
        ON CONFLICT (customer_id, attack_mac) DO UPDATE SET dev_serials = ARRAY(
            SELECT DISTINCT d.serial FROM unnest(dst.dev_serials || EXCLUDED.dev_serials) AS d(serial)
            ORDER BY d.serial
        )
        WHERE NOT (dst.dev_serials @> EXCLUDED.dev_serials)
        RETURNING dst.customer_id, dst.attack_mac, dst.last_threat_at
    ), devices AS (
        SELECT b.customer_id, b.serial, MAX(b.attack_at) AS attack_at,
               MAX(b.ingested_at) AS ingested_at, MAX(l.last_threat_at) AS threat_at
        FROM batch b LEFT JOIN new_links l USING (customer_id, attack_mac)
        GROUP BY b.customer_id, b.serial
    )
    INSERT INTO public.device_telemetry_summary AS dst
        (customer_id, dev_serial_upper, last_attack_at, last_ingested_at, last_threat_at)
    SELECT d.customer_id, d.serial, d.attack_at, d.ingested_at, d.threat_at
    FROM devices d LEFT JOIN public.device_telemetry_summary prior
      ON prior.customer_id = d.customer_id AND prior.dev_serial_upper = d.serial
    WHERE (prior.last_attack_at, prior.last_ingested_at, prior.last_threat_at) IS DISTINCT FROM
          (GREATEST(prior.last_attack_at, d.attack_at),
           GREATEST(prior.last_ingested_at, d.ingested_at),
           GREATEST(prior.last_threat_at, d.threat_at))
    ORDER BY d.customer_id, d.serial
    ON CONFLICT (customer_id, dev_serial_upper) DO UPDATE SET
        last_attack_at = GREATEST(dst.last_attack_at, EXCLUDED.last_attack_at),
        last_ingested_at = GREATEST(dst.last_ingested_at, EXCLUDED.last_ingested_at),
        last_threat_at = GREATEST(dst.last_threat_at, EXCLUDED.last_threat_at),
        updated_at = clock_timestamp()
    WHERE (dst.last_attack_at, dst.last_ingested_at, dst.last_threat_at) IS DISTINCT FROM
          (GREATEST(dst.last_attack_at, EXCLUDED.last_attack_at),
           GREATEST(dst.last_ingested_at, EXCLUDED.last_ingested_at),
           GREATEST(dst.last_threat_at, EXCLUDED.last_threat_at));
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tds_record_device_assessments() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NOT EXISTS (
            SELECT FROM telemetry_batch n LEFT JOIN telemetry_before o USING (id)
            WHERE (n.customer_id, n.attack_mac, n.assessment_time) IS DISTINCT FROM
                  (o.customer_id, o.attack_mac, o.assessment_time)
        ) THEN RETURN NULL;
        END IF;
    END IF;

    WITH batch AS (
        SELECT customer_id, attack_mac, MAX(assessment_time) AS threat_at
        FROM telemetry_batch GROUP BY customer_id, attack_mac
    ), advanced AS (
        INSERT INTO public.device_telemetry_mac AS dst (customer_id, attack_mac, last_threat_at)
        SELECT b.customer_id, b.attack_mac, b.threat_at
        FROM batch b LEFT JOIN public.device_telemetry_mac prior USING (customer_id, attack_mac)
        WHERE prior.last_threat_at IS NULL OR prior.last_threat_at < b.threat_at
        ORDER BY b.customer_id, b.attack_mac
        ON CONFLICT (customer_id, attack_mac) DO UPDATE SET
            last_threat_at = GREATEST(dst.last_threat_at, EXCLUDED.last_threat_at)
        WHERE dst.last_threat_at IS NULL OR dst.last_threat_at < EXCLUDED.last_threat_at
        RETURNING dst.customer_id, dst.dev_serials, dst.last_threat_at
    ), devices AS (
        SELECT a.customer_id, d.serial, MAX(a.last_threat_at) AS threat_at
        FROM advanced a CROSS JOIN LATERAL unnest(a.dev_serials) AS d(serial)
        GROUP BY a.customer_id, d.serial
    )
    INSERT INTO public.device_telemetry_summary AS dst (customer_id, dev_serial_upper, last_threat_at)
    SELECT d.customer_id, d.serial, d.threat_at
    FROM devices d LEFT JOIN public.device_telemetry_summary prior
      ON prior.customer_id = d.customer_id AND prior.dev_serial_upper = d.serial
    WHERE prior.last_threat_at IS NULL OR prior.last_threat_at < d.threat_at
    ORDER BY d.customer_id, d.serial
    ON CONFLICT (customer_id, dev_serial_upper) DO UPDATE SET
        last_threat_at = GREATEST(dst.last_threat_at, EXCLUDED.last_threat_at),
        updated_at = clock_timestamp()
    WHERE dst.last_threat_at IS NULL OR dst.last_threat_at < EXCLUDED.last_threat_at;
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION public.tds_forget_customer_device_telemetry() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
    DELETE FROM public.device_telemetry_mac WHERE customer_id = OLD.customer_id;
    DELETE FROM public.device_telemetry_summary WHERE customer_id = OLD.customer_id;
    RETURN NULL;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.tds_record_device_attacks(),
    public.tds_record_device_assessments(), public.tds_forget_customer_device_telemetry() FROM PUBLIC;

DO $migration$
BEGIN
    IF EXISTS (SELECT FROM public.tds_schema_migrations WHERE migration_name = '58-device-telemetry-summary.sql') THEN
        RETURN;
    END IF;

    -- Serialize the one-time backfill with writers and partition maintenance.
    -- The installer has already stopped the application writers.
    LOCK TABLE public.attack_events, public.threat_assessments IN SHARE ROW EXCLUSIVE MODE;
    CREATE TEMP TABLE initial_device_attackers ON COMMIT DROP AS
    SELECT customer_id, UPPER(dev_serial) AS serial, attack_mac,
           MAX(event_timestamp) AS attack_at, MAX(received_at) AS ingested_at
    FROM public.attack_events GROUP BY customer_id, UPPER(dev_serial), attack_mac;

    INSERT INTO public.device_telemetry_mac (customer_id, attack_mac, dev_serials, last_threat_at)
    SELECT customer_id, attack_mac, COALESCE(a.serials, '{}'), t.threat_at
    FROM (
        SELECT customer_id, attack_mac, array_agg(serial ORDER BY serial) AS serials
        FROM initial_device_attackers GROUP BY customer_id, attack_mac
    ) a FULL JOIN (
        SELECT customer_id, attack_mac, MAX(assessment_time) AS threat_at
        FROM public.threat_assessments GROUP BY customer_id, attack_mac
    ) t USING (customer_id, attack_mac);

    INSERT INTO public.device_telemetry_summary
        (customer_id, dev_serial_upper, last_attack_at, last_ingested_at, last_threat_at)
    SELECT a.customer_id, a.serial, MAX(a.attack_at), MAX(a.ingested_at), MAX(m.last_threat_at)
    FROM initial_device_attackers a
    JOIN public.device_telemetry_mac m USING (customer_id, attack_mac)
    GROUP BY a.customer_id, a.serial;

    CREATE TRIGGER tds_device_attacks_insert AFTER INSERT ON public.attack_events
        REFERENCING NEW TABLE AS telemetry_batch FOR EACH STATEMENT
        EXECUTE FUNCTION public.tds_record_device_attacks();
    CREATE TRIGGER tds_device_attacks_update AFTER UPDATE ON public.attack_events
        REFERENCING OLD TABLE AS telemetry_before NEW TABLE AS telemetry_batch FOR EACH STATEMENT
        EXECUTE FUNCTION public.tds_record_device_attacks();
    CREATE TRIGGER tds_device_assessments_insert AFTER INSERT ON public.threat_assessments
        REFERENCING NEW TABLE AS telemetry_batch FOR EACH STATEMENT
        EXECUTE FUNCTION public.tds_record_device_assessments();
    CREATE TRIGGER tds_device_assessments_update AFTER UPDATE ON public.threat_assessments
        REFERENCING OLD TABLE AS telemetry_before NEW TABLE AS telemetry_batch FOR EACH STATEMENT
        EXECUTE FUNCTION public.tds_record_device_assessments();
    CREATE TRIGGER tds_device_forget_deleted_customer AFTER DELETE ON public.customers
        FOR EACH ROW EXECUTE FUNCTION public.tds_forget_customer_device_telemetry();

    ANALYZE public.device_telemetry_mac;
    ANALYZE public.device_telemetry_summary;
END;
$migration$;

INSERT INTO public.tds_schema_migrations (migration_name)
VALUES ('58-device-telemetry-summary.sql')
ON CONFLICT (migration_name) DO NOTHING;
COMMIT;
