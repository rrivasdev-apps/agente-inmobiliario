-- Reproduce lo mínimo de Supabase para probar la migración en Postgres puro.
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to authenticated, service_role;
-- Supabase Vault: vista de secretos descifrados.
create schema vault;
create table vault.decrypted_secrets (name text primary key, decrypted_secret text);
create view vault.secrets as select name from vault.decrypted_secrets;
create function vault.create_secret(p_secreto text, p_nombre text, p_descripcion text default null)
returns uuid language sql as $$
  insert into vault.decrypted_secrets (name, decrypted_secret) values (p_nombre, p_secreto);
  select gen_random_uuid();
$$;
-- Esquema extensions de Supabase (pgcrypto vive ahí).
create schema extensions;
create extension pgcrypto with schema extensions;
-- pg_net no existe en Postgres puro: test-db.sh omite su "create extension" y aquí se
-- simula net.http_post guardando cada llamada para poder revisarla en las pruebas.
create schema net;
create table net.llamadas (id bigint generated always as identity, url text, body jsonb, headers jsonb);
create function net.http_post(url text, body jsonb default '{}'::jsonb, params jsonb default '{}'::jsonb,
                              headers jsonb default '{}'::jsonb, timeout_milliseconds int default 5000)
returns bigint language sql as $$
  insert into net.llamadas (url, body, headers) values (url, body, headers) returning id;
$$;
grant usage on schema net to authenticated, service_role;
grant insert on net.llamadas to authenticated, service_role;
-- Como en Supabase, las funciones de extensions se ven sin prefijo (hmac, digest...).
alter database postgres set search_path = "$user", public, extensions;
