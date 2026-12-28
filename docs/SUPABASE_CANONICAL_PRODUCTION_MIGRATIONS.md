# Canonical Supabase production migrations

Production migrations are deployed only by the manual workflow
`.github/workflows/supabase-production-migrations.yml`. The Supabase connector
`apply_migration` path is forbidden for this purpose because it cannot accept a
caller-selected ledger version.

## Required repository secrets

Configure these encrypted GitHub Actions secrets manually. Never commit or print
their values:

- `SUPABASE_ACCESS_TOKEN` — Supabase CLI non-interactive access token.
- `SUPABASE_PRODUCTION_DB_PASSWORD` — database password for project
  `odlrhijtfyavryeqivaa`.

## Production environment policy

Configure the GitHub Actions environment named `production` manually with its
deployment branch restricted to `main` only. Prefer environment-scoped secrets
for the two values above. When the repository plan and policy support them,
require a reviewer and prevent self-review. The workflow's internal
`GITHUB_REF` check is defense in depth, not a replacement for environment branch
restrictions.

## DRY_RUN

1. Open **Actions → Canonical Supabase Production Migrations → Run workflow**
   from `main`.
2. Select `DRY_RUN`.
3. Enter the exact current `main` SHA and the comma-separated migration version
   set expected to be pending, for example `20260820123456`. Use `NONE` only to
   prove the canonical ledger has zero pending migrations.
4. Inspect `migration list` and `db push --dry-run` output. A mismatch, invalid
   filename, missing secret, unexpected local-only/remote-only row, duplicate
   version, or already-applied expected version fails closed.

The supplied SHA must equal both the checked-out commit and the **current remote
`main` HEAD** at execution time. If `main` moves between review and deployment,
the workflow fails. Do not retry with the stale SHA: review the new `main` and
start a new workflow run with its exact SHA.

## APPLY

Use only after reviewed DRY_RUN evidence. Run from `main` with the same SHA and
expected set, select `APPLY`, and enter exactly `APPLY <expected_versions>`.
`NONE` is invalid for APPLY.
The workflow re-runs the entire preflight before `supabase db push --linked`.
It then re-runs `supabase migration list --linked`; every version applied by the
invocation must match a committed `supabase/migrations/<14-digit-version>_<name>.sql`
prefix. No repair, reset, direct ledger mutation, or connector SQL application
is permitted.

## LOY stabilization 614 overlay

`loy_stabilization_614` is a narrowly pinned private overlay for LOY-00.2,
LOY-00.3, and LOY-00.4 only. Its initial remote baseline is 372 versions ending
at `20261127054627`; the ordered version hash, exact remote-only version/name
set, three historical local exclusions, and candidate SQL hashes are fixed in
`scripts/supabase/loy-release-614-overlay.mjs`. The remote-only set is compared
member by member with the existing `pos_sync_593` overlay; matching its count
alone is not accepted.

The package fetches remote migrations into a private runner directory, changes
no canonical files, verifies the exact three excluded Git blobs and candidate
bytes, and copies only the three LOY candidates into the fetched history. A
private snapshot covers every fetched/overlaid filename and SQL hash and is
checked again before APPLY. The CLI 2.79.0 dry-run output must list exactly the
three expected filenames in order; a successful exit code without that list is
not sufficient. The runner deletes the private directory on every exit path.

Run only from `main` with its current exact SHA and
`expected_versions=20261129143225,20261201110000,20261201145040`. Use
`DRY_RUN` first, inspect its exact output, then use `APPLY` with the literal
`APPLY 20261129143225,20261201110000,20261201145040`. This overlay does not
change or broaden the canonical guard, and it does not authorize other
migrations, ledger repair, `--include-all`, or direct SQL application.

## LOY-FOUNDATION-01 history overlay

