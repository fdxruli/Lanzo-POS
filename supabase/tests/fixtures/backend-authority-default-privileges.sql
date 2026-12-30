\set ON_ERROR_STOP on

-- Isolated PostgreSQL 17 fixture. Mirrors the production postgres-owned
-- public defaults for service_role while exercising the PUBLIC function
-- EXECUTE default that the migration hardens.
CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO service_role;

CREATE FUNCTION public.backend_authority_existing_default_function()
RETURNS boolean
LANGUAGE sql
AS $$ SELECT true $$;
CREATE FUNCTION public.backend_authority_existing_explicit_function()
RETURNS boolean
LANGUAGE sql
AS $$ SELECT true $$;
REVOKE ALL ON FUNCTION public.backend_authority_existing_explicit_function() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.backend_authority_existing_explicit_function() TO anon;

\ir ../../migrations/20261216031734_backend_authority_safe_defaults_v1.sql

CREATE FUNCTION public.backend_authority_new_default_function()
RETURNS boolean
LANGUAGE sql
AS $$ SELECT true $$;
CREATE TABLE public.backend_authority_new_default_table (id bigint NOT NULL);
CREATE SEQUENCE public.backend_authority_new_default_sequence;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.backend_authority_new_default_function()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.backend_authority_new_default_function()', 'EXECUTE') THEN
    RAISE EXCEPTION 'new public function is executable by a direct client role';
  END IF;

  IF NOT has_function_privilege(
    'service_role', 'public.backend_authority_new_default_function()', 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'new public function lost its service_role default grant';
  END IF;

  IF has_function_privilege(
    'anon', 'public.backend_authority_existing_default_function()', 'EXECUTE'
  ) AND has_function_privilege(
    'authenticated', 'public.backend_authority_existing_default_function()', 'EXECUTE'
  ) THEN
    -- Existing built-in PUBLIC access is preserved after defaults change.
    NULL;
  ELSE
    RAISE EXCEPTION 'migration unexpectedly changed pre-existing PUBLIC function access';
  END IF;

  IF NOT has_function_privilege(
    'anon', 'public.backend_authority_existing_explicit_function()', 'EXECUTE'
  ) OR has_function_privilege(
    'authenticated', 'public.backend_authority_existing_explicit_function()', 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'migration unexpectedly changed a pre-existing explicit exception';
  END IF;

  IF has_table_privilege('anon', 'public.backend_authority_new_default_table', 'SELECT')
     OR has_table_privilege('authenticated', 'public.backend_authority_new_default_table', 'SELECT') THEN
    RAISE EXCEPTION 'new public table has direct client SELECT privilege';
  END IF;
  IF NOT has_table_privilege('service_role', 'public.backend_authority_new_default_table', 'SELECT') THEN
    RAISE EXCEPTION 'new public table lost its service_role default grant';
  END IF;

  IF has_sequence_privilege('anon', 'public.backend_authority_new_default_sequence', 'USAGE')
     OR has_sequence_privilege('authenticated', 'public.backend_authority_new_default_sequence', 'USAGE') THEN
    RAISE EXCEPTION 'new public sequence has direct client USAGE privilege';
  END IF;
  IF NOT has_sequence_privilege('service_role', 'public.backend_authority_new_default_sequence', 'USAGE') THEN
    RAISE EXCEPTION 'new public sequence lost its service_role default grant';
  END IF;
END
$$;
