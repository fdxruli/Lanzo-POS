# SALES-CANCELLATION-EVIDENCE-01 checkpoint

- Base `7d6f1fe7e4bc52fe10f49740998e639daee6167a`, verified equal to remote `main` at start.
- Scope D01, D02 and D04. No database migration or production write.
- D01 separates `assertCurrent` from `assertExportable`. A durable canceled sale can be reopened in consultation. A cancellation document requires versioned, internally reconciled refund evidence in Free or settled reversal statuses in the official Cloud history. The document is explicitly labeled canceled, exposes known financial and inventory reversal evidence, and is never treated as a current sale. A status change during action fails revalidation.
- D01 partial receipt evidence: read-only Muse rows have original subtotal, tax total, currency, folio, item name, quantity, line total and unit cost. The effective Cloud final-history SQL separately aggregates `pos_sale_payments`. The stored sale rows do not contain business-name or timezone snapshots, so those warnings remain legitimate. The code does not infer missing snapshots.
- D02 replaces the blanket cancellation block with separate original-payment and refund-period contributions. Version 1 cancellation financials must reconcile refund totals, cash totals and refund allocations against identified original tender sources. Cash reversals require movement identity. Duplicate or unmatched reversal rows remain incomplete. Credit cancellation requires linked charge and cancel-charge evidence.
- D04 shares disposition normalization for uppercase/lowercase and legacy action spellings. The reader distinguishes lines from units and requires durable reversal evidence before claiming a full restoration.
- New regressions cover full and partial card refunds, cash refund movement identity, duplicates, date periods, credit independence, local/Cloud canceled receipt policy, concurrent status change and disposition display.
- First post-change focused run: 86 tests passed before the latest additional period/refund and mounted history tests. Final focused run is in progress.
- PWA audit, production build, complete integral fixture and review of the final integrated branches remain pending.
