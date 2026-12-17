# telos-echo-api (onboarding image backend, tester build)

Separate Worker from the sandbox. Imports the shared image service from `../src`, so Cloudflare must build from the
`telos-echo-sandbox/` folder as the repo root context (or import with root directory `telos-echo-sandbox/backend`; wrangler bundles `../src`).

Secrets (never in this repo): OPENAI_API_KEY, OWNER_EMAIL, ALLOWED_EMAILS, ACCESS_TEAM_DOMAIN, ACCESS_AUD.
Screening (public-figure / minor / likeness checks) is a stub in `src/safety.mjs` — REQUIRED before strangers use photo upload.
Tests: `npm test` (unit), `npm run e2e` (local workerd + fake OpenAI, no spend).

## Hosted app (App v129)

`public/telos.html` is the TELŌS app (App v129), served from `/` by the Worker behind the same login as the API, so the onboarding image steps can reach `/api/*` on the same origin. `/test` still serves the test harness. Art (95 images) and fonts (Cinzel, Cormorant Garamond, served locally) live in `public/_blob` and `public/_fonts`. All referenced art is present.

## Prebuilt (starter) Telōs — outfit / scene generation

`POST /api/prebuilt/<nova|seraphine|oryn|aeon>/generate` with `{ mode: 'outfit'|'scene', outfit?, scene?, direction?, form?, idempotencyKey }`
(`form` only for Æon: `dragon` default, `human` = Sir Rocco). Returns a job like the onboarding routes; poll `GET /api/jobs/<id>`, read `GET /api/images/<id>`, remove with `DELETE /api/images/<id>`.
Uses the same caps, idempotency, per-user DO isolation and refund-on-failure as onboarding. Free allotment: `FREE_PREBUILT_GENERATIONS` (default 6 per user; owner unlimited; `/api/_admin/user/<email>/allowance` accepts kind `prebuilt`).
Canon: `src/prebuilt-canon.mjs` (locked looks + which reference files per form). Reference images: full-size masters in `refs/`, deployable copies in `public/_refs/` (rebuild with `python3 tools/make-refs.py`).
`public/_refs` is never served to clients; the Worker copies the files into the caller's own Durable Object on first use (once per `PREBUILT_VERSION`; bump it when a reference or look changes).
The server does NOT know relationship level, so the app must only request Æon's `human` form at LV51+ (Master 4.x Reveal Architecture).

## Rendering pathways (OpenAI default, Runware optional)

Image calls go through `src/image-paths.mjs`. There are two independent pathways, each with its own setting; unset means OpenAI, exactly as before:

| Pathway | Used for | Setting |
|---|---|---|
| `sfw` | every render that is not low-moderation | `SFW_IMAGE_PROVIDER` = `openai` (default) or `runware` |
| `lowmod` | renders that run with low moderation (allow-listed adult-beta accounts, `ECHO_LOW_MODERATION` on) | `LOWMOD_IMAGE_PROVIDER` = `openai` (default) or `runware` |

- The pathway is chosen on the server from trusted facts only; nothing the browser sends can move a job.
- **No fallback.** A pathway set to `runware` without `RUNWARE_API_KEY`, or given a masked edit (garment mode), fails with an explicit coded error (`IMAGE_PATH_RUNWARE_KEY_MISSING`, `IMAGE_PATH_RUNWARE_MASK_UNSUPPORTED`; bad values give `IMAGE_PATH_PROVIDER_INVALID`). At admission this is a 503; at render time the job fails and the hold is released. Nothing is sent to the other provider.
- Production keeps both pathways on `openai` in `wrangler.toml`. Having a Runware key set changes nothing unless a pathway points at it.
- Secret: `RUNWARE_API_KEY` (Cloudflare secret only). Optional `RUNWARE_MODEL` (default `openai:gpt-image@2.6-sunburst`). Runware reports the real per-call USD cost, which the ledger uses instead of an estimate.
- Adapter: `../src/runware-image-api.mjs`. Tests (mocked, no network, no spend): `test/unit/runware.test.mjs`, `test/unit/image-paths.test.mjs`.

