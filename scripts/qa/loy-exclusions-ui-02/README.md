# LOY-EXCLUSIONS-UI-02 browser QA

This runner mounts the real `PharmacyWalletSettings` and lazy `LoyaltyExclusionManager` modules in Chromium. Only the policy repository and catalog service are replaced with deterministic, explicitly synthetic modules in this directory. It does not call Supabase, use customer data, or perform an economic transaction.

Run from the repository root:

```sh
LOY_EXCLUSIONS_UI_QA_OUTPUT=/workspace/loy-exclusions-ui-02-evidence \
  node scripts/qa/loy-exclusions-ui-02/browser.mjs
```

The runtime needs Playwright and Chromium. Override their locations with `LOY_EXCLUSIONS_UI_QA_PLAYWRIGHT` and `LOY_EXCLUSIONS_UI_QA_CHROMIUM`. The runner tests the requested 360×640, 390×844, 768×1024 and 1280×720 viewports, modal scrolling and focus restoration, page/filter flows, errors, pagination, draft changes, and a confirmed versioned save. It writes a JSON result and screenshots to the output directory.

The simulated response validates client behavior and layout only. It is not evidence that a Farmacia PRO tenant or actor can call deployed Cloud RPCs.

The captured Chromium run is retained in `evidence/`: `evidence.json` records the viewport/flow results and the PNG files show the settings form and selector at each requested size, plus the small-screen scroll and populated desktop states. Re-run the command above to regenerate the evidence from the current checkout.
