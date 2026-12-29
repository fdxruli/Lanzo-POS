# LOY-EXCLUSIONS-UI-02 audit follow-up

Status: **The terminal-save defect was fixed by PR #764.** PR #764 is merged and migration `20261230133000` is applied in the active project. The authorized integrated acceptance with a Farmacia PRO tenant and actor remains pending. The reproduction below is historical evidence of the behavior before #764; this #763 follow-up made no remote SQL changes.

## Historical pre-#764 reproduction

Reproduced against PostgreSQL `17.0.6` in a local Docker container. The disposable database was cloned from the repository's `pr338_integrated_fixture`, then prepared with `00-schema-compat.sql`, the LOY wallet core, lifecycle and pending-restitution close-guard migrations, checkout eligibility, the exclusion catalog migration, the LOY schema contracts, and `01-seed.sql`.

The fixture began with one versioned policy (`N = 1`) and an active program. Using the fixture's authorized synthetic admin actor and the real RPCs:

1. `pos_loyalty_transition_program_v1(..., 'suspend', 'active', 1, ...)` returned `success: true`, `program_status: suspended`.
2. `pos_loyalty_transition_program_v1(..., 'close', 'suspended', 1, ..., 'CLOSE PHARMACY WALLET')` returned `success: true`, `program_status: closed`, `policy_version: 1`.
3. `pos_loyalty_save_program_policy_v1(..., p_expected_version = 1, full_policy_with_monthly_budget_6)` returned `success: true`, `program_status: closed`, `policy_version: 2`.

Final database evidence was `status=closed`, `current_policy_version=2`, with policy rows `(1, monthly_budget=5)` and `(2, monthly_budget=6)`. The close transition remains closed, but it accepted a new policy version after closing. No sale, balance, accrual, redemption, or FIN01 operation was performed in this reproduction.

The fixture used real PostgreSQL RPC execution and server authorization with synthetic test credentials; this is not a remote Cloud deployment or production evidence.

### Terminal guard implemented by #764

Migration `20261230133000` replaces `public.pos_loyalty_save_program_policy_v1` with the existing body plus a terminal-state check immediately after its `SELECT ... FOR UPDATE` of `private.pos_loyalty_programs`:

```sql
if v_program.status = 'closed' then
  raise exception 'LOYALTY_PROGRAM_CLOSED' using errcode = 'P0001';
end if;
```

PR #764 added this guard in migration `20261230133000`, preserving actor validation, the row lock, OCC, policy validation, and atomic insert/version update. The close and save functions serialize on the program row; checking status while holding that lock makes the close/save race deterministic. The migration is applied in the active project. The old reproduction above must not be read as current behavior or as evidence of an authorized Farmacia PRO tenant/actor call.

## UI regressions

The current PR adds regression coverage for the confirmed client findings:

- Wallet draft navigation and PWA update guard, cancellation, explicit discard, confirmed-save release, pending-save protection, network failure, OCC conflict, and tenant switch cleanup.
- Closed-program catalog paging across multiple `nextCursor` pages and filter cursor reset while modification controls remain blocked.
- `ACTOR_PERMISSION_DENIED` before RPC, stale context during pagination, and stale resolution after tenant A→B.
- Incremental resolution evidence: with two historical IDs and two new selections, prior full-list calls would send 9 ID references (`2+3+4`); current calls send 4 (`2+1+1`). The test uses mocked service responses and documents request-volume behavior, not Cloud authorization.

Run the focal regression suite with:

```sh
npx vitest run \
  src/components/settings/__tests__/PharmacyWalletSettings.test.jsx \
  src/components/settings/__tests__/LoyaltyExclusionManager.test.jsx \
  src/hooks/__tests__/useNavigationGuard.test.jsx \
  src/pwa/__tests__/adminUpdateSafety.test.js
```

## Browser and offline evidence

The real manager and settings components run in Chromium against explicitly synthetic service modules. Evidence for 360×640, 390×844, 768×1024 and 1280×720, plus the closed read-only three-page flow, is retained in `scripts/qa/loy-exclusions-ui-02/evidence/`. The Chromium run reports no horizontal overflow or browser exceptions, restores dialog focus, and records zero closed-program saves/transitions. It is not live Cloud evidence.

The local POS boot check passed both cold development boot and production preview offline boot, including offline responses for the cash-close receipt JavaScript and stylesheet. The administrative postbuild audit verified 31 startup assets and the bot precache audit verified 4 bot roots with 30 static dependencies.

With `VITE_SUPABASE_URL=https://qa.invalid`, `VITE_SUPABASE_PUBLISHABLE_KEY=synthetic-qa` and `LANZO_ADMIN_PWA_BUILD_REQUIRED=1`, a clean build of base `1c5e57ae5c0ba48c6ddfcc514bbc28d37fb0a0fe` and the candidate produced the same verified precache inventory:

- Base: 43 resources, 6,674,423 bytes, 34 JavaScript files.
- Candidate: 43 resources, 6,674,423 bytes, 34 JavaScript files.
- Delta: 0 bytes; remaining margin under the 6,725,000-byte budget: 50,577 bytes.
- Largest Workbox file: 2,846,838 bytes; margin under 3 MiB: 298,890 bytes.

The store build and both administrative postbuild audits passed. Repository CI and PR127 results must be reported against the final pushed HEAD separately from these local checks.
