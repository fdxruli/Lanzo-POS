# QA-JORNADA-INTEGRAL-01 · D08 checkpoint

- Branch: `codex/customer-credit-history-consistency-01`
- Base and verified `origin/main`: `7d6f1fe7e4bc52fe10f49740998e639daee6167a`
- Scope: customer history display states only. No PostgreSQL, ledger, RPC, migration, licence or production changes.

## Findings and implementation

The Cloud purchase history requested the sales history and authoritative credit summary independently. If the history response arrived first, it immediately rendered “Sin conciliar por nota” while the summary remained in flight. The display also required the aggregate `sale_allocation_status` to be reconciled even when that individual note carried a valid reconciled status and nonnegative current balance. Summary failure and an authoritative response without a matching note collapsed into the same label.

`CloudPurchaseHistory.jsx` now distinguishes checking, unavailable, offline, unmatched, historically unreconciled, and reconciled per-note states. The aggregate status no longer overrides a valid per-note status. A negative balance remains unavailable even if a payload labels the row reconciled. The UI still requires the versioned, authoritative summary contract and a matching sale identity. A zero customer debt alone still does not reconcile a note.

The current Cloud credit repository invalidates its customer-credit cache after successful payment RPC results. That contract was inspected and left unchanged.

## Evidence

- RED before implementation: 3 new UI regressions failed, including premature “Sin conciliar” during a delayed summary and a reconciled row blocked by aggregate state.
- GREEN after implementation: focused customer history and credit repository suites, 95 tests passed across 5 files. After the final dependency/memoization adjustment, both customer-history UI suites passed again: 68 tests across 2 files. ESLint passed for both components and the changed test files.
- Existing tests verify successful fully paid rows, historical-unallocated rows, request-context changes, Cloud/local identity matching, and cache-recovery behavior.
- D08 production QA read-only evidence from the investigation showed FM-01-000027 ledger +40, -10, -30, debt 0, $30 assigned to the note, row status `reconciled`, and `current_balance_due=0`.
- The PostgreSQL 17.12 fixture was rerun in an isolated cluster with the repository's real `pos_get_customer_credit_summary_unlimited` function text. The note returned `reconciled` and current balance 0 with ledger +40, -10, -30; the unallocated control returned `historical_unallocated` and no individual balance. The fixture transaction was rolled back and the cluster stopped.

## Scope limitation

The exact transient payload/state seen by the Muse browser is unavailable. The stable QA note is currently correctly reconciled in PostgreSQL. This branch fixes the demonstrated UI timing and per-note authority bugs but cannot claim it recreated the exact original Muse trigger or fully validated authenticated Pro Cloud in Chromium. Chromium's production/offline shell boot passed; it does not exercise an authenticated note payment flow.

## Build validation

The Vite production build completed after restoring the worktree `node_modules` link. The PWA plugin emitted missing-glob warnings for optional route chunks but completed. Postbuild audits passed with 29 startup assets, 0 core Local route assets, 5 bot assets, and 30 static offline dependencies. The `useAppStore` chunk remains above 1 MB and triggers the existing chunk-size warning. No PWA limits were changed.
