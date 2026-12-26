# STATS-BUSINESS-ONLY-02 Cloud reporting dependency

The frontend dashboard change in PR #743 calls `pos_get_sales_final_business_insights` for a single actor and period context. This additive migration supplies that aggregate contract for Pro Cloud. Until this migration is released, the frontend keeps the official financial summary and marks Cloud evolution and rankings unavailable; it does not fall back to local data or a history page.

## Contract

- The rate-limited wrapper validates the same license, device, staff session, report entitlement, and `mine` or audited `license` scope as the existing final reports.
- One call returns current and immediately preceding equal business-calendar periods, a complete daily series, and at most five product and customer rows.
- Product rotation uses recorded product and variant identity, quantity, line totals, recorded discounts, and the same proportional largest-remainder cent allocation used by the existing sale profit report. An unknown allocation marks revenue coverage incomplete.
- Customer purchases use the sale's recorded total, including valid credit sales. Names resolve only through one active customer row in the same license. General walk-in sales are excluded; unknown or ambiguous identities make customer coverage incomplete.
- No customer contacts, sale rows, payments, local reports, or current catalog prices are returned. No transaction tables, FIN01 behavior, grants on existing reports, or RLS policies are changed.
- `pos_sales(license_id, sold_at)` and `pos_sale_items(license_id, sale_id)` already support the bounded aggregation. This migration adds no index or permission change.

## Release order

1. Review and release this migration through the normal backend migration process.
2. Confirm the RPC is available to the existing application roles and that its report authorization is unchanged.
3. Release the frontend PR #743 update. Older clients do not call the new RPC; clients that call it before the backend release retain their verified financial overview and show rankings as unavailable.

Do not apply this SQL as part of the frontend PR or in an unreviewed production session.

## R2 release controls

Use the canonical production migrations workflow with package `stats_business_only_02` and only version `20261226110000`. The SHA-256 of `20261226110000_stats_business_insights_02.sql` is `462155b0559ba5296cbb3f77dba3848a8ddc182e9c07fc8a4566fb79bb724ada`.

After #745, run a separate DRY_RUN on the reviewed main commit. An authorized APPLY must reference that successful run and the same commit. The private overlay checks the #742 overview, the exact FAR-001 null history exception, dependencies and both RPCs. Stop on any drift. Verify the ledger, definitions and ACLs before releasing #743.

Product revenue requires equality in cents between the discounted lines and each recorded receipt. An unexplained difference invalidates that receipt's product amounts while leaving independently evidenced quantities and official financial totals intact.
