-- Repository migrations create the exposed RPCs as postgres and explicitly
-- grant each supported caller. PostgreSQL's built-in function default grants
-- EXECUTE to PUBLIC, which makes an omitted GRANT/REVOKE an accidental API
-- exposure. Change only defaults for future postgres-owned functions.
--
-- Existing RPC ACLs, including intentional anon/authenticated RPCs, are not
-- changed by ALTER DEFAULT PRIVILEGES.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
