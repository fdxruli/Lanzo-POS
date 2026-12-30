# LOY-POLICY-CLOSED-GUARD-01

## Server-side terminal policy state

Migration 20261230133000_loy_policy_closed_guard_01.sql updates only the public
pos_loyalty_save_program_policy_v1(text,text,text,text,integer,jsonb) RPC. It
adds LOYALTY_PROGRAM_CLOSED after the function locks the program row and before
it checks expectedVersion. A closed program therefore rejects a direct RPC call
from an old client, including a caller that still holds the current policy
version. The function does not append a policy version or change
current_policy_version.

The new migration has a fail-closed precondition. Before replacing the function
it requires the exact signature and md5(prosrc) from the #759 deployed body,
owner postgres, SECURITY DEFINER, search_path="", and the existing
anon/authenticated execute ACL without public or service_role execution.
It then retains the function's existing actor and tenant checks, settings_controls
authorization, row lock, OCC check, Cloud reference validation, history
preservation, 500-entry limits, atomic version insert, and grants.

LOYALTY_PROGRAM_CLOSED is raised as P0001. There are no changes to the
lifecycle RPC, financial balance code, issuance, redemption, or FIN01.
Transaction rollback preserves the closed program and the prior policy row.

## Concurrency behavior

The program row lock serializes policy saves with lifecycle transitions.

- If closure commits first, a waiting save reads the closed row and fails with
  LOYALTY_PROGRAM_CLOSED. No policy row or version is added.
- If a save commits first, a close request using the previous version returns
  LOYALTY_POLICY_VERSION_CONFLICT. The operator can retry the close explicitly
  using the newly confirmed version.

The PostgreSQL 17 regression uses two dblink sessions and waits until
pg_stat_activity.wait_event_type = Lock confirms the second session is blocked.
The short poll interval only samples that database-observed condition; it is
not used as evidence that a lock was acquired.

## Fixture coverage

supabase/tests/loy_policy_closed_guard_01_postgres.sql checks a v1 policy,
authorized activation, suspension and closure, then attempts another save with
expectedVersion = 1. It asserts the exact rejection and that status, version,
row count and the v1 policy stay unchanged. Separate rolled-back cases prove
policy saves still work in draft, active and suspended.
scripts/supabase/run-loy-foundation-01-postgres.mjs applies the real migration
and runs the sequential contract. Its closed-guard concurrency helper makes two
disposable clones for the opposite lock orders.

The tests use synthetic administrator credentials and the real RPCs on
loopback PostgreSQL 17. They do not access remote Supabase or execute financial
operations.

## Isolated deployment package

This migration is intentionally separate from the #759 release package.
loy_policy_closed_guard_01 has its own hash-pinned candidate, read-only catalog
probe, private historical overlay, tests, and manual workflow route. It verifies
the exact 415-version baseline including the recorded #759 migration, the
historical ledger digest excluding those two candidate rows, the recorded #759
statement hash, and the save RPC owner, ACL, security mode, search_path and body.
It stages only this one candidate with aborting markers for prior history.

For release, dispatch .github/workflows/supabase-production-migrations.yml
from the exact current main SHA with:

- release_package=canonical
- isolated_release=loy_policy_closed_guard_01
- expected_versions=20261230133000
- mode=DRY_RUN first, then a separate APPLY dispatch with the exact APPLY
  20261230133000 confirmation and successful DRY_RUN run ID.

The package performs read-only ledger and catalog checks before any future db
push. This PR does not dispatch the workflow, write to a Supabase project, or
claim the migration is deployed.

## Follow-up dependency

PR #763 must recognize LOYALTY_PROGRAM_CLOSED explicitly after this migration
is integrated. It should retain the operator's local draft for review, show
that the wallet is closed, and stop offering another save attempt. That client
change is out of scope here and belongs in #763.