`loy_foundation_01` is a separate, narrowly pinned recovery package for the
wallet foundation migration. Its baseline was captured with read-only queries
from Production on 2026-12-18: 395 rows ending at `20261217070147`, ordered
version SHA-256
`abc41632b928af51c4213646414f8183004be951d6cdee2bf80806106f9096bc`, and
ordered `(version,name)` identity SHA-256
`e1a63bb780cd391b50cef35a3b2bb4beff583abad1c2f24c7d8ec09bb82ea0a1`.
The complete remote-only version/name set and each recoverable SQL SHA-256,
the 12 canonical local-only Git blob identities, and the LOY candidate SHA-256
are fixed in `scripts/supabase/loy-foundation-01-overlay.mjs`. A changed row,
hash, name, local exclusion, or candidate fails closed.

Supabase CLI 2.79.0 reconstructs each fetched file as
`strings.Join(statements, ";\n") + ";\n"`. For comparison to the pinned SQL
hashes, the overlay requires the exact final two bytes `;\n` and removes only
those bytes before hashing. It does not normalize the SQL body; an originally
stored semicolon remains part of the hashed body. The private snapshot records
the SHA-256 of the complete fetched file, including the CLI suffix, so later
verification also detects any byte-level change.

The package fetches the current remote migration files into a private
`RUNNER_TEMP` directory. It snapshots every fetched filename and full-file
SHA-256, copies only
`20261218010000_loy_foundation_01_wallet_core_v1.sql`, and checks the same
snapshot again before and during APPLY. Fetch output and SQL stay in the
temporary runner directory and are deleted on success and failure. The
canonical migration guard remains unchanged. The CLI 2.79.0 dry-run output
must list exactly the one expected filename in order; a successful exit code
without that exact row is insufficient.

Run only from `main` with the live SHA,
`release_package=loy_foundation_01`,
`expected_versions=20261218010000`, and `DRY_RUN` first. Proceed to APPLY only
after reviewing a successful DRY_RUN; use the same SHA and version set with
the literal confirmation `APPLY 20261218010000`. This package does not
reconcile or edit the remote ledger, include any other pending migration, or
change the behavior of existing release packages.

## Free Local confirmation · PR #720

`ecom_free_local_720` is a one-migration package for
`20261221120000_ecommerce_free_local_confirmation.sql`. It reads the SQL only
from PR #720 commit `367357bbe7dde52705b50c132e75da3a9e3aa8ca`, verifies the
PR head still equals that commit, and pins the raw file SHA-256
`77be3fca1c40b839765068aeb2863392e72fa2217c18b59cfc0ec0cccfbd7855`. There
is no branch, file, SQL, or version input. The package fetches the complete
remote migration history into a private runner directory and adds only that
file when its version is absent. It never copies the repository migration
directory, so the Preview-only legal policy migration cannot become pending.
The fixed read-only catalog probe checks the private table, new helper and RPC
signatures, the expected three function patches, RLS, and effective grants.
It also checks `SECURITY DEFINER` and the empty `search_path` on the new RPC
and private helpers.
An absent history row with any candidate catalog effect is `uncertain` and
stops before `db push`.

Before running, confirm PR #720 still has the pinned head. Dispatch the
workflow from `main` with its current full SHA, `release_package=ecom_free_local_720`,
`expected_versions=20261221120000`, and `mode=DRY_RUN`. Inspect the workflow
summary and output. Continue only if the state is `pending` and the CLI dry-run
lists exactly `20261221120000_ecommerce_free_local_confirmation.sql` once.
Then dispatch again from `main` with its then-current full SHA, select `APPLY`,
and enter the exact confirmation `APPLY 20261221120000`. The workflow repeats
the preflight and exact dry-run checks before applying.

If the fetched ledger and `migration list` already contain the target version,
the fetched SQL matches the pinned bytes, and the catalog probe confirms the
expected objects and permissions, the workflow reports
`already_applied_verified` and skips both dry-run and SQL execution. Any
version/name/SQL mismatch, Preview version, ledger/fetch disagreement, moved
PR head, changed candidate, partial catalog state, changed history, or dry-run
with a different set fails closed. `uncertain` never reaches `db push`; reconcile
it read-only before starting another workflow. After a successful APPLY, the workflow
fetches into a new private directory and verifies the recorded SQL against the
pinned hash. The overlay and fetched history are removed on every exit path.

