# CASH-CLOSED-HISTORY-01

Base `7d6f1fe7e4bc52fe10f49740998e639daee6167a`.

## D05

`cashRepository.readClosedMovements` still validates durable movement rows against the selected closed session, actor and station. It now also reads the existing `cashLocalRepository.loadProjection` for that same authorized session. Sales and their initial cash payments enter the history only when their persisted sale points explicitly to the selected `cash_session_id`. Projection rows with conflicting actor or station evidence are omitted and counted. Timestamp-only legacy sales remain unassociated and keep coverage partial. Existing official movements are retained by their verified ID. The projection's own identity-based deduplication avoids synthetic duplicates.

The new repository regression first failed against the base because the read returned only the three stored movement rows. It now expects those three plus the $80 cash sale, $10 initial payment, and informational credit/card rows. The cash effect calculation is $160. A same-ID duplicate is ignored. A mismatched actor, mismatched station and timestamp-only sale are omitted. Local history remains marked partial because it cannot prove complete cross-device coverage.

## D06

The normal close caller passes the authenticated cash actor's captured display label into the local writer and Cloud close payload. Free stores it beside `closedByActorKey`. Cloud stores it in the close payload metadata. The existing close RPC persists the payload as `close_detail`, and the session mapper projects `close_detail.metadata.closed_by_actor_name` to `closedByName`. The receipt already reads that field. The actor key remains the identity source. Legacy sessions with no snapshot remain unattributed.

Admin audited closures continue to render the existing explicit `Cierre administrativo` label. This change does not infer an individual name for an administrative closure.

## Validation

RED observed for the D05 repository test on the base: only `entry`, `exit`, and `later-payment` were returned. GREEN after implementation:

- `src/services/cash/cashRepository.stationAlignment.test.js`
- `src/services/cash/cashLocalRepository.test.js`
- `src/services/cash/cashMapper.test.js`
- `src/services/cash/cashCloseReceipt.test.js`

The final block-focused run passed 106 tests across four suites, including the receipt tests and strengthened actor/station controls. The consolidated branch passed 16 suites and 496 tests across the five blocks. ESLint passed on changed files. Chromium real passed the production boot/offline check, including the mounted shell and cached cash-close receipt assets.

The isolated PostgreSQL 17.12 fixture reran `pos_pull_cash_snapshot_v2` from the repository migration with synthetic support functions and read-only transaction cleanup. Cursor pages returned the five session effects `+50, -10, +80, +10, +30`; a $999 movement attached to a different actor/session was excluded. This verifies the Pro RPC control and pagination. It does not replace a Pro UI/session-auth end-to-end run, which remains pending. No database migration or production write is part of this change.

The disposable Chromium/Dexie writer journey reran through close, reload and a second tab. The close snapshot retained `QA Responsable`, counted/theoretical cash were `$160/$160`, and the existing projection reconstructed the five cash effects plus informational `$30` credit and `$40` card rows. The underlying durable movement table still held only entry `$50`, exit `$10`, and later cash payment `$30`, as expected. This fixture did not establish the application's authenticated tenant/actor context, so it could not call the guarded `cashRepository.readClosedMovements` entrypoint; its exact UI reader remains covered by `CajaPage.closedMovements.integration.test.jsx`, not by the browser fixture. The isolated PG17 RPC control above covers Pro history pagination.
