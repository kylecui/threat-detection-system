-- Runtime credentials come only from the Postgres container environment.
-- Run through psql after the migration ledger succeeds and before starting EMQX.
\getenv emqx_db_password EMQX_POSTGRES_PASSWORD
\getenv ingestion_password MQTT_INGESTION_PASSWORD

BEGIN;

SELECT :'emqx_db_password' ~ '\A[0-9a-fA-F]{32,64}\Z'
   AND :'ingestion_password' ~ '\A[0-9a-fA-F]{32,64}\Z'
   AND :'emqx_db_password' <> :'ingestion_password' AS tds_emqx_passwords_valid
\gset
\if :tds_emqx_passwords_valid

-- Guard against silently using a conflicting, privileged role with this reserved name.
DO $role$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM pg_catalog.pg_auth_members
        WHERE member = 'tds_emqx'::regrole
    ) THEN
        RAISE EXCEPTION 'The reserved EMQX role must have no role memberships';
    END IF;
END;
$role$;

SELECT format(
    'ALTER ROLE tds_emqx LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L',
    :'emqx_db_password'
)
\gexec

INSERT INTO public.mqtt_ingestion_credentials AS credential (username, password_hash)
VALUES ('tds-ingestion', public.crypt(:'ingestion_password', public.gen_salt('bf', 12)))
ON CONFLICT (username) DO UPDATE
SET password_hash = EXCLUDED.password_hash, active = TRUE
WHERE NOT credential.active
   OR credential.password_hash <> public.crypt(:'ingestion_password', credential.password_hash);

\else
DO $configuration$
BEGIN
    RAISE EXCEPTION 'EMQX service passwords must be distinct and contain 32–64 hexadecimal characters';
END;
$configuration$;
\endif

COMMIT;

