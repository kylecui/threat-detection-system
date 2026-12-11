-- Password authenticator for the optional hardened EMQX listeners.
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

CREATE TABLE IF NOT EXISTS public.mqtt_ingestion_credentials (
    username VARCHAR(50) PRIMARY KEY,
    customer_id VARCHAR(100) REFERENCES public.customers (customer_id) ON DELETE CASCADE,
    password_hash TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    CONSTRAINT mqtt_ingestion_credentials_username_check CHECK (
        username ~ '\A[A-Za-z0-9][A-Za-z0-9._-]{0,49}\Z'
        AND (
            (username = 'tds-ingestion' AND customer_id IS NULL)
            OR (LOWER(username) <> 'tds-ingestion' AND customer_id IS NOT NULL)
        )
    ),
    CONSTRAINT mqtt_ingestion_credentials_bcrypt_check CHECK (
        password_hash ~ '\A[$]2[aby][$](0[4-9]|[12][0-9]|3[01])[$][A-Za-z0-9./]{53}\Z'
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_mqtt_ingestion_username_ci
    ON public.mqtt_ingestion_credentials (UPPER(username));

DO $role$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'tds_emqx') THEN
        CREATE ROLE tds_emqx NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
END;
$role$;

CREATE OR REPLACE FUNCTION public.mqtt_ingestion_password(mqtt_username TEXT, mqtt_client_id TEXT)
RETURNS TABLE (password_hash TEXT)
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $lookup$
    SELECT credential.password_hash
    FROM public.mqtt_ingestion_credentials AS credential
    WHERE credential.username = mqtt_username
      AND credential.active
      AND (
          (
              credential.username = 'tds-ingestion'
              AND mqtt_client_id ~ '\Adata-ingestion-[A-Za-z0-9._-]{1,50}\Z'
          )
          OR (
              credential.customer_id IS NOT NULL
              AND credential.username = mqtt_client_id
              AND EXISTS (
                  SELECT 1
                  FROM public.device_customer_mapping AS mapping
                  JOIN public.customers AS customer ON customer.customer_id = mapping.customer_id
                  JOIN public.tenants AS tenant ON tenant.id = customer.tenant_id
                  WHERE UPPER(BTRIM(mapping.dev_serial)) = UPPER(credential.username)
                    AND mapping.customer_id = credential.customer_id
                    AND mapping.is_active IS TRUE
                    AND mapping.unbind_time IS NULL
                    AND customer.status = 'ACTIVE'
                    AND tenant.status = 'ACTIVE'
              )
          )
      );
$lookup$;

REVOKE ALL ON TABLE public.mqtt_ingestion_credentials FROM PUBLIC, tds_emqx;
REVOKE ALL ON FUNCTION public.mqtt_ingestion_password(TEXT, TEXT) FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO tds_emqx;
GRANT EXECUTE ON FUNCTION public.mqtt_ingestion_password(TEXT, TEXT) TO tds_emqx;

INSERT INTO tds_schema_migrations (migration_name)
VALUES ('50-emqx-device-authentication.sql')
ON CONFLICT (migration_name) DO NOTHING;

COMMIT;

