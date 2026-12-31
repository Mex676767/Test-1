# Customer Approaching widget — handover runbook

## Bonus auto-ticket disablement — 10 November 2026 (Malaysia)

User decision: disable only automatic bonus tickets while a replacement bonus ticket system is still under discussion. Do not re-enable or implement a replacement without explicit user requirements.

- This release sets `AUTO_TICKET_LIVE = false` for both live use and admin preview. Top 10 P&L, LTV, Grace Period, Risk Player, Halloween and Telegram RM28 claims no longer open the proof/ticket popup or create tickets. Claim undo no longer automatically voids old tickets; historical ticket records/references are preserved.
- Normal eligibility checks, bonus amounts, activation, claiming, Lark writes, Action log notes, and standalone/manual Tickets remain unchanged. Do not disable `ESCALATION_TICKET_ENABLED` or remove the shared ticket endpoints. Dormant auto-ticket code is retained to keep this change narrow.
- Prepared in advance for a scheduled merge at **00:05 Asia/Kuala_Lumpur on 10 November 2026**. The change takes effect only after this branch is merged and Cloudflare Pages deploys it; the planned time is not proof of deployment. Do not merge early.
- Client release/cache version: `20261110-1`. Already-open widgets must use the new-version refresh button (or reload) to pick up the disabled feature. No Durable Object deployment is needed.


Not served to the public: the Pages middleware answers 404 for every root `*.md` file. Variable **names** only below; never put values in the repo.

## 1. What runs where

| Piece | Where | Notes |
|---|---|---|
| Widget (index.html, app.js, style.css, deployment-refresh.js, blast/, vendor/, knowledge/) | Cloudflare Pages project **test-1**, https://test-1-7wp.pages.dev | Auto-deploys every push to GitHub `Mex676767/Test-1` branch `main`. Output directory = repo root. |
| Backend endpoints | `functions/*.js` (Pages Functions) | One file per route; each exports `onRequest = adapt(handler)`. `_middleware.js` runs first. |
| Shared Lark queue | Worker **rtn-lark-rate-queue**, Durable Object `MyDurableObject`, bound to Pages as `LARK_SEARCH_QUEUE` | Source: `claude-lookup-review/worker-v2-deploy/src/index.ts`. Deployed by hand with wrangler. |
| Data | Lark Bitable base (`LARK_BASE_APP_TOKEN`), table `Customer Approaching` + bonus source tables | |
| Tickets | external ticket API (`TICKETS_*`) | |
| LiveChat | OAuth app(s) (`LIVECHAT_CLIENT_ID*`, `LIVECHAT_PAT*`) | Widget loads inside a LiveChat Agent App iframe. |

Request path for a lookup: widget → `/lark-search` → (Lark client in `functions/_lib/lark.js`) → Durable Object gate (FIFO, 250 ms start gap, 3 concurrent, merges searches, batches creates) → Lark.

## 2. Environment variables (names only)

Set in Cloudflare → Pages → test-1 → Settings → Variables and Secrets (Production). A change only takes effect on a **new deployment** (Retry deployment).

