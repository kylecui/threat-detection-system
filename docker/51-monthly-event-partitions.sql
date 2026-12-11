BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL TIME ZONE 'UTC';

CREATE TABLE IF NOT EXISTS tds_event_months (
    parent_name TEXT NOT NULL,
    month_start DATE NOT NULL,
    partition_name TEXT NOT NULL UNIQUE,
    PRIMARY KEY (parent_name, month_start)
);

-- The monthly partition key cannot be left out of a native unique index.
-- Keep global ID and replay-window uniqueness in small non-partitioned relations.
CREATE TABLE IF NOT EXISTS tds_attack_event_keys (
    id BIGINT PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS tds_threat_assessment_keys (
    id BIGINT PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL,
    customer_id VARCHAR(100) NOT NULL,
    attack_mac VARCHAR(17) NOT NULL,
    detection_tier INTEGER,
    window_start TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tds_attack_keys_time ON tds_attack_event_keys(occurred_at);
CREATE INDEX IF NOT EXISTS tds_assessment_keys_time ON tds_threat_assessment_keys(occurred_at);
CREATE UNIQUE INDEX IF NOT EXISTS tds_assessment_window_key
    ON tds_threat_assessment_keys(customer_id, UPPER(attack_mac), detection_tier, window_start)
    WHERE window_start IS NOT NULL;

CREATE OR REPLACE FUNCTION tds_sync_attack_event_key() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
    IF TG_OP = 'UPDATE' AND (OLD.id, OLD.event_timestamp)
        IS NOT DISTINCT FROM (NEW.id, NEW.event_timestamp) THEN
        RETURN NULL;
    END IF;
    IF TG_OP <> 'INSERT' THEN
        DELETE FROM tds_attack_event_keys WHERE id = OLD.id;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        INSERT INTO tds_attack_event_keys VALUES (NEW.id, NEW.event_timestamp);
    END IF;
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION tds_sync_threat_assessment_key() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
    IF TG_OP = 'UPDATE'
        AND (OLD.id, OLD.assessment_time, OLD.customer_id, OLD.attack_mac, OLD.detection_tier, OLD.window_start)
            IS NOT DISTINCT FROM
            (NEW.id, NEW.assessment_time, NEW.customer_id, NEW.attack_mac, NEW.detection_tier, NEW.window_start)
    THEN
        RETURN NULL;
    END IF;
    IF TG_OP <> 'INSERT' THEN
        DELETE FROM tds_threat_assessment_keys WHERE id = OLD.id;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        INSERT INTO tds_threat_assessment_keys VALUES
            (NEW.id, NEW.assessment_time, NEW.customer_id, NEW.attack_mac, NEW.detection_tier, NEW.window_start);
    END IF;
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE FUNCTION tds_add_event_month(parent_table TEXT, start_month DATE) RETURNS VOID
LANGUAGE plpgsql
SET search_path = public, pg_temp
SET TimeZone = 'UTC'
AS $function$
DECLARE
    partition_table TEXT := parent_table || '_p' || to_char(start_month, 'YYYYMM');
    next_month DATE := (start_month + INTERVAL '1 month')::DATE;
BEGIN
    IF parent_table NOT IN ('attack_events','threat_assessments')
        OR EXTRACT(DAY FROM start_month) <> 1 THEN
        RAISE EXCEPTION 'Unrecognized event partition request';
    END IF;
    IF EXISTS (SELECT FROM tds_event_months WHERE parent_name = parent_table AND month_start = start_month)
    THEN
        RETURN;
    END IF;
    EXECUTE format('CREATE TABLE public.%I PARTITION OF public.%I FOR VALUES FROM (%L) TO (%L)',
        partition_table, parent_table, start_month::TIMESTAMPTZ, next_month::TIMESTAMPTZ);
    INSERT INTO tds_event_months VALUES (parent_table, start_month, partition_table);
END;
$function$;

-- Run with writers stopped by the installer. DDL, copy, integrity checks and
-- ledger recording share a transaction. A failed check leaves the heap intact.
DO $migration$
DECLARE
    parent_table TEXT;
    old_table TEXT;
    stamp_column TEXT;
    old_oid OID;
    old_sequence TEXT;
    new_sequence TEXT;
    seq_value BIGINT;
    seq_used BOOLEAN;
    last_id BIGINT;
    first_date DATE;
    last_date DATE;
    month_date DATE;
    item RECORD;
    old_count BIGINT;
    new_count BIGINT;
    old_id_sum NUMERIC;
    new_id_sum NUMERIC;
    old_owners TEXT;
    dependent_views JSONB;
BEGIN
    FOREACH parent_table IN ARRAY ARRAY['attack_events','threat_assessments'] LOOP
        old_oid := to_regclass('public.' || parent_table);
        IF EXISTS (SELECT FROM pg_partitioned_table WHERE partrelid = old_oid) THEN
            CONTINUE;
        END IF;
        EXECUTE format('LOCK TABLE public.%I IN ACCESS EXCLUSIVE MODE', parent_table);

        IF EXISTS (SELECT FROM pg_constraint WHERE contype = 'f' AND (conrelid = old_oid OR confrelid = old_oid))
           OR EXISTS (SELECT FROM pg_trigger WHERE tgrelid = old_oid AND NOT tgisinternal)
           OR EXISTS (
                SELECT FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid
                JOIN pg_class v ON v.oid = r.ev_class
                WHERE d.refobjid = old_oid AND d.classid = 'pg_rewrite'::regclass
                  AND (v.relkind <> 'v' OR r.rulename <> '_RETURN')
           )
           OR EXISTS (
                SELECT FROM pg_index ix JOIN pg_class idx ON idx.oid = ix.indexrelid
                WHERE ix.indrelid = old_oid AND ix.indisunique AND NOT ix.indisprimary
                  AND idx.relname <> 'uq_threat_assessment_window'
           )
           OR EXISTS (SELECT FROM pg_class WHERE oid = old_oid AND (relrowsecurity OR relforcerowsecurity))
        THEN
            RAISE EXCEPTION 'Review external constraints, triggers, views, or row policies on % before migrating', parent_table;
        END IF;

        -- CREATE OR REPLACE preserves each ordinary view's identity,
        -- grants, and dependents while rebinding its relation reference.
        SELECT jsonb_agg(jsonb_build_object('schema_name', namespace_name, 'view_name', view_name,
                   'definition', pg_get_viewdef(view_oid, false)))
        INTO dependent_views
        FROM (
            SELECT DISTINCT n.nspname AS namespace_name, v.relname AS view_name, v.oid AS view_oid
            FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid
            JOIN pg_class v ON v.oid = r.ev_class
            JOIN pg_namespace n ON n.oid = v.relnamespace
            WHERE d.refobjid = old_oid AND d.classid = 'pg_rewrite'::regclass
        ) existing_views;

        stamp_column := CASE parent_table WHEN 'attack_events' THEN 'event_timestamp' ELSE 'assessment_time' END;
        old_table := parent_table || '_migration_51';
        old_sequence := pg_get_serial_sequence('public.' || parent_table, 'id');
        SELECT pg_get_userbyid(relowner) INTO old_owners FROM pg_class WHERE oid = old_oid;
        IF old_sequence IS NULL OR old_owners <> current_user THEN
            RAISE EXCEPTION 'Migration requires the current owner and original ID sequence for %', parent_table;
        END IF;
        EXECUTE format('SELECT last_value, is_called FROM %s', old_sequence::regclass) INTO seq_value, seq_used;
        EXECUTE format(
            'SELECT count(*), sum(id), max(id), date_trunc(''month'', min(%1$I))::date, date_trunc(''month'', max(%1$I))::date FROM public.%2$I',
            stamp_column, parent_table)
        INTO old_count, old_id_sum, last_id, first_date, last_date;
        IF first_date IS NOT NULL AND (NOT isfinite(first_date) OR NOT isfinite(last_date)
            OR last_date - first_date > 36525) THEN
            RAISE EXCEPTION 'Event timestamp range for % requires manual review', parent_table;
        END IF;

        EXECUTE format('ALTER TABLE public.%I RENAME TO %I', parent_table, old_table);
        EXECUTE format(
            'CREATE TABLE public.%I (LIKE public.%I INCLUDING ALL EXCLUDING INDEXES, PRIMARY KEY (id, %I)) PARTITION BY RANGE (%I)',
            parent_table, old_table, stamp_column, stamp_column
        );
        -- Copy grant options as well as privileges before removing the old relation.
        FOR item IN
            SELECT e.privilege_type, e.is_grantable,
                CASE WHEN e.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(e.grantee)) END AS grantee
            FROM pg_class c, LATERAL aclexplode(c.relacl) e
            WHERE c.oid = old_oid AND e.grantee <> c.relowner
        LOOP
            EXECUTE format('GRANT %s ON TABLE public.%I TO %s%s', item.privilege_type,
                parent_table, item.grantee, CASE WHEN item.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END);
        END LOOP;

        first_date := LEAST(COALESCE(first_date, CURRENT_DATE), date_trunc('month', CURRENT_DATE)::DATE);
        last_date := GREATEST(COALESCE(last_date, CURRENT_DATE),
            (date_trunc('month', CURRENT_DATE) + INTERVAL '2 months')::DATE);
        FOR month_date IN SELECT generate_series(first_date, last_date, '1 month'::INTERVAL)::DATE LOOP
            PERFORM tds_add_event_month(parent_table, month_date);
        END LOOP;
        EXECUTE format('CREATE TABLE public.%I PARTITION OF public.%I DEFAULT', parent_table || '_overflow', parent_table);
        EXECUTE format('INSERT INTO public.%I OVERRIDING SYSTEM VALUE SELECT * FROM public.%I', parent_table, old_table);
        EXECUTE format('SELECT count(*), sum(id) FROM public.%I', parent_table) INTO new_count, new_id_sum;
        IF old_count <> new_count OR old_id_sum IS DISTINCT FROM new_id_sum THEN
            RAISE EXCEPTION 'Data copy verification failed for %', parent_table;
        END IF;

        -- Keep the exact original non-unique index definitions, but place
        -- their structures on the partitioned parent instead of the heap.
        FOR item IN
            SELECT idx.relname AS index_name,
                substring(pg_get_indexdef(idx.oid) FROM position(' USING ' IN pg_get_indexdef(idx.oid))) AS specification
            FROM pg_index ix JOIN pg_class idx ON idx.oid = ix.indexrelid
            WHERE ix.indrelid = old_oid AND NOT ix.indisunique AND ix.indisvalid
        LOOP
            EXECUTE format('ALTER INDEX public.%I RENAME TO %I', item.index_name, 'old51_' || item.index_name);
            EXECUTE format('CREATE INDEX %I ON public.%I %s', item.index_name, parent_table, item.specification);
        END LOOP;
        IF parent_table = 'attack_events' THEN
            EXECUTE 'INSERT INTO tds_attack_event_keys SELECT id, event_timestamp FROM public.attack_events';
            EXECUTE 'CREATE TRIGGER tds_sync_key AFTER INSERT OR UPDATE OR DELETE ON public.attack_events
                FOR EACH ROW EXECUTE FUNCTION tds_sync_attack_event_key()';
        ELSE
            EXECUTE 'INSERT INTO tds_threat_assessment_keys
                SELECT id, assessment_time, customer_id, attack_mac, detection_tier, window_start FROM public.threat_assessments';
            EXECUTE 'CREATE TRIGGER tds_sync_key AFTER INSERT OR UPDATE OR DELETE ON public.threat_assessments
                FOR EACH ROW EXECUTE FUNCTION tds_sync_threat_assessment_key()';
            -- LIKE copies the SERIAL default expression. Transfer ownership
            -- to preserve its identity and avoid dropping it with the old heap.
            EXECUTE format('ALTER SEQUENCE %s OWNED BY public.%I.id', old_sequence::regclass, parent_table);
        END IF;
        new_sequence := pg_get_serial_sequence('public.' || parent_table, 'id');
        PERFORM setval(new_sequence::regclass, GREATEST(seq_value, COALESCE(last_id, seq_value)), seq_used OR old_count > 0);
        FOR item IN SELECT * FROM jsonb_to_recordset(dependent_views)
            AS defs(schema_name TEXT, view_name TEXT, definition TEXT)
        LOOP
            EXECUTE format('CREATE OR REPLACE VIEW %I.%I AS %s', item.schema_name, item.view_name, item.definition);
        END LOOP;
        EXECUTE format('DROP TABLE public.%I', old_table);
        EXECUTE format('ANALYZE public.%I', parent_table);
        RAISE NOTICE 'Verified monthly copy of %: % rows', parent_table, new_count;
    END LOOP;
END;
$migration$;

CREATE OR REPLACE FUNCTION tds_maintain_event_months(retention_days INTEGER, drop_expired BOOLEAN) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
SET TimeZone = 'UTC'
AS $function$
DECLARE
    parent_table TEXT;
    month_date DATE;
    item RECORD;
    count_removed INTEGER := 0;
    boundary TIMESTAMPTZ := clock_timestamp() - make_interval(days => retention_days);
BEGIN
    IF retention_days NOT BETWEEN 30 AND 3650 THEN
        RAISE EXCEPTION 'DATA_RETENTION_DAYS must be between 30 and 3650';
    END IF;
    IF NOT pg_try_advisory_xact_lock(173815, 51) OR NOT pg_try_advisory_xact_lock(173815, 52) THEN
        RETURN 0;
    END IF;
    FOREACH parent_table IN ARRAY ARRAY['attack_events','threat_assessments'] LOOP
        FOR month_date IN SELECT generate_series(date_trunc('month', CURRENT_DATE),
            date_trunc('month', CURRENT_DATE) + INTERVAL '2 months', '1 month')::DATE LOOP
            PERFORM tds_add_event_month(parent_table, month_date);
        END LOOP;
    END LOOP;
    IF drop_expired AND EXISTS (SELECT FROM tds_schema_migrations WHERE migration_name = '51-monthly-event-partitions.sql'
        AND applied_at < clock_timestamp() - INTERVAL '24 hours')
    THEN
        FOR item IN SELECT * FROM tds_event_months
            WHERE (month_start + INTERVAL '1 month')::TIMESTAMPTZ <= boundary
            ORDER BY month_start, parent_name
        LOOP
            EXECUTE format('DROP TABLE public.%I', item.partition_name);
            IF item.parent_name = 'attack_events' THEN
                DELETE FROM tds_attack_event_keys WHERE occurred_at >= item.month_start
                    AND occurred_at < item.month_start + INTERVAL '1 month';
                IF to_regclass('public.port_daily_stats') IS NOT NULL THEN
                    DELETE FROM port_daily_stats WHERE bucket >= item.month_start
                        AND bucket < item.month_start + INTERVAL '1 month';
                    DELETE FROM tds_overview_dirty_days WHERE kind = 'port' AND bucket >= item.month_start
                        AND bucket < item.month_start + INTERVAL '1 month';
                END IF;
            ELSE
                DELETE FROM tds_threat_assessment_keys WHERE occurred_at >= item.month_start
                    AND occurred_at < item.month_start + INTERVAL '1 month';
                IF to_regclass('public.threat_daily_stats') IS NOT NULL THEN
                    DELETE FROM threat_daily_stats WHERE bucket >= item.month_start
                        AND bucket < item.month_start + INTERVAL '1 month';
                    DELETE FROM threat_hourly_stats WHERE bucket >= item.month_start
                        AND bucket < item.month_start + INTERVAL '1 month';
                    DELETE FROM tds_overview_dirty_days WHERE kind = 'threat' AND bucket >= item.month_start
                        AND bucket < item.month_start + INTERVAL '1 month';
                END IF;
            END IF;
            DELETE FROM tds_event_months WHERE partition_name = item.partition_name;
            count_removed := count_removed + 1;
        END LOOP;
    END IF;
    RETURN count_removed;
END;
$function$;

INSERT INTO tds_schema_migrations(migration_name)
VALUES ('51-monthly-event-partitions.sql')
ON CONFLICT (migration_name) DO NOTHING;
COMMIT;

