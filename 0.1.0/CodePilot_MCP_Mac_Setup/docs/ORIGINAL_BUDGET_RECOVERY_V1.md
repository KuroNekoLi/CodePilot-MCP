# Phase 6 - Original TTS Budget Governance and Recovery

## Scope and defaults
- Coordinator-wide original-content-v1 Gemini 3.8 Flash TTS budget only.
- Default NT$100 per Asia/Taipei calendar month; persisted in SQLite, not an environment variable.
- Accounting is integer TWD cents, rounded upward. Default conservative accounting exchange rate: NT$36/USD (fxMilli=36000), not a live exchange quote.
- Use gross non-promotional rates USD 1 per million text input tokens and USD 18 per million output tokens. Reserve against documented input/output maximum 8192/16384 tokens (NT$10.92 at default exchange rate). Discounts and credits are intentionally not assumed.
- Sources checked 2026-12-15: https://cloud.google.com/model-garden/pricing and https://docs.cloud.google.com/gemini/platform/models/gemini/3-8-flash-tts .
- This limits the estimated expense authorized by this Coordinator, not the entire Google Cloud invoice. Other API callers, tax, FX, tariff changes and provider anomalies are outside this estimate. Review the pricing/model limits before changing models. No external billing configuration is changed.

## Admin contract
All routes use the existing Coordinator admin authentication.
- GET /api/v1/admin/original-budget: policy revision, monthly limit, estimated settled, reserved, carried reserves, available, next reservation, generation admission.
- PUT /api/v1/admin/original-budget: update using optimistic concurrency. Example: {"expectedRevision":1,"monthlyLimitCents":10000}. Optional fxMilli changes the conversion assumption for future reservations only. Read current revision first. Set monthlyLimitCents=0 to pause new paid calls; raise it to resume. No restart required.
- GET /api/v1/admin/original-budget/entries: latest 200 generation ledger rows.
- POST /api/v1/admin/original-budget/entries/{jobId}/reconcile: {"confirmedCostCents":0,"evidence":"Verified provider billing evidence ..."}; only after the call is no longer leased and the charge is independently reconciled. A zero amount is valid only with actual evidence of no charge. Never use reconciliation to authorize a repeat request.

## Transaction and recovery contract
- One-shot generation grant and reservation commit in the same immediate SQLite transaction. No provider call before grant.
- Insufficient balance blocks admission; the job remains available once the budget allows it. Existing non-paid stages and other workflows continue.
- Raw audio is registered by hash and linked to the script. Capture records immutable provider usage and settles reservation in a transaction, before normalization. A new worker with a valid lease can resume normalization from the captured artifact without calling the provider again.
- Completed generation is recovered from the existing artifacts. Re-check the hash and media format, then continue receipt/checkpoint processing.
- If provider response/capture is missing, keep the reservation and hold the job for reconciliation. Do not repeat generation. Unresolved reservations carry into the next month. Administrative reconciliation cannot reset the one-shot grant.
- Policy changes do not rewrite earlier charges or reservations. Legacy generation rows are backfilled once. The billing period is attributed to the grant timestamp.
- Candidate branch only: native/publication admission and production activation remain separate gates.

## Verification
- Local Windows: TypeScript coordinator tests, coordinator build, publisher build.
- Regression: 144/144 passing, including budget arithmetic, two database connections, dynamic zero budget, stale revision, carry-forward, legacy migration, captured audio recovery across leases, and no duplicate provider call.
- Provider in tests is a fixture; no additional paid TTS API requests or production Firebase writes.
- GitHub Actions coordinator test suite includes original-budget.test.js.
