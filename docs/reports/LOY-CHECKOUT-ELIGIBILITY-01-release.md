# LOY-CHECKOUT-ELIGIBILITY-01 · Backend release first

The POS in PR #731 requires the new policy projection before accepting a wallet tender.
Vercel normally promotes main automatically. Do not merge that frontend before
the backend is installed and verified: a new POS against an old backend would
disable otherwise valid wallet redemption.

## Pinned artifact

- Reviewed frontend candidate: `3a2d8b58c627592496b237e1c89b05c8edd821e2`.
- Package: `loy_checkout_eligibility_731`.
- Version: `20261223050000`.
- File: `20261223050000_loy_checkout_eligibility_01.sql`.
- SHA-256: `070ce4eab6f7a1be978f59dbaf6f19a376ed0ade219422dc87548cd06cb2ec62`.
- Byte-identical copy from the reviewed PR; no changes to its SQL. This is a
  backend-only release. After this PR is merged, the same file in #731 is
  already in main; do not install it again when the frontend is merged.

Read-only production preflight on 2026-12-23: 405 migration rows, target
absent, preview-only version absent. Both exact RPC definitions have the
reviewed owners and ACLs, one replacement anchor each.

| Function | Before MD5 | Expected after MD5 | ACL MD5 |
|---|---|---|---|
| POS customer summary | 59ca2b7da13fc0ec05e91cae2ff5c00a | 3da66884652ef7c0bf75f3e795741fdd | ac305dd90db09aa4156a72fa12cfde83 |
| Private sale processing | eba3f89a1ef07356c899839f7030b4b7 | d7213e1e0586abac5cde00559017e8fd | dfda960bf9e0be03ea7516906ee58e3b |

## Sequence

1. Review and merge only the backend release PR, with its exact HEAD and base
   verified. POS and Store can deploy the existing frontend, unchanged by this PR.
2. Run **Canonical Supabase Production Migrations** on `main`,
   `release_package=loy_checkout_eligibility_731`, `mode=DRY_RUN`,
   `expected_git_sha=<exact main>`, `expected_versions=20261223050000`.
   Leave apply_confirmation and dry_run_run_id empty. The private overlay
   must report pending and exactly one candidate. If already_applied_verified,
   do not apply. If uncertain, stop.
3. Separately authorized APPLY only: same SHA, version and proof run id, mode
   APPLY and confirmation `APPLY 20261223050000`. The workflow verifies
   repository, workflow path, main branch, exact successful prior DRY_RUN,
   immutable SQL, history and catalog. It independently fetches the entire
   remote inventory and catalog immediately before db push. No repairs,
   fallback raw SQL or extra migrations are allowed. Private history is cleaned.
4. Require final `already_applied_verified`: one ledger row, exact SQL
   sentence-for-sentence, both after-definition fingerprints and unchanged
   ownership/ACL/search_path. If the result is uncertain or the run fails
   after db push, reconcile read-only; never repeat APPLY blindly.
5. Update #731 over new main, verify the migration delta disappears because
   both copies are byte-identical, re-audit the frontend diff and checks,
   and request authorization before merging. Verify POS and Store aliases.
6. Muse QA: use a category-accredited low-margin OTC product, not Margen10-B
   without category. Do not reuse the historical protected attempt.
   No manual financial or inventory changes to recover that attempt.

## Validation

The package uses the established private-overlay protocol with tests for
history drift, wrong project/SHA/version/proof, missing or partial catalog
evidence, changed function source or ACL, and exact post-apply state.
The disposable PostgreSQL runner verifies the before/after catalog, old
customer-summary contract excluding its new additive policy field, and
a valid old-client mixed FIN01 tender on the new backend. Tests use synthetic
records and loopback PostgreSQL only. No production dry run, migration,
deployment or customer data changes are part of preparing this PR.
