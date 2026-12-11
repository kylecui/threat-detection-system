-- Receipt-ordered lookup for the latest ingest time and a small index for replayed or late events.
CREATE INDEX IF NOT EXISTS idx_attack_events_device_received
    ON attack_events (customer_id, UPPER(dev_serial), received_at DESC)
    WHERE received_at IS NOT NULL;

-- Keep the late-event count exact without scanning historical partitions for normal traffic.
CREATE INDEX IF NOT EXISTS idx_attack_events_device_late_received
    ON attack_events (customer_id, UPPER(dev_serial), received_at DESC)
    WHERE received_at - event_timestamp > INTERVAL '24 hours';

INSERT INTO tds_schema_migrations (migration_name)
VALUES ('57-device-telemetry-indexes.sql')
ON CONFLICT (migration_name) DO NOTHING;
