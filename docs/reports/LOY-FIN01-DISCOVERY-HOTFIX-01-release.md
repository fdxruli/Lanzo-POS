# LOY-FIN01-DISCOVERY-HOTFIX-01 — release

## Scope
The PR #730 migration is unchanged. Its SHA-256 is
`e3b7157ab84d9fb44a1992c3de745ff3c8702d4bc17bbc0d8f674bd7d95e5e8f`.
A read-only production catalog check established the normalized function-source
MD5 before the hotfix (`9898f0437a645e756425037bc8d34209`), the exact expected
source MD5 after the one-field replacement (`5b965c49407734e337c1f686d70ecf5c`),
and the existing ACL MD5 (`a2f8cac6b4067f4129f504cec24ab266`). The function
is owned by postgres, SECURITY DEFINER, and has an empty search_path.
The probe reads metadata only; it does not invoke the RPC or inspect business
records. It does not require the already-provisioned QA business to be empty.

## Release
Use Canonical Supabase Production Migrations from current main:
- release_package: loy_fin01_discovery_730
- expected_git_sha: exact current main SHA
- expected_versions: 20261223030000
- mode: DRY_RUN
- apply_confirmation and dry_run_run_id: empty

The package downloads the remote history into a private overlay, preserving all
historical versions, names and bytes and refusing the Preview-only migration.
Only the pinned migration may be added. Pending requires the old definition;
already applied requires one recorded matching migration, exact SQL by
statements, and the expected new definition with unchanged ACL/security.
All other states stop without SQL.

After separately authorized APPLY, use the same SHA and version, mode APPLY,
apply_confirmation: APPLY 20261223030000, and the successful DRY_RUN run ID.
The proof binds the entire historical inventory and catalog to the reviewed
candidate. Immediately before the write, the guard fetches the remote history
again, rechecks the fresh catalog, immutable main, linked project, overlay and
prior proof. Final verification requires one new ledger entry, unchanged
historical names/bytes, exact statements and the expected patched definition
with unchanged security. No automatic retry after an uncertain result.

No production migration, provisioning, or license writes are part of preparing
this package.
