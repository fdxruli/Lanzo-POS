# Direct checkout on a shared terminal

Run from the repository root with Node 24, lockfile dependencies, Chromium via
Playwright 1.56.1 and a **new, network-disabled PostgreSQL 17 container per run**.
The test installs SQL contracts and seeds synthetic data. Never point the psql
wrapper at a remote service or an existing business.

## Preparation

Use the PostgreSQL fixture steps in
`.github/workflows/financial-checkout-recovery-acceptance.yml`. Use the workflow's
`checkout-fixture-psql` wrapper, which runs psql inside the container. For local
isolation start the container with `--network none`, no published ports and a
fresh data directory. Use the following stages only.

1. Create `pr338_integrated_fixture` and run `restaurant-real-financial-lab.mjs`
   with the workflow flags through `--pos-ecom-review-fence`.
2. Run `pos-ecom-financial-review-fencing-pg.mjs --isolated-fixture` with
   `PGDATABASE=pos_ecom_recovery_fence`, `POS_ECOM_REVIEW_EVIDENCE` set to a
   temporary directory and `POS_ECOM_CREATE_BROWSER_CLONE=true`. The result is
   the disposable `pos_ecom_cloud_browser` database. Preserve a clean template
   if reusing the same isolated server. Each mode needs a fresh clone.
3. Export `FINANCIAL_QA_PLAYWRIGHT` pointing to Playwright's index.mjs.
   Keep `POSTGRES_SERVICE`, `PSQL_BIN`, `PGHOST=127.0.0.1` and `PGPORT=5432`
   from the fixture. Run the following once per mode with a fresh output path.

```sh
export DIRECT_QA_OUTPUT="$(mktemp -d)"
export LOY_R4_INTEGRATION_EVIDENCE="$DIRECT_QA_OUTPUT"
export DIRECT_TERMINAL=true DIRECT_QA_ISOLATED=true LOY_CLOUD_AUTHORITY_ONLY=true
export PGDATABASE=pos_ecom_cloud_browser
node scripts/qa/direct-continuity/compile.mjs
node scripts/qa/financial-checkout/ecommerce-pos/browser.mjs
```

| DIRECT_RECOVERY | DIRECT_INTERRUPT | Expected marker |
| --- | --- | --- |
| false | false | PASS A-B-A |
| true | false | PASS recovery |
| true | true | PASS interruption |

For the S2 passive recovery acceptance, set `DIRECT_RECOVERY=true` and one of
`DIRECT_AUTOMATIC=true` or `DIRECT_AUTOMATIC_INTERRUPT=true` (leave
`DIRECT_INTERRUPT` unset). Both modes use a synthetic $100 product. The first
mode withholds the initial commit response and requires automatic receipt and
projection recovery. The interruption variant holds that automatic receipt
read, reloads once, and requires convergence after the durable lease is safe to
reclaim. Neither mode clicks “Verificar estado del cobro”. Expected markers are
`PASS automatic recovery` and `PASS automatic interruption`, respectively.

For the pre-FIN01 crash window, set `DIRECT_PRE_FIN01_INTERRUPT=true` and leave
the recovery flags unset. It pauses the confirmed checkout at the real
`pos_get_cash_station_state` request, reloads once before FIN01 exists, and
requires the draft to reopen with zero remote financial or inventory effects.
It uses one synthetic $100 confirmation and expects
`PASS pre-FIN01 automatic restore`.

Require a zero exit code and the matching marker. A failing run can also produce
a partial trace. Collect trace.json and screenshots only, never credentials or
raw psql output. Remove the disposable container and its volume after use.

## Boundaries

The compiled QA shell mounts the production Staff, POS, Caja, logout and update
components. Each document requires interactive login. The test does not certify
automatic session restoration. The shared device uses the repository's SQL
password check and session rotation, verification and logout. Login routes to
the underlying staff_login_on_device_unlimited contract without the outer
rate-limit wrapper. Cash opening and closing use cashRepository. The SQL
fixture uses pg_notify for the outbound realtime transport. Only allowlisted
RPCs run. Profile and license background refresh, messaging and incremental
sync can report unavailable, so inventory and payment assertions use SQL
and local FIN01 projection evidence independently.

The two lab builds share a source commit and differ in build ID. They use
the real service worker, update controls and activation guards on one origin.
The lab substitutes a local connectivity probe and waits before the actual
projection handler. Only the QA shell is precached by this isolated build.
Use the production PWA workflows for the 40-resource budget.

A 502 after a successful SQL commit simulates an unavailable result. The
receipt is withheld until explicit verification. The interruption case reloads
during verification with only the sales row's commercial marker removed.
Lease timing and FIN01 state come from the application. No manual window
closure is used to activate an update.