- Lark: `LARK_APP_ID`, `LARK_APP_SECRET`, `LARK_BASE_APP_TOKEN`, `LARK_TABLE_CUSTOMER_APPROACHING`, `LARK_TABLE_PNL`, `LARK_TABLE_REDEEM_CODE`, `LARK_TABLE_GRACE_PERIOD`, `LARK_TABLE_TOP_PNL_NIGHT`, `LARK_TABLE_LTV_DAY`, `LARK_TABLE_RISK_PLAYER`, `LARK_TABLE_SPECIAL_RELOAD`, `LARK_TABLE_VIP_BOOSTER`, `LARK_TABLE_TELEGRAM28`, `LARK_TABLE_MOONCAKE`, `LARK_TABLE_VS96_FEEDBACK`, `LARK_TABLE_CHRISTMAS` (Christmas Bonus, works like Redeem Code, inquiry "Christmas Promotion"; unset = bonus off), `LARK_TABLE_BONUS_CONFIG`, `LARK_TABLE_LEARNING_GROUP` (Knowledge guides; unset = the page uses the bundled `knowledge/knowledge.json`), `LARK_ESCALATION_BASE_TOKEN`, `LARK_ESCALATION_TABLE`
- Needs attention list (`/lark-stale-records`), user decision 25 Dec 2026: an empty Customer Approaching row stays listed until the agent fills it in, also when the chat has another recorded case; opening the ended chat brings up the empty row. **Remove deletes the row from Lark** (only the agent's own, empty, no bonus given), whatever its age. The 90 days apply to the daily cleanup.
- Game Tips (Knowledge tab, `knowledge/game-tips.js`): built-in games, tips and icons in `knowledge/game-tips/`; games and provider names added by the admin are in KV `UNKNOWN_TICKS` key `gametips:config` (via `/game-tips`). Tips only, no payout or player figures (13 Dec 2026). Live for agents since 13 Dec 2026 (`GAME_TIPS_LIVE = true`, release `20261213-1`); set it to false to hide it again (bump `widget-release.json`).
- LiveChat: `LIVECHAT_PAT`, `LIVECHAT_PAT_2`, `LIVECHAT_CLIENT_ID`, `LIVECHAT_CLIENT_ID2` (alias `LIVECHAT_CLIENT_ID_2`), `LIVECHAT_REDIRECT_URI`
- Tickets: `TICKETS_API_BASE_URL`, `TICKETS_API_KEY`, `TICKETS_MARKET_ID`, `TICKETS_TO_DEPARTMENT_ID`. Optional, off until set: `TICKETS_AUTHOR_ID_FIELD` / `TICKETS_AUTHOR_EMAIL_FIELD` (ticket field keys that receive the raising agent's LiveChat id and email; once either is set, a ticket without a valid LiveChat login is refused), `TICKETS_IMAGE_LINKS_FIELD` (field that gets the image links, default `remarks`), `TICKET_IMAGES_PUBLIC_URL` (public address of the image bucket; unset = links point at `/ticket-image` on this site), `TICKETS_EXPORT_AS` (email of the ticket account `/qa-export` reads tickets as; unset = no ticket list for SentryAI, see SENTRYAI_READY.md). `TICKETS_ON_BEHALF_OF` (`1` = raise each ticket as the signed-in agent via the ticket API's `onBehalfOf`; the key's role needs `api-keys:act-on-behalf`; falls back to the key owner when refused). See TICKET_INTEGRATION.md.
- `LIVECHAT_AGENTS_KEY` — enables `GET /livechat-agents` (every LiveChat agent of both accounts; header `x-agents-key: <value>`). Unset = the endpoint returns 404.
- Queue behaviour flags:
  - `LARK_QUEUE_PROTOCOL=v2` — use the v2 long-poll protocol (required; currently set).
  - `LARK_BATCH_CREATE=1` — coalesce row creates into Lark `batch_create` (needs `LARK_QUEUE_PROTOCOL=v2` and a Durable Object that has `createBatch`). Remove the variable to go back to single creates.
  - `LARK_QUEUE_NAME` / `LARK_QUEUE_LOCATION_HINT` — OPTIONAL, unset today: name of the queue object (default `lark-api-global`) and the region to create a NEW object in (`apac` etc.). Only for moving the queue closer to Lark, see section 13. Remove them to go back.
  - `QUEUE_STATS_KEY` — enables `GET /queue-stats` (header `x-stats-key: <value>`). Unset = the endpoint returns 404.
- Bindings (not variables): `LARK_SEARCH_QUEUE` → Durable Object `MyDurableObject` of worker `rtn-lark-rate-queue`; `TICKET_IMAGES` → the R2 bucket for ticket images (optional: without it images are attached to the ticket as before).

- PG maintenance banner, Tier V glow, quick PG ticket (`pg-features.js`, `functions/pg-maintenance*.js`): KV `UNKNOWN_TICKS` key `pgm:state` (switches and the maintenance that is ON, no expiry; deleting it turns everything OFF) and `pgm:ended:…` (history, 90 days) and `pgm:log:…` (toggle log: every ON, OFF, edit and switch change, 90 days). One general maintenance at a time, no PG name (owner decision, 27 December 2026). All three were turned ON for agents on 27 December 2026 and the Go live section was then removed from the admin page (owner decision); their state is still in `pgm:state`, and `/pg-maintenance-admin` still takes `{action:"switch", feature, on, rev}` with a LiveChat login. New storage (another site, or a deleted key) starts with all three OFF. Optional variable `MAINTENANCE_SOURCE`: `manual` (default); `console` is reserved for the VVIP Console and falls back to manual with a warning in the log.
- Admin page changes to these features need a LiveChat login, checked by the server; any agent's login of our two accounts is accepted (owner decision). Requests with the header `x-test-mode` ("Test new features") are refused by every address except `/feature-test` (`functions/_lib/adapt.js`).
- Maintenance tracking (`functions/_lib/maintenance-tracking.js`): `LARK_TABLE_MAINTENANCE_TRACKING` (same base; unset = off). One row per ticket, only when the inquiry contains "maintenance" AND a ticket was created (owner decision, 27 December 2026). Columns: Username/UID, Brand, Tier, Agent Name (who raised the ticket; the admin page offers to fill in rows without one from Customer Approaching, `{action:"fill-agents"}`), Query Type (the ticket's), Ticket ID, Date Created (Lark fills it in), Chat Link, Follow Up Detail. The Customer Approaching row is written as always. Each finished "Follow up with customer", on any ticket, adds a line to `Follow Up Detail` in Customer Approaching and in the tracking row when there is one; ordinary ticket comments do not. These writes run beside the agent's request (`waitUntil`), with one retry; a failure is only in the log ("Maintenance tracking not saved", "Follow Up Detail not saved"). KV `mtrack:<ticket>` remembers the row, 90 days. The daily cleanup does not delete rows of the tracking table. The admin page's PG Maintenance section says whether the table and its columns were found.

## 3. Deploying

**Widget / Functions:** merge to `main` and push. Cloudflare builds automatically. Check the Deployments tab shows the new commit as Production/Success. Never push a client file change without bumping its `?v=` in `index.html` / `blast/index.html` (scripts are `no-cache, must-revalidate`, but the bump is the safety net).

**Durable Object (by hand, from your own terminal — it needs your Cloudflare login):**

```bash
cd claude-lookup-review/worker-v2-deploy
npx wrangler deploy
```

**Deploy the Durable Object only when agents are quiet (off-peak).** A deploy restarts the object: for a moment every call to it fails ("Durable Object reset because its code was updated"), its in-memory state (queue, create memory, caches, stats) is lost, and lookups running at that instant can fail. On 2026-10-07 a deploy during working hours left two lookups with every source unavailable and two `caseRowError`s before anyone had tested anything. The Pages side now repeats most calls once after 300-500 ms (see section 12), which covers the gap of a normal restart, but the safest rule is: before `npx wrangler deploy`, look at `/queue-stats` `perMinute` (`totalStarts`, `isolates`) for the last few minutes and deploy only when they are near zero; deploy again to change nothing is also a restart.

**Rollback the Durable Object:**

```bash
npx wrangler deployments list --name rtn-lark-rate-queue
npx wrangler rollback <version-id> --name rtn-lark-rate-queue
```

Durable Object versions (newest first). **Current: `8a335abd-3cca-49e5-b548-4a2c4de4c9a1`. Rollback target: `ad9ff18c-8d49-4b00-ad09-aae0e228a110`** (same behaviour, without the throttle log fields / `limitedByLabel` / `limitedByCode` / `totalStarts`; the Pages code works with either). The older target before the token lane is `72f10be6-fef0-4537-959e-dd679e371635` (everything before the token lane; the Pages code tolerates it, and `LARK_BATCH_UPDATE` must be removed from Pages before rolling back to it, because only the newer DO splits batches by error code). The older target `387762b5-9d62-4d01-aa31-152907030586` is items A–D (`GATE_CONCURRENCY` was 3 then and the gate variables were set in the dashboard, not the file):
- `8a335abd-3cca-49e5-b548-4a2c4de4c9a1` — deployed after merge `e3b15d1`: throttle visibility (the `Lark rate limit` log line now has the call label, Lark code, HTTP status, Retry-After, `x-ogw-ratelimit-*` headers, table id and the new gap; stats `limitedByLabel`, `limitedByCode`, per-minute `totalStarts`, `limitedSearch` / `limitedWrite` / `limitedOther`) and the corrected file header comment. No pace, token-lane or batch_update change. See section 12.
- `ad9ff18c-8d49-4b00-ad09-aae0e228a110` — deployed after the 2026-10-07 merges (`8152500`/`52ce995` token lane, `fb76249` batch_update record-level split): token lane (`TOKEN_CONCURRENCY`=4 / `TOKEN_GAP_MS`=50 from `wrangler.jsonc`), per-minute search/update p95, token starts and isolates, and `updateBatch` that splits ONLY on record-level Lark codes (whole-call errors go to every caller). One intermediate DO version with only the token lane was deployed earlier the same day; its id was not recorded. `LARK_BATCH_UPDATE` was still off when this was written.
- `72f10be6-fef0-4537-959e-dd679e371635` — review follow-ups (ownership only from the agent's own row, same-record write ordering, Pages counter reports, per-minute history, `updateBatch` for the OFF-by-default batch_update, gate vars `GATE_CONCURRENCY`=4 / `GATE_START_GAP_MS`=250 from `wrangler.jsonc`). Deployed.
- `387762b5-9d62-4d01-aa31-152907030586` — items A–D (request-age ordering, `larkCall`/`cachedCall`, labels).
- `2b76c017-f4f7-46e3-ada3-fde4139c21ca` — steps 0–3 (diagnostics, identical-create sharing, client_token + one retry).
- `b8491272-767a-472a-8835-ff5bbd00179c` — first version with `createBatch`.
- `d357b841-4199-409e-acd2-659a6dd2faa3` — before `createBatch` (keep `LARK_BATCH_CREATE` off if you roll back to it).
Rolling back to `387762b5…` also removes the gate variables from the Worker (they came from the file), so the code defaults (concurrency 3, gap 250 ms) apply until you set them again.

**Rollback the widget:** Cloudflare → test-1 → Deployments → pick an older Success deployment → Rollback; or `git revert` the commit and push.

## 4. Tests and CI

```bash
node --test functions/*.test.js tests/*.test.mjs
node --no-warnings --test claude-lookup-review/proposal/worker-v2/gate.test.mjs
```

GitHub Actions (`.github/workflows/ci.yml`) runs both on every push and pull request, then a third step, `node scripts/runtime-smoke.mjs`: it starts the Functions in the real Workers runtime (`wrangler pages dev`, wrangler 3.114.17 = what Cloudflare's Pages build used, `nodejs_compat` on) and calls `/hello` plus a hidden path. It exists because Node accepts things Cloudflare refuses to publish; the first token-lane build failed that way ("Disallowed operation called within global scope", a `crypto.randomUUID()` at module top level). The smoke step makes no Lark, LiveChat or ticket call and needs no secrets. `functions/global-scope.test.js` is the fast Node-side version of the same guard. Tests use fakes only — they never call Lark, LiveChat or the ticket API. Simulator for the queue under load: `claude-lookup-review/proposal/sim/`.

Load test: `node scripts/stress-lookup.mjs --base <staging url> --agents 100 [--users players.txt] [--rounds 3]` sends N simultaneous read-only (`preview`) lookups and prints p50/p95/max. It refuses the production host (and `--write`, which creates rows, is only for a staging copy with its own Lark base). **Stop guard** (`scripts/stress-guard.mjs`): with the queue's stats key in the environment (`QUEUE_STATS_KEY`, or the variable named by `--stats-key-env`; the value is never printed) it takes a `/queue-stats` snapshot before and after every round and (a) refuses to start a round unless `gapMs` equals the base gap (`--base-gap-ms`, default 250) and the queue is idle, i.e. it is not still backed off from an earlier throttle; (b) stops after a round with more than `--max-non-200` (default 2) non-200 answers, or if `limited` / `retries429` / `tokenLimited` went up or `gapMs` rose, prints the snapshots and exits non-zero. Against production the key is required (`--no-queue-guard` keeps only the HTTP check). It needs a staging Pages project + separate Lark base to be fully realistic; the in-repo simulator covers the queue logic without Lark.

## 5. Watching it

- Cloudflare → Pages → test-1 → Functions → real-time logs. Look for: `Lark rate limit`, `Lark queue fail-open`, `Case row not saved`, `Lark lookup source unavailable`, `Lark queue has no createBatch`.
- Queue numbers: `curl -H "x-stats-key: <QUEUE_STATS_KEY>" https://test-1-7wp.pages.dev/queue-stats`. Fields to read: `limited` and `retries429` (Lark throttling; should stay ~0), `queueWaitP50` / `queueWaitMax` (ms), `meanBatch`, `peakStartsPerSec`, `createBatches` / `createdInBatches`, `createMismatches` and `orphanFallbacks` (must stay 0), `peakQueue`, `gapMs` (the gate's current gap; it rises after a 429).
- Worker logs: Cloudflare → Workers → rtn-lark-rate-queue → Logs (observability is enabled).
- Diagnostics added to `getStats()` (all in ms): `permits.<token|read|write>.wait` (permit requested → granted) and `.hold` (granted → released), each with `n/p50/p95/max`; `lark.<search|batchCreate|create|other>` = latency of each kind of upstream call. If `wait` is large and `hold` is small, the gate pace is the limit; if `hold`/`lark` are large, Lark itself is slow. New counters: `createMemoryHits`, `createSharedInflight`, `writeRetries`.
- Items A–D (request-age ordering, calls run inside the queue, ownership via merged search, shared cached reads): `getStats()` also has `labels` (permit/call counts by purpose: token, fields, list, record-get, update, delete, create, search, other), `lark.<get|update|delete|list|fields|…>` latency, and `cacheHits` / `cacheShared` / `cacheStaleServed` / `cacheEntries` / `larkCalls`. Pages side counters (`larkClientStats`): `queueCallFallbacks` (the queue lacked larkCall/cachedCall and the old permit path was used) and `ownershipFallbacks` (the merged ownership search missed and the single-record GET decided).
- Follow-up (review of A–D): `getStats()` also has `startedAt` / `uptimeSec` (this queue instance), `pagesCounters` (what Pages reports fire-and-forget: `queueCallFallback`, `ownershipFallback:<noUsername|noAgent|missing|blankOwner|otherOwner|searchError>`, `failOpen`, `caseRowError`, `lookupWarning:<source>`, `lookupHardDeadline`, `noRequestStart`), `writesSuperseded` (a newer queued write for the same record replaced an older queued one) and `perMinute` (last 24 h, columnar: `minutes` = epoch minutes, `starts`, `limited`, `waitP95` ms, `peakQueue`; idle minutes are not stored).
- Ownership rule: a submit is allowed from the merged search ONLY when the search shows this agent as the row's owner; a blank owner, another owner, a missing row, a failed search or an old widget (no username) are decided by the single-record GET (counted by reason).
- Batch updates (`LARK_BATCH_UPDATE=1` on Pages, OFF by default; needs `LARK_QUEUE_PROTOCOL=v2` and a queue with `updateBatch`): submits' updates share Lark's `batch_update`. What Lark documents and what it does not: `claude-lookup-review/LARK_BATCH_UPDATE_NOTES.md`. Watch `updateBatches`, `updatedInBatches`, `updateSplits`, `updateMismatches`, `lark.batchUpdate`. Off = single PUTs run inside the queue.
- Requires the Pages `nodejs_compat` compatibility flag (already set on production): request start times use `AsyncLocalStorage`.
- Worker variables (rtn-lark-rate-queue): `GATE_WRITE_TIMEOUT_MS` (default 15000, creates/writes), `CREATE_MEMORY_MS` (default 120000; identical creates with a chat link share one row; 0 = off), `TOKEN_CONCURRENCY` (default 4) and `TOKEN_GAP_MS` (default 50): the token lane, see section 10. The gate and token variables are set from `wrangler.jsonc`.
- Per-minute columns added: `searchP95`, `updateP95` (ms, upstream Lark latency), `tokenStarts` (token-lane starts; NOT counted in `starts`) and `isolates` (distinct Pages isolates that reported that minute; each isolate sends a random id with its counter reports and at most one idle heartbeat per 5 s). `getStats()` also has `tokenLane` (concurrency, gapMs, active, queued) and `tokenLimited`.

**"The Console disconnects":** ask which button the agent sees. **Try again** ("Couldn't check your login") = LiveChat, Lark or the internet failed four times in a row; the login is still saved, and the reasons are under Settings → Diagnostics. **Reconnect LiveChat** in a chat = LiveChat refused the login or cannot tell who the agent is (a busy LiveChat no longer asks for this). **Connect LiveChat** = there is no login any more: it ended, was refused, or all incognito windows were closed.

## 6. Raising the gate pace (only with evidence)

Default is a 250 ms gap and 3 concurrent. Ramp 200 → 150 → 125 → 100 ms only after a full peak day at each step with `/queue-stats` showing no 429s (`limited` and `retries429` flat) and `queueWaitP50` low. Any 429 burst: go back one step (the gate also slows itself down after a 429). The pace comes from the Worker variables `GATE_START_GAP_MS` (code default 250) and `GATE_CONCURRENCY` (code default 3) on the **rtn-lark-rate-queue** worker, not on Pages; `GATE_LONGPOLL_MS` is the long-poll window.

**The repo is the source of truth for the pace.** The two values are in `claude-lookup-review/worker-v2-deploy/wrangler.jsonc` under `"vars"` (currently `GATE_CONCURRENCY` "4", `GATE_START_GAP_MS` "250"). Change the pace by editing that file and running `npx wrangler deploy`, or change it in the dashboard AND edit the file to match: a later `wrangler deploy` replaces the Worker's variables with the ones in the file, so a dashboard-only change would be silently undone. `keep_vars` is deliberately not used. Only non-secret numbers belong in that file.

## 7. Batched creates (`LARK_BATCH_CREATE`)

Lark does not document the order or atomicity of `batch_create`, so the Durable Object matches created rows back to callers by content and **fails closed** (the lookup shows "Case row not saved — press Look Up again") on any mismatch. After enabling, check: every chat has its own row with the right Username/Brand/Agent/link; no blank duplicate twins; `createMismatches` = 0. To turn it off: delete the variable and Retry deployment.

## 8. Known limits and open items

- **No authentication on any endpoint** (decision pending). The middleware only hides non-widget files; the API is reachable by anyone who knows the URL. Options discussed: LiveChat OAuth-token check in `_middleware.js` (log-only phase first), Cloudflare Access for admin pages, require a custom header on writes, WAF rate limits.
- Real Lark behaviour still to confirm in production: HTTP status for TooManyRequest (code 1254290), write quotas, `is` operator case sensitivity.
- The update notice baseline is the first `/widget-version` answer after load; a deploy landing in those few seconds is announced one deploy late. Harmless.
- `/release.json` is served from an old direct-upload deployment (not in git) and is unused unless a page carries a `widget-release` meta tag (only `scripts/deploy.ps1` releases do).
- Repo files are mixed CRLF/LF; edits to `app.js` should preserve each line's ending.
- Hidden from the public site: `/claude-lookup-review`, `/tests`, `/scripts`, `/mockups`, `/output`, `/functions`, root `*.md|ps1|zip|log`, any root dot-path. A test fails if a new top-level path is committed without being classified.

## 9. Map of the code

- `app.js` — whole widget UI/state; `style.css`; `deployment-refresh.js` (update notice only; ⟳ Refresh does the reload).
- `blast/` — bulk-send UI embedded as an iframe (`popup.js`, `web-adapter.js` journal/checkpoint sends; never resend on unconfirmed delivery). Up to 20,000 rows: at today's pace at least 6.7 hours with one message each, 10 hours with three, 13.3 hours with three and an image; the widget must stay open. Server requests: one per chat plus about one per 100 to 170 chats for the history (free plan: 100,000 requests and 1,000 KV writes a day for the whole account).
- `functions/lark-search.js` — the lookup; time budgets near the top (first pass 22 s, retry ≤14 s, total ≈36 s; widget aborts at 45 s).
- `functions/_lib/lark.js` — Lark client, paging, rate-limit handling, queue calls.
- `functions/_middleware.js`, `_routes.json`, `_headers` — hiding, routing, caching.
- `functions/widget-version.js` — release id used by the update notice: a hash of `widget-release.json` (bumped by hand, only for changes agents can see) and the Blast files. `app.js`, `style.css` and `index.html` are deliberately not hashed. `functions/queue-stats.js` — queue metrics.

## 10. Lark access tokens: the token lane and invalid-token handling

**Token lane.** Fetching Lark's tenant token (one per Pages isolate, cached for ~2 h) goes through the queue as a `token` permit. Token permits have their OWN limiter in the Durable Object (`TOKEN_CONCURRENCY` 4 at a time, `TOKEN_GAP_MS` 50 ms apart) and take no slot, start gap or priority from the read/write gate. A wave of cold isolates after a deploy therefore cannot delay lookups or submits; it only delays the isolates that are waiting for their own token (about 2.5 s for 30 isolates in the simulator). Watch `tokenLane`, `permits.token` and `perMinute.tokenStarts` / `isolates` in `/queue-stats`.

**Invalid-token handling.** Lark's generic error codes for access tokens (table at https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code , same page in the Lark docs: https://open.larksuite.com/document/server-docs/api-call-guide/generic-error-code ; how to fix 99991663: https://open.feishu.cn/document/faq/trouble-shooting/how-to-fix-99991663-error). What the code does with each:

| Code | Lark's message | Meaning | What the app does |
|---|---|---|---|
| **99991663** | Invalid access token for authorization | the tenant_access_token expired or is wrong | **drops the cached token, fetches a new one, retries the call ONCE** (counted `tokenRefreshRetry`); a second invalid reply is returned as the error, no loop |
| 99991661 | Need a token | no Authorization header | a bug in the request: **no retry**, counted `authBug:99991661` |
| 99991664 | invalid app token | malformed app_access_token | bug: no retry, counted `authBug:99991664` |
| 99991665 | invalid tenant code | malformed tenant_access_token | bug: no retry, counted `authBug:99991665` |
| 99991671 | Invalid token: must start with t-/u- | token format wrong | bug: no retry, counted `authBug:99991671` |
| 99991668, 99991677, 99991679 | user_access_token problems | not used by this app | not handled |
| 99991672 / 99991673 | missing scope / unauthorized app | app configuration | not retried |

Who retries: Pages retries its own calls; for calls the queue runs (record get/update/delete, shared reads) the queue returns Lark's error and Pages repeats the whole call with the new token. The token / Authorization value never appears in stats, labels, logs or error text (`scrubSecrets` removes anything shaped like one). The doc page for 99991663 does not state the token's lifetime; the app uses the `expire` value Lark returns with the token.

## 11. Checking how Lark's batch_update really behaves (one-off, by hand)

`scripts/lark-batch-update-check.mjs` runs five experiments (valid batch; one non-existent record_id; one invalid field value; the same record_id twice; and (e) the same create sent twice with the same `client_token`, once as a single create and once as batch_create, printing both replies and how many rows exist afterwards, which settles whether the queue's retry of a timed-out create with the same token is safe) against a DEDICATED TEST TABLE (never an application table: it refuses a table id equal to any `LARK_TABLE_*` variable), reads every row back and prints Lark's raw replies without the token. Needs `LARK_APP_ID`, `LARK_APP_SECRET`, `LARK_BASE_APP_TOKEN`, `BATCH_TEST_TABLE_ID` (and optionally `BATCH_TEST_TEXT_FIELD` / `BATCH_TEST_NUMBER_FIELD`, default "Text" / "Number"), and the flag `--i-understand-this-writes-to-a-test-table`; `--cleanup` deletes the rows it created. The real-Lark results of 2026-10-07 are recorded in `claude-lookup-review/LARK_BATCH_UPDATE_NOTES.md`: a bad record_id or field value rejects the WHOLE call (HTTP 200 + code), nothing is applied; duplicates in one batch: last wins; client_token repeats return the same record. The queue splits a batch ONLY on record-level codes (1254043 shortcut: fail that record, re-send the rest as one batch; FieldConvFail family: bisect); any other error (token, permission, table, unknown code) goes to every caller at once, no split. New stats counters: `updateRecordRejects`, `updateWholeCallErrors` (next to `updateBatches`, `updatedInBatches`, `updateSplits`, `updateMismatches`). To turn batching on after the DO with this rule is deployed: set Pages env `LARK_BATCH_UPDATE=1` (remove it to go back to single PUTs).

## 12. Seeing throttles, and surviving a Durable Object restart

**Throttle visibility (Durable Object).** Every throttle Lark answers (HTTP 429, code 1254290 or 99991400) is now logged and counted with what Lark said. The log line is `Lark rate limit {label, httpStatus, code, retryAfter, ratelimit: {retry-after, x-ogw-ratelimit-*}, table, logId, gapMs (the NEW, doubled gap), baseGapMs, active, queued, startsLastSecond, tokenActive}`; it never contains a token. `label` is the kind of call: search, create, batchCreate, update, batchUpdate, get, delete, list, fields, token (a throttled token fetch, reported by Pages) or ticket (a call run by Pages with a permit). In `/queue-stats`:
- `limitedByLabel` and `limitedByCode`: totals since the object started, main gate AND token lane (the plain `limited` counts only the main gate, `tokenLimited` only the token lane).
- `perMinute` new columns: `totalStarts` (= `starts` + `tokenStarts`: every request the queue let out to Lark that minute, i.e. the real Lark request rate), and `limitedSearch` / `limitedWrite` / `limitedOther` (throttles by kind of call; other = get, list, fields, token, ticketed calls; token-lane throttles included).
**What a throttle really looks like (confirmed in the production Worker logs, 2026-10-07 21:35:51 GMT+8):** `{"httpStatus":200,"code":1254290,"retryAfter":null}`. Lark's "TooManyRequest" (1254290) arrives on **HTTP 200** with **no Retry-After header**, so (a) detection must stay **code-based, never status-based** (the DO's `isRateLimited` and Pages' `isLarkRateLimited` test the code 1254290 / 99991400 as well as HTTP 429; a status-only check would miss it), and (b) the back-off cannot use Lark's own advice: it uses the queue's cooldown (at least 1 s) and the doubled gap. 1254290 is Bitable's own limit, most likely **per Base** and therefore **shared with everything else that uses the Base, such as its Lark automations / workflows, which our queue cannot see**. A throttle at only about 4 starts/s from us does not prove we exceeded 20 req/s: look at `totalStarts` per minute together with what else runs on the Base before concluding anything about the pace.

A throttle doubles the gap (AIMD: 250 -> 500 ms, then it shrinks by 20% per 20 successful calls), so a single throttle leaves the queue slower for a while: check `gapMs` before the next test.

**Surviving a restart (Pages).** A call to the queue that fails with a restart / lost-connection error ("Durable Object reset because its code was updated", "Network connection lost", "... was reset", or a remote error flagged retryable and not overloaded) is repeated ONCE after 300-500 ms, for permits (acquire), searches, record get/update (larkCall except DELETE), batch updates and shared cached reads. Not repeated: createBatch (the queue's client_token and create memory are lost with the reset, so a create that already committed could be made twice; the lookup's duplicate check on the chat link covers a failed create), DELETE, our own timeouts, and any other error. Pages counters (in `pagesCounters`): `doRetry:<codeUpdated|connectionLost|reset|retryable>` (a call was repeated), `doFailed:<method>` (a queue call failed for good, after any repeat; before this, only a missing method was visible, as `queueCallFallback`) and `batchFallback` (a search batch failed and the direct permit path was used).

## 13. Making one everyday lookup faster (measure first, then two optional levers)

**Why a lone lookup takes ~4-5 s.** One lookup sends about 12 searches to DIFFERENT tables (they cannot be merged), and the gate starts them one gap (250 ms) apart even when nothing else is running: 12 x 250 ms is about 3 s of pure spacing, plus Lark's own time per search (about 0.5 s) and the hop to the queue. Neither lever below changes the long-run request rate (4 per second) or the concurrency (4).

**Measure (`scripts/lookup-latency.mjs`).** Ten single lookups, one at a time, 5 s apart, so each meets an idle queue; prints each time, p50 / p95 and `/queue-stats` snapshots before and after (and the queue's region). Guarded like the load test: production needs `--allow-production-reads` and the stats key in the environment (`QUEUE_STATS_KEY`; never printed); it refuses to start unless the queue is idle and at its base gap (it is still backed off after a throttle otherwise) and stops, printing the snapshots, on a throttle or more than 2 non-200 answers.
- `node scripts/lookup-latency.mjs --base https://test-1-7wp.pages.dev --allow-production-reads` — read-only (`preview`), creates no rows.
- add `--with-case-row --i-understand-this-creates-rows` for REAL lookups (the chat's row is claimed/created, like an agent's lookup): usernames start with `zzlat`, delete those rows afterwards.
Run it before and after any change and compare p50.

**Lever 1: where does the queue run?** `/queue-stats` now has `location`: `{colo, loc}` of the data centre the queue (Durable Object) runs in, found by one call to Cloudflare's trace page from inside the object (only colo and country are kept). A Durable Object is created near the first caller that touched its name and then stays there. If `colo` is far from Lark's servers / the agents (not SIN, KUL, HKG or another Asian data centre), every one of the ~30 queue calls of a lookup pays that distance. **Moving it (not done; do it off-peak and only if `location` shows it is far away):**
1. In Pages (Production) set `LARK_QUEUE_NAME=lark-api-apac` and `LARK_QUEUE_LOCATION_HINT=apac`, then Retry deployment. Pages now talks to a NEW object created in the Asia-Pacific region (the hint only matters at creation); the old `lark-api-global` object is left alone, idle.
2. Check `/queue-stats` again: `location.colo` should now be Asian, `uptimeSec` small (fresh object: empty caches and create memory, stats start again from 0, `gapMs` back at 250).
3. **Roll back:** remove the two variables and Retry deployment; Pages goes back to the old object (its caches may be stale, harmless; stats continue where they were).
Risks: (a) during the switch (a few seconds while new deployments propagate) isolates on the old and new settings use TWO queues, so for a moment Lark can see up to double the request rate: switch when agents are quiet. (b) The create memory (identical creates share one row, 120 s) does not move: a create retried across the switch could make a twin; again, off-peak. (c) The hint is a preference, not a guarantee. The code for this exists (`functions/_lib/queue-stub.js`) and is inert while the variables are unset.

**Lever 2: a burst allowance for the gate (`GATE_BURST`, Worker variable, default 1 = today).** A token bucket on the start spacing: with `GATE_BURST=N`, an idle gate lets up to N starts go back to back (still at most `GATE_CONCURRENCY` in flight), the bucket refills at one start per `GATE_START_GAP_MS`, so the long-run rate stays 4/s and 60 s of traffic can never exceed the same average. A Lark throttle (1254290) empties the bucket and forces a bucket of 1 for 60 s, on top of the usual doubled gap and cooldown. Set it in `wrangler.jsonc` `vars` and `npx wrangler deploy` (off-peak). Stats: `burst` {size, effective, offUntil}, `bucketBursts` (starts that went ahead of the one-per-gap spacing), `throttlesWhileBursting` (a throttle within 5 s of such a start: if this is non-zero the allowance is too generous), and `perMinute.maxStartsPerSec` (the most starts in any 1 s that minute). Because Lark's 1254290 is probably a per-Base limit shared with the Base's automations (section 12), start with a small value (4-6), compare `scripts/lookup-latency.mjs` before and after, and watch `limited` / `throttlesWhileBursting`; set it back to 1 if either moves.

## 14. Player Profile

Worker **rtn-player-profile** (`profile-server/`): one Durable Object per player (Brand + Username) and one hub. It is the only thing in the app that writes to `Player Profile - TC` and `Player Profile - ZYRA`. **Both sites (test-1 and live-chat-widget.96ghq.com) must use the same Worker**, or a claim can be counted twice. Everything is OFF until `--save-old` has run; that turns reading and writing ON for good (owner decision, 28/12/2026: no ON/OFF buttons on the admin page). The Worker keeps the two states ("switches") only for the order of the go-live.

**Settings**
- Worker, in `profile-server/wrangler.jsonc`: `LARK_TABLE_PNL`, `LARK_TABLE_PROFILE_TC`, `LARK_TABLE_PROFILE_ZYRA`, `LARK_QUEUE_PROTOCOL`; bindings `PROFILE_PLAYER`, `PROFILE_HUB`, `LARK_SEARCH_QUEUE` (the shared queue of `rtn-lark-rate-queue`, which must be in the same Cloudflare account).
- Worker, with `npx wrangler secret put <NAME>`: `PROFILE_SECRET` (32 characters or more), `LARK_APP_ID`, `LARK_APP_SECRET`, `LARK_BASE_APP_TOKEN`, `LARK_TABLE_BONUS_CLAIM_LOG` (only the script needs this one).
- Every site: `PROFILE_SERVER_URL`, `PROFILE_SECRET` (the same text), `LARK_TABLE_PROFILE_TC`, `LARK_TABLE_PROFILE_ZYRA`. They also need `LARK_TABLE_AGENT_LOGINS` and the KV binding `UNKNOWN_TICKS` they have today.
- Cloudflare plan: it works on Workers Free, but one used-up daily limit of the free plan stops every Durable Object of the account until 08:00 Malaysia time, the Lark queue and the greeting server too. The account is on Workers Paid since 29/12/2026, so these daily limits no longer apply; the Worker still uses little (section 16).

**Who may open the admin section:** a LiveChat owner, vice owner or admin (asked from LiveChat), or a person whose row in *Livechat App Agent Logins* has Role = Leader (found by LiveChat Account + LiveChat Login of the sign-in). `functions/_lib/profile-access.js` checks it on every action and keeps the answer 5 minutes. If one of the two cannot be read, the other decides; both unreadable = refused. Whoever can edit that table can give this access.

**What agents see:** only the player's name and its edit button. Current SW, Total Claim, Balance SW and the bonus counts are never sent to the widget; they are on the admin page only.

**Go live, in this order** (the short version with every command: `GO-LIVE-GUIDE.md`)
0. No need to wait for the correction of Balance SW of SPIN321, RM68 and ONG66 (29/12/2026): the app reads Current SW and Total Claim from Lark at every claim. Wait until old rows are no longer being deleted from Customer Approaching.
1. Deploy the Worker: `cd profile-server`, then `npx wrangler deploy`; set the secrets; `<address>/health` answers `{"ok":true}`.
2. Set the site settings on both sites and deploy the site. Nothing is ON yet: a save or lookup only asks the Worker if it is ON (kept 15 seconds; a Worker that does not answer holds up one request in 15 seconds, by 2 seconds at most) and then does what it did before.
3. Dry run: `node scripts/profile-topup.mjs` (first set `PROFILE_SERVER_URL` and `PROFILE_SECRET`, and `CA_TABLES` when there is more than one Customer Approaching table, the one in use first. A case that is also in a backup copy is used once; a copy whose rows were all made at the same moment is left out). Look at the undecided claims it lists.
4. Off-peak: `node scripts/profile-topup.mjs --save-old`. It refuses without a dry run of the last 60 minutes, shows the numbers of that dry run and asks to type YES. Its very last request (`golive`, one write in the hub) turns reading and writing ON together. When it stops earlier nothing is ON, and it can be run again.
5. `node scripts/profile-topup.mjs --top-up`. Wait 5 minutes and do a dry run again: "Claims to add" must be 0. Solve what is on the problem list.

6. The owner changes the P&L formula "Left Secret Wallet" to Secret Wallet + Total Claim of the two profile tables. Before it, the dry run's P&L CHECK shows who would get another number (no profile row, two rows, brand AS, another total); after it, the check must be 0. In the app only the Worker reads "Secret Wallet" and "Left Secret Wallet" (`startTotal` in `lark-profile.js`, for a player without a profile row; and the check). Nothing reads the monthly columns. The Worker needs no setting for the change: a total that is too small to have a claim in it never counts as "already included" (`canHave` in `ledger.js`), and with the new formula a player without a row has 0.

**Emergency stop:** first put the old formula of "Left Secret Wallet" back (it needs the monthly columns), or new claims are not taken off. Then remove `PROFILE_SERVER_URL` from both sites and redeploy. Afterwards put it back, redeploy and run `--top-up`: it catches up claims, edits and undos from that time and counts nothing twice.

**How a claim counts once:** the save sends the case's whole state (amount, counter, Claim Secret). The player's object compares it with the amount it already applied and writes only the difference, as a final total. The write is stored before it is sent; without a clear answer the row is read again: the new total is there = done, the old total = write again, anything else = admin list. Tries: at once, then after 10 s, 30 s, 2 min, 10 min (listed after the 5th failure), after 30 min, and then every hour until it works. The Status part of the admin page counts the claims that are not written yet in red. If the Worker cannot be reached, the change waits in KV `profile-out:<time>:<record id>` (90 days) and is sent with later saves and lookups.

**Problem list:** `old` a claim from before the start time that was not saved; `start` the starting total could not be read before the claim; `time` not clear if the total includes the claim; `duplicate`; `limit`; `changed` or `gone` somebody changed or removed the row; `failed`; `pending` for more than 10 minutes. **Retry** tries again. **Fixed by hand** is for a row the admin corrected in Lark: the claim is taken as done and nothing is written.

**Kept in the Worker:** claims 120 days after the last change, the last 100 lines of the log (switch changes and "Fixed by hand": who, when, and if the access came from LiveChat admin or the Leader tag), the newest links, and a copy of both tables in the hub's own SQL database.

**The player table on the admin page** reads that copy, so searching and sorting cost no Lark calls. What the app writes is in it straight away. With the read switch ON both tables are read again within every hour (one Lark call per 500 rows, one every 5 seconds; 10,000 rows = 20 calls an hour); **Refresh table** starts a reading at once, at most every 5 minutes. With only the write switch ON it is read once a night at 04:30 Malaysia time.

**Balance SW:** every claim reads Current SW and Total Claim from Lark first and writes Balance SW = Current SW + the new Total Claim. The Worker keeps two copies that are never used for this: the starting total of a player without a row (only for Total Claim; the wallet is read again when the row is added), and the copy of both tables for the admin page (up to an hour old).

**Limits:** claims changed by hand in Lark are not seen until a top-up run. It follows added, edited and unticked claims, never a deleted row. A top-up lists claims nobody touched for 110 days and the Worker no longer knows, instead of adding them. A row the Google script adds in the same second as the app is found a minute later and listed.

## 15. Bonus Claim Log

Worker **rtn-claim-log** (`claim-server/`), one Durable Object with SQL. **It is the main record of every claim and undo**; a line is never changed or deleted. Copies: a Lark Sheet, and the old Base table while the test period lasts. Go-live, stop and rollback: `CLAIM-LOG-GUIDE.md`.

**Settings.** Worker secrets: `CLAIM_LOG_SECRET`, `LARK_APP_ID`, `LARK_APP_SECRET`, `LARK_BASE_APP_TOKEN`, `LARK_TABLE_BONUS_CLAIM_LOG`, `LARK_SHEET_CLAIM_LOG` (the sheet's link). Site: `CLAIM_LOG_URL`, `CLAIM_LOG_SECRET`. A site without them works on the Base table exactly as before (compared with the old code call by call, 29/12/2026). The owner looks after test-1 only; live-chat-widget.96ghq.com has its own owner.

**One line for one event.** Key: account, chat, thread, program and the widget's claim time. Rows of the Base table are also known by their record ID; two rows there with the same key stay two lines.

**When something is down.** The site asks the Worker twice, then keeps the line in KV (`claim-out:`, 90 days) and sends it with the next claim; without KV it writes a claim to the Base table (never an undo: that amount is worked out in the Worker only); without that the widget keeps the report in the browser (`rc-claim-reports`) and sends it every minute. The Worker keeps what the sheet or the Base table could not take and tries again every minute. A place in the sheet is given out before it is written, and looked at before it is written again.

**An undo** is worked out in the Worker from all lines of that agent and case up to the moment of the undo, after reading the case in the Base table (for lines of a site without the settings). It waits up to about half an hour for the Base table, then goes by the database alone. A claim that arrives after its own undo makes the undo look again, and an undo that arrives late never takes back more than what stayed open since.

**Lines of another site** are read from the Base table every 5 minutes (claims of the last two days), and once a day after 04:00 from the whole table.

**Readers.** `/qa-export` reads the database after `scripts/claim-log.mjs --start` matched and was confirmed; the Base table until then. A line saved here first has the ID `clm<number>`, an old one keeps its record ID. `profile-server` and `scripts/profile-topup.mjs` still read the Base table (owner: until he approves). The Worker's `log` request already gives them the same page.

**The sheet** is one file for both logs: the tabs `Inquiry Log <n>` belong to Player Inquiry (Part 2), `Claim Log <n>` to this Worker, and neither touches the other's. `Claim Log 1` is the owner's own tab: it must be there, and empty or with the 11 headers; otherwise nothing is made or written. Its extra columns are left alone.

**Limits.** Lark allows 2,000,000 cells in one tab, empty ones too: about 99,500 lines in `Claim Log 1` when it has 20 columns, 180,909 in the tabs the app makes later (11 columns). The next tab is made by itself. Free plan: the copy of 2,160 rows was measured at about 19,500 database writes, one claim at 13, of 100,000 a day. The daily cleanup no longer touches the claim log.

**Old claims (July to December 2026).** History from the six monthly tables: `claim-server/src/old-claims.js` (SQL table `old_claims`, sheet tab `Old Claims 1`, 14 columns) and `scripts/old-claims.mjs` (test, dry run, import, check; the rules and the expected numbers are in it). The script reads the monthly tables straight from Lark, one call at a time, with keys the owner types in; it never writes to a Lark table. The claim log, undos, QA export and Player Profile never read `old_claims`. A row that is there is never changed. One database write for each row (measured), about 18,800 of the free 100,000 a day.

## 16. Player inquiries

The same Worker counts every player inquiry. **The main copy is the hub's own SQL database** (SQLite in a Durable Object: at most 10 GB, about 60 to 100 MB for a year of 19,000 inquiries a month, never expires). Lark gets the results: the table *Player Inquiry* (one row per player) and the Lark Sheet *VIP RTN - Player Inquiry Detail (all records)* (one row per inquiry). Off until `inquiry-import.mjs --add` has run (it needs a dry run of the last 60 minutes and a typed YES; its first request `inquirygolive` turns it on), then always on (no button). Go live and emergency stop: `GO-LIVE-GUIDE.md`.

**Settings (Worker only):** `LARK_TABLE_PLAYER_INQUIRY`, `LARK_SHEET_INQUIRY_TAB` (in `wrangler.jsonc`), `LARK_SHEET_INQUIRY_TOKEN` (`npx wrangler secret put`; the sheet's whole link or only its token). The Lark app needs the scope "View, comment, edit, and manage Sheets" and must be added to the sheet with edit rights.

**Free plan (measured in the real runtime, 29/12/2026):** Workers Free stops EVERY Durable Object of the account, the Lark queue behind player search too, at 5 million database rows read or 100,000 written a day (reset 08:00 Malaysia). So: a save is only stored and counted in the 5-minute batch (about 70 rows read and 14 to 26 written for a new inquiry, however large the table is); the hourly copy of the profile tables skips pages that did not change (compared in full once in 20 hours; before, each hour read every row about 9 times); the hub counts what it uses (`used`), and above 3.5 million rows read the admin's lists wait until 08:00, never the agents. `scripts/inquiry-runtime-check.mjs` (CI) fails when a query reads the whole table again. A new query needs an index that SQLite really uses: a partial index is skipped unless its condition is written in the query.

**The old lines** (`old-inquiries.js`): 91,846 lines of the sheet come into the database right after `--add`, day and night, 500 lines every 20 seconds, about 2 hours in all (the account is on Workers Paid since 29/12/2026). Safety limits for one day (08:00 to 08:00): 500,000 rows written by the import, 1,000,000 written or 50 million read by the hub; then it goes on at 08:00. After a deploy it goes on when the object starts, whatever alarm was kept. Then they are read once more and compared, and players and the Lark table are checked. Their ids are their line numbers, new rows start at 1,000,000. Until all are in, a table total = what the row had before the app's first write (`people.base`) + the new rows, and an old case that is saved again waits (`held`). If the table and the old lines differ for a player, the table keeps its number and the admin list says so. A sheet sorted meanwhile stops the import, with a notice.

**Counting:** a normal save sends the case's inquiries; an undo sends nothing, so the old count stays until another inquiry is chosen (then old -1, new +1, same time). Only players with a Player Profile row; brand AS is skipped. Time = when the case was made. A case the Worker does not know from before 28/12/2026 22:17 is, when all old lines are in, compared with them by minute, brand, username and inquiry: one match = already counted; none = counted; the only old row of that minute has another inquiry = old -1, new +1; more matches = admin list.

**Every 5 minutes** the table gets final totals computed from the database, and new sheet rows go to line numbers that were given out before. So a repeated batch never doubles anything. A corrected inquiry changes its own line; when that line is not found exactly once, the sheet is not touched and the admin list says so. At 250,000 rows, or near Lark's 2 million cells, the next tab ("Inquiry Log 2") is made in the same file. Table or sheet down: everything waits and is sent later; listed after 3 failed batches.

**Lark calls:** the free plan allows 50 calls to other servers in one alarm; the searches go through the queue and do not count. One batch makes at most 15 table calls (updates of 200 rows, new rows of 100 in one call with the same `client_token` on a retry) and 30 sheet calls; the rest goes with the next batch. `tests/profile-world.mjs` fails any test in which one alarm makes more than 50. A moved line is looked for in the whole tab in every second batch at most, and not at all in a tab of more than about 130,000 lines (the admin list has it then). The inquiry of a claim that still has to add the player's Player Profile row waits for it.

**Moving to a new month's Customer Approaching table:** set `CA_TABLES` to both table IDs (the new one first) before running a script. A case that is in both is counted once.

**Players left out of the first copy:** a player whose Player Profile row was made after 28/12/2026 22:16 has no old lines, so their earlier cases are not counted; the daily check only looks at cases after that minute. `scripts/inquiry-left-out.mjs` counts them, by brand and month, from the monthly tables (June found by its name), and `--add` adds them after a dry run with the same numbers and the same cases and a typed YES. The Worker does the adding (`leftOut` in `inquiries.js`, request `inquiryleftout`): key = record ID; never a case that is known or waits, never a player with an old line. The time of a case is the column "Created on" in June, July, August and November (`TIMES` in the script; Lark's own created time there is the minute of the copy) and Lark's created time in December. In September and October, or when "Created on" is empty, only the month is known: the line has the first day of the month, "month only", Count 1 and the Case ID, and never sets Last Inquiry. A case without a thread ID that could also be in another table is left out. A player who gets a profile row later is found by running it again. `INQUIRY-LEFT-OUT-GUIDE.md`.

**The daily check** (`profile-server/src/daily-check.js`, sums in `claim-totals.js`): 17:00 Malaysia, only with `DAILY_CHECK` = `on` in `profile-server/wrangler.jsonc` (on since 30/12/2026). It reads the tables in `DAILY_CHECK_TABLES` once, page by page, and looks 7 days back, so a late P&L sync is picked up the next day.
- *Missing inquiries:* cases since 28/12/2026 22:17 whose player got a Player Profile row later. Same code and key as a save (`cases` with `onlyMissing`): a case that is known, waits or is older is left alone.
- *Total Claim too low:* rows made since 29/12/2026 00:00. Compared with `old_claims` and `lines` of the claim Worker, asked through the binding `CLAIM_LOG` (`claimlines`, `oldof`: read only, not on the internet). A claim counts once by record ID, or by thread + amount + inquiry; never by chat ID; without a thread nothing is put together. The same program and inquiry on one record ID is one claim, with the newest amount and never more than the undos left open. A new claim's username comes from its Customer Approaching row; not found = listed. The 12hour Booster and claims of the last 10 minutes are left out. Before a player is listed, the row is read in Lark once more. It never writes a total.
- *Empty and missing rows:* claims of the log, of every player, whose row has no Released amount or no tick at Claim Secret (one line per row, `empty:<record id>`, goes by itself when the row is filled in), and claims whose row is gone (`lost:claims`). Listed only, nothing is written. `DAILY_CHECK_REPLACED` = "old id=new id": rows the owner replaced.
- No new case for 24 hours (`noNew`): the admin page says that `DAILY_CHECK_TABLES` may miss a new month's table.
- When it fails it tries again every 10 minutes, 6 times, then the next day. By hand: `scripts/inquiry-catchup.mjs` (dry run; `--add`). Go live and switch off: `DAILY-CHECK-GUIDE.md`.

## 17. The date of the last claim of each bonus

Go-live and the way back, with every command: `BONUS-DATES-GUIDE.md`. The script takes the username and brand of a claim log case that is no longer in the December table from two backup tables with the same record IDs (`BACKUPS` in `scripts/bonus-dates.mjs`), and the Grace Period activations of removed rows from five (`GRACE_BACKUPS`): do not delete them before `--save` ran. Setting `PROFILE_BONUS_DATES` in `profile-server/wrangler.jsonc`; anything but "on" is off: no request, column or stored value more than before.

- **Where it comes from:** the site tells the Worker twice, in requests that can never hold up a claim: `claimdate` (from `/claim-log`: claim, undo, Grace activated or undone, with the time of the click) and `casedate` (from a saved case: the bonuses on it while Claim Secret is ticked). When the Worker does not answer they wait in KV like the claims (`profile-out:...:claimdate`, `:casedate`).
- **What is written:** `profile-server/src/bonus-dates.js` keeps the claims of every case (`bd:<record id>`) and takes the newest open one of each bonus. A claim of the log counts before a tick by hand on the same case, so it is one claim. Undo = the one before it, or an empty cell. A newer date in the cell that is not from the app stays.
- **Player without a profile row:** the dates wait; nothing is added for them. They are written when the row is there.
- **Problem list:** `date:<player>` = Lark refused a date (usually a missing column; its name is in the line) or did not answer 5 times. It is tried every hour; Retry tries now.
- **Daily check:** after `--save` it compares every date with the last open claim of the claim database (`date-check.js`), lists each row that differs (`dates:<record id>`) and never changes one. "Ticked by hand" is counted, not listed. So is a claim that is open in the claim log while its row in Customer Approaching has no tick, or a tick for another bonus (`undone`; the claim log takes a claim back only when the same agent undoes it), when the date is right without it. A difference is usually a claim on a site that does not tell this Worker: `bonus-dates.mjs --save` adds it. It does not take back a claim that was undone on such a site after it was added here.
- **Deleted rows of Customer Approaching:** whose claim it was is kept in the hub (`case_players`), so the totals and the dates still work. What does need the rows: the lookup (previous cases, a free bonus today, Birthday once a year), editing a case, the needs-attention list, QA export, `profile-topup.mjs` and `bonus-dates.mjs`.

## 10b. Claims and inquiries Lark did not take

A save is always for the row and the player it was made for, and it never makes a row (updates by record ID only). `UNSAVED-CLAIMS-GUIDE.md` has the go-live steps.
- **Widget** (`app.js`, "Saves that are not in Lark yet"): `pendingSave` on the card is the save that is on its way or failed. When another player is looked up it moves to `rc-unsaved-cases` (localStorage) and is sent again from there; the card is cleared for the new player. A claim pressed during another save, or on a recorded case, is saved right after by itself. The warning is on the card and in Needs attention until Lark has it.
- **Site** (`functions/_lib/unsaved-cases.js`): a failed save is also kept in KV `case-unsaved:<agent>:<record id>` (90 days), because an incognito window forgets everything. `/lark-stale-records` sends it again when that agent's widget is open (at once on opening, then every 4 minutes; after failures up to an hour apart).
- **Sent again** (`retry: true` in `/lark-record`): written only when the row is empty, says the same, or is still what it was before (`was`); a claim only when the claim log does not say it was undone. Claim log away: it waits. Row deleted: it stops.
- **Limit:** a save that never reached the site (no internet) from an incognito window that is then closed is lost for the row. If its claim line did arrive, the daily check lists it.
- **Is there a claim on this row?** `functions/_lib/case-claims.js` asks the claim Worker (`caseclaims`, by record ID). Used by Remove, the Unknown tick, `/lark-delete-record` and the free bonus limit in `/lark-search`. The 90-day cleanup (`qa-retention.js`) does not ask.

## 11. Greeting server (Auto FRT)

Worker **rtn-auto-greet** (`greet-server/`), one Durable Object per LiveChat account. Off until the settings in step 4 exist.

**Set up (once):**
1. Deploy: `cd greet-server`, then `npx wrangler deploy`. Note the address it prints.
2. `npx wrangler secret put GREET_SECRET` and paste a random text of 32 characters or more. Keep it for steps 3 and 4.
3. For each LiveChat account: `node scripts/register-greet-webhooks.mjs` from the main folder. It needs a LiveChat personal access token with the scopes `webhooks.configuration:rw` and `webhooks.state:rw`, and the Client ID of that account's app. LiveChat switches webhooks on when the app is **installed**: "is not installed on the license" means the app was installed before it had any. Uninstall and install it once (Developer Console > the app > Private installation; the widget is gone for a minute, so not during a Blast).
4. On every server the widget runs on: set `GREET_SERVER_URL` (the address) and `GREET_SECRET` (the same text), then redeploy. Agents are handed over when their widget next loads its settings.

**Check:** `<address>/health` shows, per account, how many agents are covered and how long ago LiveChat last reported something. Log lines "Sent by the server after 2.x s" in the Auto FRT panel.
**Switch off:** `node scripts/register-greet-webhooks.mjs --remove` for each account; the widgets notice within about 15 minutes and greet by themselves again, still asking the server first. Then remove `GREET_SERVER_URL` and redeploy. Do not remove the setting first: the server would go on greeting next to the widgets.
**Change GREET_SECRET:** the stored logins become unreadable (they come back as widgets reload their settings), so change it at a quiet time: the server (`npx wrangler secret put GREET_SECRET --name rtn-auto-greet`), then `node scripts/register-greet-webhooks.mjs --replace` for each account, then the setting on every widget server and a redeploy.
**Limits:** a login lasts 8 h, so an agent must have connected LiveChat that day. A chat that begins with LiveChat's welcome message is greeted from its start, also before the customer writes (first response time counts from the start of the chat, 25/12/2026). Without a welcome message the greeting waits for the customer, and one who first writes more than a minute after the chat opened is greeted up to about 15 s later. If a webhook is lost, the widget greets the chat after 20 to 50 s, if it is open.

## 11b. LiveChat logins that renew themselves

A LiveChat login lasts 8 hours. With this on, an agent connects once and stays connected while the browser window is open, also after the computer slept; greetings go on for 8 hours after the widget was last heard of. The refresh token stays on `rtn-auto-greet`, encrypted; the browser has a random key. A login not heard of for 3 days is ended at LiveChat and forgotten (when the next agent connects or renews).

**Switch on (in this order):**
1. Deploy the greeting server: `cd greet-server`, then `npx wrangler deploy`. Harmless on its own.
2. Only if the LiveChat app is of the **server-side** type (its Authorization block shows a Client Secret): `npx wrangler secret put LIVECHAT_CLIENT_SECRET_LC1 --name rtn-auto-greet`, and the same with `LC2` for the second account.
3. On every server the widget runs on that has `GREET_SERVER_URL`: set `LIVECHAT_LOGIN_RENEWAL` to `on`, then redeploy. An agent changes over the next time they connect LiveChat; nobody is signed out.

**Check:** connect LiveChat in the widget, then `<address>/health` shows `renewedLogins` 1 or more. If it stays 0, the widget's Action log says why: "Automatic LiveChat renewal is not available (...)". `unauthorized_client` usually means step 2 is missing or the secret is wrong. Agents are signed in the normal way meanwhile.
**Switch off:** remove `LIVECHAT_LOGIN_RENEWAL` and redeploy. Connected agents keep their login until its 8 hours are over.
**Limits:** closing all incognito windows still means connecting again. LiveChat does not say how long a refresh token lasts. Changing `GREET_SECRET` makes agents connect again.
