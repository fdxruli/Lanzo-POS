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
- At the 2026-12-01 LOY-00 closeout, use remained limited to QA. Historical terminal
  builds were not verified and that closeout did not prove universal compatibility.
  D05 and client B remain **HISTORICAL — EVIDENCE UNAVAILABLE**, individually
  unresolved. The 2026-12-02 LOY-FIX-FINAL record below documents the later authorized
  production activation and its capability negotiation. LOY-01 and commercial loyalty
  rules remain out of scope pending separate acceptance.

### LOY-FIX-FINAL activation record · 2026-12-02

- PR #618's approved HEAD `5a96aa15db523ac057ca5a91ac3a22bcedacf76b` was merged to `main` as `45c047c5952d7c0787b77884f890495c44a85839`. The release used the existing package `loy_final_shadow` and the single migration `20261202120000_loy_final_shadow_collections.sql`; SQL and pinned overlay SHA-256: `f99f2bde64ffdd50e4208dad5b9feb385a39c97ffaaba1f4c669f291022d4e87`.
- The canonical workflow is [#338116427](https://github.com/fdxruli/Lanzo-POS/actions/workflows/supabase-production-migrations.yml). [DRY_RUN #46901175159](https://github.com/fdxruli/Lanzo-POS/actions/runs/46901175159) succeeded on the exact merge SHA and enumerated only `20261202120000`. [APPLY #46901363384](https://github.com/fdxruli/Lanzo-POS/actions/runs/46901363384) succeeded on that same SHA with `release_package=loy_final_shadow`, `mode=APPLY`, `expected_versions=20261202120000`, and confirmation `APPLY 20261202120000`.
- The read-only post-APPLY catalog check found 376 ledger versions, latest `20261202120000`, exactly one target version, no pending versions, no remote-only rows, and no removed baseline versions. The ledger therefore advanced from 375 to 376 without another migration. The installed RPC definition changed as expected under the approved migration (post-apply RPC catalog fingerprint `1c5f3eaff7e73add783bf1b8ee26ab14`).
- RPC inspection confirmed owner `postgres`, `SECURITY DEFINER`, `collection_evidence_version` and helper `pos_record_shadow_collection_evidence`, the v2 compatibility guard and v3 cancel-only guard. RPC grants were present for `postgres`, `anon`, and `authenticated`, and absent for `service_role`. The evidence table is owned by `postgres`, has RLS enabled, no policies and no SELECT grants for `anon`, `authenticated`, or `service_role`; `FORCE ROW LEVEL SECURITY` is not enabled. All added constraints were validated. Existing FIN01 write-guard and operational-folio/traceability triggers remained enabled.
- Capability was verified from the live catalog and RPC definition. Runtime `kind=inspect` was **NOT RUN** against a production sale because no nonfinancial test artifact was available; no production sale or abono was created. This does not change the migration, catalog, ACL, or CI evidence.
- Vercel POS deployment `dpl_9ukdaDHoffMtCDp75g411psXqKyy` and Store deployment `dpl_5DX5z1pWWE4HvZgsJwz4B4Pytibp` reached `READY` for the merge SHA. Production aliases `lanzo-pos.vercel.app` and `lanzo-store.vercel.app` returned HTTP 200.
- No financial production writes or historical rewrites were performed. Manual Muse QA remains pending and was not started; LOY-01 was not started. D05 and client B remain **HISTORICAL — EVIDENCE UNAVAILABLE**, individually unresolved.

### LOY-FIX-PROD activation record · 2026-12-02

- PR #621's approved HEAD `44915ef84cd5c0c1cdc343e6aaa9c6b24ad43090` was merged as `e3293158da65e9b8a3924247dea86b172e0911a2`. The package was `loy_fix_prod`; the sole migration `20261202220000_loy_fix_prod_checkout_discount.sql` has SHA-256 `e90cdf61023c25aaf3a106620bfd17eb32536da772cfe22523e8c08bba33ef09`.
- Canonical DRY_RUN [46988427413](https://github.com/fdxruli/Lanzo-POS/actions/runs/46988427413) passed on the exact merge SHA. It reported 376 baseline versions, the one expected pending version, zero remote-only versions and the expected CLI parser result. APPLY [46990338587](https://github.com/fdxruli/Lanzo-POS/actions/runs/46990338587) passed with `expected_versions=20261202220000` and confirmation `APPLY 20261202220000`.
- The workflow used Supabase CLI `2.79.0`. Its migration runner adds the migration ledger insert to the same `ExecBatch` as the SQL and documents that batch as implicitly transactional ([versioned source](https://github.com/supabase/cli/blob/v2.79.0/pkg/migration/file.go#L75-L88)); therefore this one-file migration and its ledger version committed atomically.
- The effective ledger advanced from 376 to 377. The only added version is `20261202220000`; zero baseline versions were removed, no other versions were added, and no overlay migrations remain pending.
- Read-only catalog fingerprints after application: `private.r2b_normalize_discount_v1` `247b584b3c953e917d87cf98a629d26f`; `private.r2b_authorize_sale_financial_request_v1` `2214cc204c85294d8e256d2560fdb456`; `public.pos_get_sales_final_history_unlimited` `15b2b6c206b538f7ea242b725b09fe9c`; Store helper `private.loy_store_pharmacy_sellable_stock` `4c34b77293804c3f6b41c5c411d2b93b`; `private.ecommerce_product_publicly_available` `260368905b1bf7e92b65f5f350fc9384`; and `public.ecommerce_create_order` `6979e5fbfda8fbcec30c6e1962c2fb9c`.
- All six functions are owned by `postgres` and retain `search_path = ''`. Existing `SECURITY DEFINER` settings and function ACLs remained as expected; the new Store helper is invoker-security and is not executable by `anon`, `authenticated`, or `service_role`. The installed definitions contain the authorized discount, rollback, history, and pharmacy availability guards. RLS remains enabled on the relevant sales, product, batch, publication and order tables; FIN01, pharmacy and Store lifecycle triggers remain enabled.
- Vercel POS `dpl_2Z8w8wgVpsWejiZs7ZYpsGUun6nm` and Store `dpl_8Nd1xDvXMvgVqrtEcF6Wc4BtFsZV` are `READY` for the merge SHA. The production aliases `lanzo-pos.vercel.app` and `lanzo-store.vercel.app` returned HTTP 200.
- No production financial or Store test writes were created. Muse's twelve differential scenarios remain pending; the original `MUSE-FINAL-P0-001` incident remains **ACTIVE INCIDENT — AUTHORITATIVE EVIDENCE PENDING**. No terminal's installed PWA build was inferred from deployment readiness.

### LOY-FIX-RESIDUAL activation record · 2026-12-03

- PR #623's approved HEAD `d1c632e8ab901d84c019e2bb7726dbaef669e4fb` was merged to `main` as `0e784444fd10becd7b77da3e95d8721637eb8f66`. The package was `loy_fix_residual`, with two migrations in order: `20261203041351_loy_fix_residual_ecommerce_reservation_sync.sql` (SHA-256 `13334fe48351834aca25351894b08f03fa2c7d5401367184fe31892446056fcd`) and `20261203055210_loy_credit_allocation_reversal_v1.sql` (SHA-256 `8ced1196fa936dd485bba01a90a70522a6e4aa9503a830717ac529425a370648`).
- Canonical DRY_RUN [47154805650](https://github.com/fdxruli/Lanzo-POS/actions/runs/47154805650) and APPLY [47155033559](https://github.com/fdxruli/Lanzo-POS/actions/runs/47155033559) both passed on the exact merge SHA with package `loy_fix_residual`, versions `20261203041351,20261203055210`, and confirmation `APPLY 20261203041351,20261203055210`. The workflow used Supabase CLI `2.79.0` and its protected `production` environment.
- Preflight verified the 377-version baseline and ordered-version hash `8e74e130b14d1e616ecdfaf981906bc3deb6085043d36fe9ba4c569bbf1b940e`, exactly the two expected pending files, and `remoteOnly=[]`. DRY_RUN confirmed exactly those two files. APPLY verified the unchanged snapshot before dispatch; post-apply verification returned `pending=[]` and `remoteOnly=[]`. The read-only migration ledger now has 379 versions, ends at `20261203055210`, contains exactly the two authorized versions, and has no removals or unexpected additions.
- Read-only catalog checks confirmed the reservation writers, FIN01 v2 operation/receipt and customer-credit-summary RPCs, allocation-refund preview/writer, serialization path, and versioned cancellation functions at their expected signatures. Effective definitions contain the reserved/consumed product and batch events, both refund operation types, credit-summary reversal arithmetic, and `CREDIT_CANCEL_VERSION_REQUIRED`. Function owners are `postgres`; `search_path` is empty; `SECURITY DEFINER`, statement/lock timeouts, and ACLs match each function's intended role. Private helpers are not executable by `anon`, `authenticated`, or `service_role`; public versioned entrypoints retain their intended grants.
- RLS remains enabled on the relevant POS and ecommerce tables. Direct-client policies deny access to the ledger, cash, and ecommerce tables; sales and financial-operation tables have RLS enabled without client policies. Existing ecommerce reservation lifecycle and `pos_fin01_guard_qa_write_v2` triggers are enabled. No trigger or policy DDL was added by these migrations.
- Vercel POS deployment `dpl_4aCrmgRqBXp2e8Pf2BFhv55sWAXn` and Store deployment `dpl_Fo5JuX68BbD37FHc7imNxrhZU5XE` reached `READY` for merge SHA `0e784444fd10becd7b77da3e95d8721637eb8f66`. Production aliases `lanzo-pos.vercel.app` and `lanzo-store.vercel.app` returned HTTP 200.
- No production sale, payment, refund, cancellation, ecommerce order, cash adjustment, or inventory adjustment was created for verification. Muse's visual two-terminal and second-actor R2 scenarios remain pending; LOY-01 was not started. The original `MUSE-FINAL-P0-001` incident remains **ACTIVE INCIDENT — AUTHORITATIVE EVIDENCE PENDING**. D05 and client B remain **HISTORICAL — EVIDENCE UNAVAILABLE**, individually unresolved.