### LOY-00 activation record · 2026-12-01

- Release PR #615 merged as `2f47a7db280c12bedbecddcfa6550f779d079fe0`.
  Corrective PR #616 fixed complete stdout/stderr capture and the observed CLI
  2.79.0 output order; it merged as `2e34e6db7ffabbcc372539ebbfed79178b486f87`.
  Its fixture records the failed run's output shape. Both changes leave the
  pinned overlay specification and SQL contracts unchanged.
- The first DRY_RUN, `46760353954`, stopped at parser validation and performed
  no DDL. The final DRY_RUN, `46761991422`, proved the pinned 372-version
  baseline (`20261127054627`, ordered-version SHA-256
  `7f8df6861cabce3ab74538a5f40aa91590fe2199ed063533a301d119b05c72a4`), the
  exact 14 remote-only entries, a 375-file private overlay, and only the three
  authorized pending migrations. The CLI output parser confirmed those exact
  filenames and no additional rows.
- APPLY `46762156628` ran on main SHA
  `2e34e6db7ffabbcc372539ebbfed79178b486f87` with the exact confirmation.
  All three migrations applied in order. The workflow's post-apply ledger guard
  reported `pending=[]` and `remoteOnly=[]`. A read-only catalog check found
  375 versions, latest `20261201145040`, exactly the three LOY additions, no
  unexpected versions after the baseline, and no removed history.
- Catalog verification confirmed the LOY-00.2 pre-effect customer guard,
  LOY-00.3 report allocation fields, unchanged shadow v1 function definition,
  and `pos_replicate_local_sale_v2`. Owners, `search_path`, function ACLs,
  RLS on POS/FIN01 tables, and enabled FIN01 write-guard triggers were read
  after application. No financial test writes or historical-data edits were
  performed.
- PR #614 merged its approved HEAD
  `525ebdd48e102002f6f389efce675560752803e9` as
  `d835665917492380b7cc089078b6698f3d69305a`. POS and Store Production
  deployments for that commit reached `READY`; both production aliases returned
  HTTP 200.
- Use remains exclusively QA. Unverified historical terminal builds are an
  accepted temporary operational risk, not proof of compatibility. D05 and
  client B remain **HISTORICAL — EVIDENCE UNAVAILABLE**, individually
  unresolved. Before commercial activation, assess version negotiation or
  capability admission that preserves receipts, pending operations, and outbox.
  Do not transfer the QA risk acceptance to real businesses.

## Historical receipt rewards · PR #748

The isolated package `sales_history_receipt_748` admits only
`20261228120000_sales_history_receipt_loyalty.sql` from reviewed main
`f7049c9849fbdc9649d174a97f7aca014d84d298`. Its raw SHA-256 is
`1a9db5b9d13411dbb010019ddc5d57db3b6beac3b1795ca7cafdf7a17bd07af9`.

The read-only Production probe found 411 history rows through
`20261227120000`, no candidate row and both expected function definitions.
The digest of the ordered version, name and statement arrays was
`5d3a255b872e909d211e3e98008efa19593a24b59e3a448e4add88b5aa2c1dbc`.
The private runner directory contains one aborting marker per recorded version
and the pinned file. No historical SQL or Preview migration is copied.
The workflow removes this directory on exit.

1. After review and merge, wait for the Vercel Production deployment for
   `lanzo-pos` to be READY at the current full main SHA. Dispatch the canonical
   workflow on `main` with `release_package=canonical`,
   `isolated_release=sales_history_receipt_748`, `expected_versions=20261228120000`
   and that SHA in `expected_git_sha`. Select `DRY_RUN` and leave both
   confirmation and prior run ID empty.
