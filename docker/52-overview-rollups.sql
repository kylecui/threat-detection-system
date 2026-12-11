BEGIN;
SET LOCAL lock_timeout = '10s';
SET LOCAL TIME ZONE 'UTC';

CREATE TABLE IF NOT EXISTS threat_hourly_stats (
    customer_id VARCHAR(100) NOT NULL,
    bucket TIMESTAMPTZ NOT NULL,
    total BIGINT NOT NULL,
    critical BIGINT NOT NULL,
    high BIGINT NOT NULL,
    medium BIGINT NOT NULL,
    low BIGINT NOT NULL,
    info BIGINT NOT NULL,
    score_sum NUMERIC NOT NULL,
    score_max NUMERIC NOT NULL,
    score_min NUMERIC NOT NULL,
    PRIMARY KEY (customer_id, bucket)
);
CREATE TABLE IF NOT EXISTS threat_daily_stats (LIKE threat_hourly_stats INCLUDING ALL);
CREATE TABLE IF NOT EXISTS port_daily_stats (
    customer_id VARCHAR(100) NOT NULL,
    bucket TIMESTAMPTZ NOT NULL,
    metric TEXT NOT NULL,
    total BIGINT NOT NULL,
    PRIMARY KEY (customer_id, bucket, metric)
);
CREATE TABLE IF NOT EXISTS tds_overview_dirty_days (
    kind TEXT NOT NULL CHECK (kind IN ('threat', 'port')),
    customer_id VARCHAR(100) NOT NULL,
    bucket TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (kind, customer_id, bucket)
);

-- Use the legacy protocol labels and precedence. Compare normalized strings
-- so historic JSON with oversized integer fields cannot abort a refresh.
CREATE OR REPLACE FUNCTION tds_port_metric(response_port INTEGER, payload JSONB) RETURNS TEXT
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $metric$
    SELECT CASE
        WHEN response_port BETWEEN 1 AND 65535 THEN 'p:' || response_port
        WHEN ltrim(COALESCE(payload->>'eth_type', payload->>'ethType', ''), '0') = '2054' THEN 'n:ARP'
        ELSE CASE ltrim(COALESCE(payload->>'ip_type', payload->>'ipType', ''), '0')
            WHEN '1' THEN 'n:ICMP' WHEN '58' THEN 'n:ICMPv6'
            WHEN '47' THEN 'n:GRE' WHEN '50' THEN 'n:ESP' WHEN '51' THEN 'n:AH'
            WHEN '6' THEN 'n:PORT_ANOMALY' WHEN '17' THEN 'n:PORT_ANOMALY'
            ELSE 'n:OTHER' END
        END
$metric$;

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
        IF kind_name = 'port' THEN
            old_day := date_trunc('day', OLD.event_timestamp, 'UTC');
        ELSE
            old_day := date_trunc('day', OLD.assessment_time, 'UTC');
        END IF;
        INSERT INTO tds_overview_dirty_days VALUES (kind_name, OLD.customer_id, old_day)
            ON CONFLICT (kind, customer_id, bucket) DO UPDATE SET bucket = EXCLUDED.bucket;
    END IF;
    IF TG_OP <> 'DELETE' THEN
        IF kind_name = 'port' THEN
            new_day := date_trunc('day', NEW.event_timestamp, 'UTC');
        ELSE
            new_day := date_trunc('day', NEW.assessment_time, 'UTC');
        END IF;
        IF TG_OP = 'INSERT' OR (OLD.customer_id, old_day) IS DISTINCT FROM (NEW.customer_id, new_day) THEN
            INSERT INTO tds_overview_dirty_days VALUES (kind_name, NEW.customer_id, new_day)
                ON CONFLICT (kind, customer_id, bucket) DO UPDATE SET bucket = EXCLUDED.bucket;
        END IF;
    END IF;
    RETURN NULL;
END;
$function$;

CREATE OR REPLACE VIEW tds_overview_dirty_threat_hours AS
SELECT a.customer_id, date_trunc('hour', a.assessment_time, 'UTC') AS bucket, count(*) AS total,
    count(*) FILTER (WHERE a.threat_level='CRITICAL') AS critical,
    count(*) FILTER (WHERE a.threat_level='HIGH') AS high,
    count(*) FILTER (WHERE a.threat_level='MEDIUM') AS medium,
    count(*) FILTER (WHERE a.threat_level='LOW') AS low,
    count(*) FILTER (WHERE a.threat_level='INFO') AS info,
    sum(a.threat_score) AS score_sum, max(a.threat_score) AS score_max, min(a.threat_score) AS score_min
FROM tds_overview_dirty_days d JOIN threat_assessments a ON a.customer_id=d.customer_id
    AND a.assessment_time >= d.bucket AND a.assessment_time < d.bucket + INTERVAL '24 hours'
WHERE d.kind='threat'
GROUP BY a.customer_id, 2;

CREATE OR REPLACE VIEW tds_overview_dirty_port_days AS
SELECT a.customer_id, d.bucket, tds_port_metric(a.response_port,a.raw_log_data) AS metric, count(*) AS total
FROM tds_overview_dirty_days d JOIN attack_events a ON a.customer_id=d.customer_id
    AND a.event_timestamp >= d.bucket AND a.event_timestamp < d.bucket + INTERVAL '24 hours'
WHERE d.kind='port'
GROUP BY a.customer_id, d.bucket, 3;