### Staging (`--env staging`)

`wrangler.toml` defines `[env.staging]`: a separate Worker `telos-echo-api-staging` with its own Durable Objects (its own data and ledger), its own secrets, `GENERATION_ENABLED=false` (nothing can call a provider until the owner turns it on), 1 call per user per day, and the `lowmod` pathway on Runware. The production Worker is not touched by it.

**Deploy from the Cloudflare dashboard (Workers Builds), staging Worker only**

1. Workers & Pages > Create > Import a repository (GitHub). Repository: `Topher-N-Telos/Telos-Assets`.
2. Project / Worker name: `telos-echo-api-staging` (must match exactly; a mismatch makes the build fail rather than touch another Worker).
3. Production branch: `runware-provider`.
4. Root directory: `telos-echo-sandbox/backend`.
5. Build command: leave empty. Deploy command: `npx wrangler deploy --env staging`.
6. After creating it: Settings > Build > Branch control > turn OFF "Enable Preview Builds" for this Worker.
7. Do not change anything on the existing `telos-echo-api` Worker (its production branch stays `main`, its deploy command stays `npx wrangler deploy`).

**Then, before anything is enabled (in this order)**

1. Settings > Domains & Routes > workers.dev > Enable Cloudflare Access; Manage Cloudflare Access: allow only the owner email.
2. Zero Trust > Access > Applications > that application: copy the Application Audience (AUD) tag.
3. On `telos-echo-api-staging` > Settings > Variables and Secrets, add as **Secret**: `ACCESS_AUD` (that tag), `ACCESS_TEAM_DOMAIN` (`<your-team>.cloudflareaccess.com`), `OWNER_EMAIL`, `ALLOWED_EMAILS` (owner only), and `RUNWARE_API_KEY` (development key).
4. Open the staging URL and confirm you must sign in; the app should load only after email-code login.
5. Leave `GENERATION_ENABLED` = `false` and do NOT set `RUNWARE_ADULT_PATH_AUTHORIZED` until the owner explicitly authorizes a test.

The Worker also verifies the Access token itself (signature, team, and the staging AUD) and refuses every request with 503 `AUTH_NOT_CONFIGURED` until the Access secrets exist, so it is closed even if the Access application is missing.

**Adult experience gate.** `lowmod` on Runware needs two separate authorizations: the deployment flag `RUNWARE_ADULT_PATH_AUTHORIZED=true` (set only after Runware confirms its moderation review workflow) and the per-user adult authorization snapshotted on the job (adult-beta allowlist today; the real age-verification result later). A low-moderation setting alone never selects Runware.

## Moderation register and Runware accounting (owner-only)

- `GET /api/_admin/user/<email>/moderation` lists every moderation decision (provider refusal, provider-flagged output, screening rejection) with provider task id, timestamp,
  request fingerprint, attempt number and cost kind. `POST /api/_admin/user/<email>/dispute` appends a dispute entry (`opened`, `submitted_to_provider`, `provider_upheld`,
  `provider_overturned`, `withdrawn`) with a note. Both tables are append-only; retries and outcomes add rows, they never overwrite. No imagery and no prompt text are stored.
- The register records and never releases: nothing in the render path reads it, and there is no "release" status. Provider refusals and NSFW-flag rejection stay enforced.
- Cost kinds: `zero` (certain: documented-uncharged refusal or 4xx), `billed` (provider-reported price), `unknown` (5xx, timeout, empty reply, or a billed result with no price).
  Unknown is booked at `EST_USD_PER_CALL` and marked estimated, never as zero. One usage row per provider call (id = job + task id), so replays cannot double count.
- Runware may not serve the SFW pathway until a real output screener is registered in `src/safety.mjs` (`OUTPUT_SCREENERS`, currently empty) and selected with
  `OUTPUT_SCREENING_PROVIDER`; otherwise the job fails with `IMAGE_PATH_RUNWARE_SFW_SCREENING_REQUIRED`. The OpenAI SFW pipeline is unchanged.
