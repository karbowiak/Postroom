-- Operator bootstrap, executed with an administrative connection before app startup.
-- The search role cannot log in and has no access to mail bodies or credentials.
DO $roles$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='postroom_app') THEN
  EXECUTE format('CREATE ROLE postroom_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD %L',current_setting('postroom.application_password'));
 ELSE
  EXECUTE format('ALTER ROLE postroom_app LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD %L',current_setting('postroom.application_password'));
 END IF;
 IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='postroom_search') THEN
  CREATE ROLE postroom_search NOLOGIN NOSUPERUSER BYPASSRLS;
 END IF;
 EXECUTE format('GRANT CONNECT,CREATE ON DATABASE %I TO postroom_app',current_database());
 GRANT USAGE,CREATE ON SCHEMA public TO postroom_app;
END $roles$;

-- A new installation has not created app.messages yet. The body is validated
-- when called, after the app migration grants its narrowly scoped SELECT access.
SET LOCAL check_function_bodies=off;
CREATE OR REPLACE FUNCTION public.postroom_search_ids(q pg_catalog.tsquery)
RETURNS TABLE(id bigint)
LANGUAGE sql STABLE PARALLEL SAFE SECURITY DEFINER
SET search_path=pg_catalog
AS $search$
 SELECT m.id FROM app.messages m
 WHERE m.account_id=nullif(current_setting('postroom.account_id',true),'')::uuid
 AND m.search_document @@ q
$search$;
ALTER FUNCTION public.postroom_search_ids(pg_catalog.tsquery) OWNER TO postroom_search;
REVOKE ALL ON FUNCTION public.postroom_search_ids(pg_catalog.tsquery) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.postroom_search_ids(pg_catalog.tsquery) TO postroom_app;
