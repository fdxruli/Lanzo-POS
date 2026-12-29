# OSS.2.3B.1 — CI efficiency and privacy readiness

Status: proposed, not production-approved. BASE beb08ab5b0f21aebc775f8cc241c9cd639d3e1eb.

## Baseline

Nine successful workflows for candidate 0e34fd215b37d48badcabbfc956504c692e5f588 on 2026-11-30 used an estimated 162 Linux job-minutes (rounded per job, not a bill). Actor Runtime 66; Actor Scoped Storage 64; PR127 Global 10; HOTFIX Dexie 10; Financial Checkout 4; FREE Local Authority 3; Customer Messaging 2; PWA 2; Incident Lab 1. Evidence: Actions runs 46529954645, 46529954658, 46529954652, 46529954526, 46529954675, 46529954657, 46529954736, 46529954709, 46529954761. The two Shared Terminal workflows' BASE/CANDIDATE jobs account for 122 minutes. Their evidence and repetitions are not assumed interchangeable.

## Proposed behavior

Six validation workflows only. PR-only cancellation groups isolated by workflow and PR number; manual dispatch and branch pushes use unique run IDs. Three Shared Terminal workflows and PR127 defer expensive comparisons for draft PRs. Focused jobs remain; the comparison gate intentionally fails on drafts with an explanatory summary (NOT release-certified). Skipped checks must not imply approval. Existing path filters preserved; opened, synchronize, reopened, ready_for_review and converted_to_draft trigger the four comparison workflows. Non-draft PRs retain every original suite, repetition, comparator and build. Manual dispatch behavior is retained. PR127 and Actor Runtime pin PR BASE to event SHA rather than a moving branch. HOTFIX Dexie and Customer Messaging gain only PR concurrency. No changes to product code, dependencies, Supabase, production migrations, secrets or deployment settings.

## Acceptance

- Draft smoke: comparison jobs deferred, focused jobs execute, comparison gate explicitly non-success with draft message.
- Ready for review: all applicable comparisons run original tests and evidence; inspect exact BASE/HEAD, conclusions and minutes. Revalidate against current main before merge.
- No removal of test commands; measure equivalent workloads before claiming savings. Draft savings require using drafts for intermediate work; final validation cost is not reduced by deferral.
- Concurrency is best effort: existing always() steps can delay cancellation. No production run targeted.
- main currently lacks verified enforced status checks; never merge without full evidence even if UI permits. Do not merge this PR automatically.
- Private GitHub Free quota and production environment secret availability remain independent blockers. No secret transfer or visibility change authorized. No production migrations or test deployments authorized; ordinary Vercel previews may occur on PR creation.

## Rollback

Close unmerged PR. If merged following approval, revert dedicated CI commit through a reviewed PR, preserving unrelated product changes. No database rollback needed.


## Synchronization after PR #642

Current commercial BASE: c991817144e3d453fc213238ae3d79b38c5b196e. Previous CI candidate 4acb23901208ed4c7fff15a94a12202349e10cae passed all six workflows (runs 46894035422, 46894035592, 46894035434, 46894035444, 46894035437, 46894035371). Those results are historical, not certification of the synchronized candidate. The six CI workflow blobs and report are retained, apart from this report appendix. All changes made to the pharmacy test in current main are preserved; only the four already-reviewed readiness waits are reapplied. The exact same transformation reproduces the previous approved test blob from the original BASE. No product source, migration, dependency or production configuration is altered relative to current main. Revalidate the synchronized HEAD before merge.
