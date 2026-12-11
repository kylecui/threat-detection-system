BEGIN;
SET LOCAL lock_timeout = '10s';

CREATE TABLE IF NOT EXISTS sentinel_v2_events (
    event_id CHAR(64) PRIMARY KEY,
    customer_id VARCHAR(100) NOT NULL,
    dev_serial VARCHAR(64) NOT NULL,
    event_type VARCHAR(12) NOT NULL CHECK (event_type IN ('sniffer','threat','policy','bg','audit')),
    occurred_at TIMESTAMPTZ NOT NULL,
    actor_mac VARCHAR(17),
    actor_ip VARCHAR(45),
    target_ip VARCHAR(45),
    target_port INTEGER CHECK (target_port BETWEEN 0 AND 65535),
    vlan_id INTEGER CHECK (vlan_id BETWEEN 0 AND 4095),
    severity VARCHAR(8) NOT NULL CHECK (severity IN ('INFO','LOW','MEDIUM','HIGH','CRITICAL')),
    detail_json JSONB NOT NULL,
    ingested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sentinel_event_host_time
    ON sentinel_v2_events(customer_id, actor_mac, occurred_at DESC, event_id DESC)
    WHERE actor_mac IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sentinel_event_scope_time
    ON sentinel_v2_events(customer_id, occurred_at DESC, event_id DESC);
CREATE INDEX IF NOT EXISTS idx_sentinel_event_scope_ip_time
    ON sentinel_v2_events(customer_id, actor_ip, occurred_at DESC, event_id DESC)
    WHERE actor_mac IS NULL AND actor_ip IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sentinel_recent_sniffer
    ON sentinel_v2_events(customer_id, actor_mac, occurred_at DESC)
    WHERE event_type='sniffer';
CREATE INDEX IF NOT EXISTS idx_discovered_hosts_scope_mac_time
    ON discovered_hosts(customer_id, upper(mac_address), last_seen DESC);
CREATE INDEX IF NOT EXISTS idx_discovered_hosts_scope_ip_time
    ON discovered_hosts(customer_id, device_id, ip_address, last_seen DESC);

CREATE INDEX IF NOT EXISTS idx_attack_events_investigation_mac
    ON attack_events(customer_id, upper(attack_mac), event_timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_assessments_investigation_mac
    ON threat_assessments(customer_id, upper(attack_mac), assessment_time DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_apt_investigation_mac
    ON apt_temporal_accumulations(customer_id, upper(attack_mac), last_updated DESC);

CREATE TABLE IF NOT EXISTS sentinel_bg_daily_stats (
    customer_id VARCHAR(100) NOT NULL,
    dev_serial VARCHAR(64) NOT NULL,
    segment VARCHAR(96) NOT NULL,
    day_utc DATE NOT NULL,
    protocol VARCHAR(12) NOT NULL,
    samples BIGINT NOT NULL,
    packets BIGINT NOT NULL,
    captured_bytes BIGINT NOT NULL,
    duration_seconds BIGINT NOT NULL,
    PRIMARY KEY (customer_id, dev_serial, segment, day_utc, protocol)
);

CREATE TABLE IF NOT EXISTS host_inventory_notes (
    customer_id VARCHAR(100) NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    identity_kind VARCHAR(3) NOT NULL CHECK (identity_kind IN ('MAC','IP')),
    identity_value VARCHAR(45) NOT NULL,
    asset_name VARCHAR(120) NOT NULL,
    business_tag VARCHAR(80) NOT NULL DEFAULT '',
    owner_name VARCHAR(120) NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (customer_id, identity_kind, identity_value)
);

CREATE TABLE IF NOT EXISTS host_noise_rules (
    id BIGSERIAL PRIMARY KEY,
    customer_id VARCHAR(100) NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    actor_mac VARCHAR(17),
    actor_ip VARCHAR(45),
    target_port INTEGER CHECK (target_port BETWEEN 1 AND 65535),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by VARCHAR(100) NOT NULL,
    CHECK (actor_mac IS NOT NULL OR actor_ip IS NOT NULL OR target_port IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_host_noise_scope_expiry ON host_noise_rules(customer_id, expires_at);
CREATE OR REPLACE FUNCTION tds_host_noise_matches(scope_id text, mac text, ip text, port integer) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $function$
    SELECT EXISTS (SELECT 1 FROM host_noise_rules r
        WHERE r.customer_id=scope_id AND r.expires_at>now()
          AND (r.actor_mac IS NULL OR r.actor_mac=upper(mac))
          AND (r.actor_ip IS NULL OR r.actor_ip=ip)
          AND (r.target_port IS NULL OR r.target_port=port))
$function$;
CREATE OR REPLACE VIEW sentinel_bg_baselines AS
SELECT customer_id,dev_serial,segment,protocol,sum(samples) AS samples, sum(packets) AS packets,
       sum(captured_bytes) AS captured_bytes,
       sum(packets)::numeric / NULLIF(sum(duration_seconds),0) AS packets_per_second
FROM sentinel_bg_daily_stats
WHERE day_utc >= (now() AT TIME ZONE 'UTC')::date-6
GROUP BY customer_id,dev_serial,segment,protocol;

CREATE TABLE IF NOT EXISTS host_apt_transitions (
    id BIGSERIAL PRIMARY KEY,
    customer_id VARCHAR(100) NOT NULL,
    actor_mac VARCHAR(17) NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    prior_phase VARCHAR(30),
    new_phase VARCHAR(30) NOT NULL,
    detail_json JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_host_apt_transitions_time
    ON host_apt_transitions(customer_id, actor_mac, occurred_at DESC, id DESC);
CREATE OR REPLACE FUNCTION tds_record_apt_transition() RETURNS TRIGGER
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $function$
BEGIN
    IF NEW.inferred_attack_phase IS NOT NULL
       AND NEW.inferred_attack_phase IS DISTINCT FROM OLD.inferred_attack_phase THEN
        INSERT INTO host_apt_transitions(customer_id,actor_mac,occurred_at,prior_phase,new_phase,detail_json)
        VALUES (NEW.customer_id, upper(NEW.attack_mac), NEW.last_updated,
                OLD.inferred_attack_phase, NEW.inferred_attack_phase,
                jsonb_build_object('score',NEW.decay_accumulated_score,'confidence',NEW.phase_confidence,
                                   'window_start',NEW.window_start,'window_end',NEW.window_end));
    END IF;
    RETURN NULL;
END
$function$;
DROP TRIGGER IF EXISTS tds_host_apt_transition ON apt_temporal_accumulations;
CREATE TRIGGER tds_host_apt_transition AFTER UPDATE OF inferred_attack_phase ON apt_temporal_accumulations
    FOR EACH ROW EXECUTE FUNCTION tds_record_apt_transition();

CREATE OR REPLACE FUNCTION tds_event_bounded_int(raw TEXT, maximum INTEGER) RETURNS INTEGER
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $function$
    SELECT CASE WHEN raw ~ '^[0-9]{1,5}$' THEN
              CASE WHEN raw::integer <= maximum THEN raw::integer END END
$function$;

CREATE OR REPLACE VIEW sentinel_event_envelopes AS
SELECT 'attack:' || id AS event_id, customer_id, dev_serial::varchar(64), 'attack'::varchar(12) AS event_type,
       event_timestamp AS occurred_at, upper(attack_mac) AS actor_mac, attack_ip AS actor_ip,
       response_ip AS target_ip, response_port AS target_port,
       tds_event_bounded_int(COALESCE(raw_log_data#>>'{data,vlan_id}',raw_log_data->>'vlan_id',raw_log_data->>'vlan'),4095) AS vlan_id,
       CASE COALESCE(raw_log_data#>>'{data,threat_level}', raw_log_data->>'threat_level')
           WHEN '4' THEN 'CRITICAL' WHEN '3' THEN 'HIGH' WHEN '2' THEN 'MEDIUM' WHEN '1' THEN 'LOW' ELSE 'INFO'
       END AS severity,
       COALESCE(raw_log_data,'{}'::jsonb) AS detail_json
FROM attack_events
UNION ALL
SELECT 'heartbeat:' || id, customer_id, dev_serial, 'heartbeat', report_time,
       NULL, NULL, NULL, NULL, NULL, 'INFO',
       jsonb_build_object('sentry_count',sentry_count,'real_host_count',real_host_count,'raw_log',raw_log)
FROM device_status_history
UNION ALL
SELECT 'heartbeat-v2:' || snapshot_id, customer_id, device_id, 'heartbeat', snapshot_time,
       NULL, NULL, NULL, NULL, NULL, 'INFO', COALESCE(raw_topology,'{}'::jsonb)
FROM topology_snapshots
UNION ALL
SELECT 'observed:' || host_id, customer_id, device_id, 'heartbeat', last_seen,
       upper(mac_address), ip_address, NULL, NULL, vlan_id, 'INFO',
       jsonb_build_object('first_seen',first_seen,'last_seen',last_seen,'is_decoy',is_decoy)
FROM discovered_hosts
UNION ALL
SELECT trim(event_id), customer_id, dev_serial, event_type, occurred_at, actor_mac, actor_ip,
       target_ip, target_port, vlan_id, severity, detail_json
FROM sentinel_v2_events;

INSERT INTO tds_schema_migrations(migration_name) VALUES ('53-sentinel-host-investigation.sql')
ON CONFLICT (migration_name) DO NOTHING;
COMMIT;