2. Review the successful run and its single pending file. For a separately
   authorized release, use a new dispatch with the same main SHA and inputs,
   `mode=APPLY`, the successful run ID in `dry_run_run_id` and the exact
   confirmation `APPLY 20261228120000`. A changed SHA requires a new review
   and dry run.
3. The workflow repeats the preflight, verifies the prior proof and checks
   the recorded name and ordered SQL statements against the approved file.
   It checks the RPC and delegate signatures, source hashes, owner, ACL,
   security mode and search path. On any mismatch stop and inspect read-only.
   Never retry a write while its outcome is uncertain.

## Loyalty exclusion catalog · PR #759

The isolated package `loy_exclusions_catalog_01` admits only
`20261230130000_loy_exclusions_catalog_01.sql` from main
`3f242ad64444169a992f30813db5f5706210d053`. Raw SHA-256:
`9fca901422d4f3d746affadf3adffd907b74732da20f512fd7ef915e700b5048`.
The read-only production probe confirmed 414 historical versions (latest
`20261230120000`), absent candidate, absent Preview version, expected RPCs,
permissions and schema, and pg_trgm available but not installed. The ordered
version/name/statement ledger SHA-256 is
`31d29f62e5d8ab76fd852a831a732693ae8e9b3b5dc09486f3d00c82cbaa4e2d`.

1. Review and merge the release package; wait for Vercel POS Production READY
   at the current exact main SHA. Dispatch the canonical workflow on main
   with `release_package=canonical`, `isolated_release=loy_exclusions_catalog_01`,
   `expected_versions=20261230130000`, `expected_git_sha=<full main SHA>`,
   and `mode=DRY_RUN`. Leave confirmation and prior run ID empty.
2. The private overlay contains 414 aborting historical markers and the
   single hash-pinned migration. A separate successful DRY_RUN proof for
   the same SHA and ledger is required before any APPLY. With explicit
   authorization use `APPLY 20261230130000` and its `dry_run_run_id`.
3. Post-apply checks require the exact recorded SQL, unchanged historical
   ledger, search and resolution RPCs, policy-save authority, pg_trgm in
   extensions, eight valid indexes, function ACLs and no new catalog
   table access. No commercial test writes, repair, include-all or
   Preview migration. Stop on any uncertainty; reconcile read-only.

## Loyalty policy closed guard · LOY-POLICY-CLOSED-GUARD-01

The independent package `loy_policy_closed_guard_01` admits only
`20261230133000_loy_policy_closed_guard_01.sql`. Its raw SHA-256 is
`2a379d0857aa1d5478c28258353894f06c2b2e500a359af31e2a13e6fd65f558`.
The migration requires the deployed #759 save RPC source MD5
`d4f56c33d07139c2e7197f68944706e6`, owner `postgres`, `SECURITY DEFINER`,
empty `search_path`, and its exact execute ACL before replacement. The
postflight requires the new body MD5 `614d2148bde370a5ef00c101030f42c7` and
the same owner, ACL and security attributes.

At release time, its read-only probe must verify the 414-row historical ledger
excluding #759 and this migration, the recorded #759 migration statements,
the complete 415-version baseline, and the function catalog. A mismatch stops
before dry-run or apply. The package uses its own overlay and does not reuse or
broaden the #759 release package.

After review and merge, wait for Vercel POS Production READY at the current
exact `main` SHA. Dispatch this workflow on `main` with
`release_package=canonical`, `isolated_release=loy_policy_closed_guard_01`,
`expected_versions=20261230133000`, and `mode=DRY_RUN` first. The private
overlay contains 415 historical aborting markers and the single pinned
candidate. Review the probe and exact CLI dry-run. A separately successful
DRY_RUN proof for the same SHA and baseline is required before an authorized
APPLY using `APPLY 20261230133000` and its `dry_run_run_id`. This PR does not
run the workflow or modify Supabase remotely.