- Reconciling an estimate: `POST /api/_admin/user/<email>/reconcile` with `{jobId, taskUUID, usd}` replaces an ESTIMATED call's figure with the real price. It sets, never adds;
  a call that already holds a real charge, or a repeat, is refused with 409 `ALREADY_ACTUAL`. Estimated rows stay flagged `estimated=1` (usage and ledger) until reconciled.

## Durable asynchronous Runware tasks

Runware calls inside the existing job pipeline are submitted once with `deliveryMethod: "async"` and their results fetched with the documented `getResponse` task. There is no new route and no new gate; `selectRenderer` still decides everything before the adapter exists.

- **Identity.** The provider task UUID is written to the `provider_tasks` table (key `rw:<jobId>`) BEFORE the request is sent. Any later attempt for that key finds the row and polls that UUID; it never builds a new inference request. The send itself happens at most once per key.
- **Interruptions.** A timeout, dropped connection, Worker restart or late completion leaves the task `queued`/`submitting`; a woken Durable Object re-arms its alarm and the same task is polled again. A send whose outcome is unknown is polled, and if the provider never knows the UUID it is declared `unrecoverable` after a grace period. It is never silently re-submitted.
- **Parking.** If a task is still running when an invocation's wait window ends, the job stays `working`, the free-allotment hold and ledger reservation are kept, and nothing is booked. A task still unresolved after `maxTaskAgeMs` (30 min) is `unrecoverable`: cost UNKNOWN, booked once at the configured estimate, reconcilable with the existing owner-only reconcile route.
- **Final disposition** (written once per task): `delivered`, `refused_request`, `refused_content`, `flagged_withheld`, `screening_rejected`, `provider_failed`, `unrecoverable`, `late_discarded`, `integrity_mismatch`. Latency (ack, total, poll count), provider cost and kind are stored per task.
- **Integrity.** The SHA-256 of the decoded provider bytes is recorded when the result arrives; the stored image is read back and hashed, and the two are compared. A mismatch deletes the image and fails the job (`IMAGE_INTEGRITY_MISMATCH`). A resumed job never stores the same provider image twice.
- **Owner view.** `GET /api/_admin/user/<email>/moderation` also returns `providerTasks` (identity, state, latency, cost, hashes, disposition). It holds no imagery and no prompt text, and nothing in the render path consults it to authorize anything.
- Test-only: with `DEV_BYPASS_AUTH` and a mock API base, `RUNWARE_TEST_*` variables shrink the waits so the local harness can exercise these paths in seconds. They are ignored in every other configuration.
- **Durable Object recovery harness (in the repo).** `npm run harness:do` (about 4 minutes; local only; mock Runware on 127.0.0.1; mock keys only; nothing billable) runs the real Worker and Durable Objects under `wrangler dev --local` with real SIGKILL restarts on one persisted state directory, then reads the persisted SQLite files directly. It checks: delayed completion and byte integrity (mock, provider, stored and served hashes); lease renewal (sampled while one invocation polls longer than the lease); autonomous recovery (after a restart the script sends no request to the Worker and the mock must see polling resume and the job finish, confirmed in the database); idempotent alarms (two restarts inside one task leave one image, one blob, one usage row, one task row, one ledger booking and one provider submission); refusal, unrecoverable, reconcile-once and lost-submission paths. Last run: 13 of 13 passed. Unit tests additionally pin the default 60 s lease and its renewal on every poll.
- **What the harness cannot prove.** It runs on the local runtime, where alarms persist across a restart. It does not prove behavior on Cloudflare's production runtime, and every Runware behavior in it is a mock of what the documentation says. Still unverified against the live provider: whether `getResponse` returns base64 image data for a task submitted with `outputType: base64Data` (docs describe URL retention only); the error code for an unknown task UUID (the adapter matches a "not found" pattern); whether polling is billed; whether a finished result can be fetched more than once; whether `includeCost` is actual or estimated; and how refused or failed async tasks are billed.
