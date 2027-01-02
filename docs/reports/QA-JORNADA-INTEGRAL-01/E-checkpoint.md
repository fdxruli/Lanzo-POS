# BOT-READ-INTENT-01 checkpoint

- Base: `7d6f1fe7e4bc52fe10f49740998e639daee6167a`, verified against `origin/main` at start.
- Scope: D07. No Bot navigation writes, configuration changes, licensing changes or production operations.
- RED reproduced six cases where a cash-history question or explicit write negation was classified as a cash movement. The effective `detectIntent` entrypoint now gives semantic read requests and negated write requests priority, then preserves positive close and movement requests.
- GREEN: 113 Bot tests passed, including natural-language read variants, the original QA wording, ambiguous cash terms and positive write controls. ESLint and `git diff --check` passed on the changed files.
- The integration branch passed 16 focused suites and 496 tests across the five blocks. Chromium real passed production boot and offline shell/receipt assets. The Draft PR Chromium workflow also passed; Bot intent wording remains covered by the 113 focused Bot tests rather than an authenticated license UI.
- No production data, authorization guard or underlying cash writer was changed.