CREATE OR REPLACE VIEW tds_overview_threat_days AS
SELECT r.* FROM threat_daily_stats r
WHERE NOT EXISTS (SELECT FROM tds_overview_dirty_days d
    WHERE d.kind='threat' AND d.customer_id=r.customer_id AND d.bucket=r.bucket)
UNION ALL
SELECT customer_id, date_trunc('day',bucket,'UTC'), sum(total)::bigint,
    sum(critical)::bigint, sum(high)::bigint, sum(medium)::bigint, sum(low)::bigint, sum(info)::bigint,
    sum(score_sum), max(score_max), min(score_min)
FROM tds_overview_dirty_threat_hours GROUP BY customer_id, 2;

CREATE OR REPLACE VIEW tds_overview_port_days AS
SELECT r.* FROM port_daily_stats r
WHERE NOT EXISTS (SELECT FROM tds_overview_dirty_days d
    WHERE d.kind='port' AND d.customer_id=r.customer_id AND d.bucket=r.bucket)
UNION ALL SELECT * FROM tds_overview_dirty_port_days;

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
    FOR item IN SELECT * FROM tds_overview_dirty_days
        ORDER BY bucket,kind,customer_id LIMIT LEAST(200,GREATEST(1,batch_size)) FOR UPDATE SKIP LOCKED
    LOOP
        IF item.kind='threat' THEN
            DELETE FROM threat_hourly_stats r WHERE r.customer_id=item.customer_id AND r.bucket >= item.bucket
                AND r.bucket < item.bucket + INTERVAL '24 hours';
            INSERT INTO threat_hourly_stats
                SELECT * FROM tds_overview_dirty_threat_hours r WHERE r.customer_id=item.customer_id
                    AND r.bucket >= item.bucket AND r.bucket < item.bucket + INTERVAL '24 hours';
            DELETE FROM threat_daily_stats r WHERE r.customer_id=item.customer_id AND r.bucket=item.bucket;
            INSERT INTO threat_daily_stats
                SELECT item.customer_id,item.bucket,sum(total),sum(critical),sum(high),sum(medium),sum(low),sum(info),
                    sum(score_sum),max(score_max),min(score_min)
                FROM threat_hourly_stats r WHERE r.customer_id=item.customer_id
                    AND r.bucket >= item.bucket AND r.bucket < item.bucket + INTERVAL '24 hours'
                HAVING count(*) > 0;
        ELSE
            DELETE FROM port_daily_stats r WHERE r.customer_id=item.customer_id AND r.bucket=item.bucket;
            INSERT INTO port_daily_stats SELECT * FROM tds_overview_dirty_port_days r
                WHERE r.customer_id=item.customer_id AND r.bucket=item.bucket;
        END IF;
        DELETE FROM tds_overview_dirty_days
            WHERE kind=item.kind AND customer_id=item.customer_id AND bucket=item.bucket;
        refreshed := refreshed + 1;
    END LOOP;
    RETURN refreshed;
END;
$function$;

DO $backfill$
BEGIN
    IF EXISTS (SELECT FROM tds_schema_migrations WHERE migration_name='52-overview-rollups.sql') THEN
        RETURN;
    END IF;
    LOCK TABLE attack_events, threat_assessments IN SHARE ROW EXCLUSIVE MODE;
    INSERT INTO threat_hourly_stats
        SELECT customer_id,date_trunc('hour',assessment_time,'UTC'),count(*),
          count(*) FILTER (WHERE threat_level='CRITICAL'),count(*) FILTER (WHERE threat_level='HIGH'),
          count(*) FILTER (WHERE threat_level='MEDIUM'),count(*) FILTER (WHERE threat_level='LOW'),
          count(*) FILTER (WHERE threat_level='INFO'),sum(threat_score),max(threat_score),min(threat_score)
        FROM threat_assessments GROUP BY 1,2;
    INSERT INTO threat_daily_stats
        SELECT customer_id,date_trunc('day',bucket,'UTC'),sum(total),sum(critical),sum(high),sum(medium),sum(low),
            sum(info),sum(score_sum),max(score_max),min(score_min)
        FROM threat_hourly_stats GROUP BY 1,2;
    INSERT INTO port_daily_stats
        SELECT customer_id,date_trunc('day',event_timestamp,'UTC'),tds_port_metric(response_port,raw_log_data),count(*)
        FROM attack_events GROUP BY 1,2,3;
    CREATE TRIGGER tds_overview_dirty AFTER INSERT OR DELETE OR UPDATE OF customer_id, event_timestamp, response_port, raw_log_data
        ON attack_events FOR EACH ROW EXECUTE FUNCTION tds_mark_overview_day('port');
    CREATE TRIGGER tds_overview_dirty AFTER INSERT OR DELETE OR UPDATE OF customer_id, assessment_time, threat_level, threat_score
        ON threat_assessments FOR EACH ROW EXECUTE FUNCTION tds_mark_overview_day('threat');
END;
$backfill$;

CREATE INDEX IF NOT EXISTS idx_attack_events_scope_device_time
    ON attack_events(customer_id, UPPER(dev_serial), event_timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_threat_assessments_scope_time_id
    ON threat_assessments(customer_id, assessment_time DESC, id DESC);
INSERT INTO tds_schema_migrations(migration_name) VALUES ('52-overview-rollups.sql')
ON CONFLICT (migration_name) DO NOTHING;
COMMIT;

