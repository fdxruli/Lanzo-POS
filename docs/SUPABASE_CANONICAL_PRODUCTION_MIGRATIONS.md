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
