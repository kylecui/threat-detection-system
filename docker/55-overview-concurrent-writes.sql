BEGIN;
SET LOCAL lock_timeout = '10s';
SELECT pg_advisory_xact_lock(173815, 52);
LOCK TABLE attack_events, threat_assessments IN SHARE ROW EXCLUSIVE MODE;

-- One dirty mark per scope and writer transaction. Different batches no longer
-- lock the same customer/day row while inserting or deleting source events.
DO $migration$
BEGIN
    IF NOT EXISTS (SELECT FROM tds_schema_migrations WHERE migration_name='55-overview-concurrent-writes.sql') THEN
        ALTER TABLE tds_overview_dirty_days ADD COLUMN mutation xid8 NOT NULL DEFAULT pg_current_xact_id();
        ALTER TABLE tds_overview_dirty_days DROP CONSTRAINT tds_overview_dirty_days_pkey;
        ALTER TABLE tds_overview_dirty_days ADD PRIMARY KEY (kind,customer_id,bucket,mutation);
    END IF;
END;
$migration$;

CREATE OR REPLACE FUNCTION tds_mark_overview_day() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
    kind_name TEXT := TG_ARGV[0];
    old_day TIMESTAMPTZ;
    new_day TIMESTAMPTZ;
BEGIN
    IF TG_OP <> 'INSERT' THEN
        IF kind_name='port' THEN
            old_day := date_trunc('day', OLD.event_timestamp, 'UTC');
        ELSE
            old_day := date_trunc('day', OLD.assessment_time, 'UTC');
        END IF;
        INSERT INTO tds_overview_dirty_days(kind,customer_id,bucket)
            VALUES (kind_name, OLD.customer_id, old_day) ON CONFLICT DO NOTHING;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        IF kind_name='port' THEN
            new_day := date_trunc('day', NEW.event_timestamp, 'UTC');
        ELSE
            new_day := date_trunc('day', NEW.assessment_time, 'UTC');
        END IF;
        IF TG_OP = 'INSERT' OR (OLD.customer_id, old_day) IS DISTINCT FROM (NEW.customer_id, new_day) THEN
            INSERT INTO tds_overview_dirty_days(kind,customer_id,bucket)
                VALUES (kind_name, NEW.customer_id, new_day) ON CONFLICT DO NOTHING;
        END IF;
    END IF;
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE VIEW tds_overview_dirty_threat_hours AS
SELECT a.customer_id, date_trunc('hour',a.assessment_time,'UTC') AS bucket, count(*) AS total,
    count(*) FILTER (WHERE a.threat_level='CRITICAL') AS critical,
    count(*) FILTER (WHERE a.threat_level='HIGH') AS high,
    count(*) FILTER (WHERE a.threat_level='MEDIUM') AS medium,
    count(*) FILTER (WHERE a.threat_level='LOW') AS low,
    count(*) FILTER (WHERE a.threat_level='INFO') AS info,
    sum(a.threat_score) AS score_sum, max(a.threat_score) AS score_max, min(a.threat_score) AS score_min
FROM (SELECT DISTINCT customer_id,bucket FROM tds_overview_dirty_days WHERE kind='threat') d
JOIN threat_assessments a ON a.customer_id=d.customer_id
    AND a.assessment_time >= d.bucket AND a.assessment_time < d.bucket + INTERVAL '24 hours'
GROUP BY a.customer_id, 2;

CREATE OR REPLACE VIEW tds_overview_dirty_port_days AS
SELECT a.customer_id,d.bucket,tds_port_metric(a.response_port,a.raw_log_data) AS metric,count(*) AS total
FROM (SELECT DISTINCT customer_id,bucket FROM tds_overview_dirty_days WHERE kind='port') d
JOIN attack_events a ON a.customer_id=d.customer_id
    AND a.event_timestamp >= d.bucket AND a.event_timestamp < d.bucket + INTERVAL '24 hours'
GROUP BY a.customer_id,d.bucket,3;

CREATE OR REPLACE FUNCTION tds_refresh_overview_rollups(batch_size INTEGER) RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
    item RECORD;
    refreshed INTEGER := 0;
BEGIN
    IF NOT pg_try_advisory_xact_lock(173815, 52) THEN
        RETURN 0;
    END IF;
    FOR item IN SELECT DISTINCT kind,customer_id,bucket FROM tds_overview_dirty_days
        ORDER BY bucket,kind,customer_id LIMIT LEAST(200,GREATEST(1,batch_size))
    LOOP
        -- A concurrent write that commits after this delete keeps its mark.
        -- The delete and the replacement aggregate become visible together.
        DELETE FROM tds_overview_dirty_days
            WHERE kind=item.kind AND customer_id=item.customer_id AND bucket=item.bucket;
        IF item.kind='threat' THEN
            DELETE FROM threat_hourly_stats r WHERE r.customer_id=item.customer_id AND r.bucket >= item.bucket
                AND r.bucket < item.bucket + INTERVAL '24 hours';
            INSERT INTO threat_hourly_stats
                SELECT a.customer_id,date_trunc('hour',a.assessment_time,'UTC'),count(*),
                    count(*) FILTER (WHERE a.threat_level='CRITICAL'),count(*) FILTER (WHERE a.threat_level='HIGH'),
                    count(*) FILTER (WHERE a.threat_level='MEDIUM'),count(*) FILTER (WHERE a.threat_level='LOW'),
                    count(*) FILTER (WHERE a.threat_level='INFO'),sum(a.threat_score),max(a.threat_score),min(a.threat_score)
                FROM threat_assessments a WHERE a.customer_id=item.customer_id AND a.assessment_time >= item.bucket
                    AND a.assessment_time < item.bucket + INTERVAL '24 hours' GROUP BY 1,2;
            DELETE FROM threat_daily_stats r WHERE r.customer_id=item.customer_id AND r.bucket=item.bucket;
            INSERT INTO threat_daily_stats
                SELECT item.customer_id,item.bucket,sum(total),sum(critical),sum(high),sum(medium),sum(low),sum(info),
                    sum(score_sum),max(score_max),min(score_min)
                FROM threat_hourly_stats r WHERE r.customer_id=item.customer_id AND r.bucket >= item.bucket
                    AND r.bucket < item.bucket + INTERVAL '24 hours' HAVING count(*) > 0;
        ELSE
            DELETE FROM port_daily_stats r WHERE r.customer_id=item.customer_id AND r.bucket=item.bucket;
            INSERT INTO port_daily_stats
                SELECT a.customer_id,item.bucket,tds_port_metric(a.response_port,a.raw_log_data),count(*)
                FROM attack_events a WHERE a.customer_id=item.customer_id AND a.event_timestamp >= item.bucket
                    AND a.event_timestamp < item.bucket + INTERVAL '24 hours' GROUP BY 1,3;
        END IF;
        refreshed := refreshed + 1;
    END LOOP;
    RETURN refreshed;
END;
$function$;

INSERT INTO tds_schema_migrations(migration_name) VALUES ('55-overview-concurrent-writes.sql')
ON CONFLICT (migration_name) DO NOTHING;
COMMIT;
