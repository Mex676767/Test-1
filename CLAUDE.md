# Customer Approaching — project guide for Claude

## Bonus auto-ticket disablement — 10 November 2026 (Malaysia)

User decision: disable only automatic bonus tickets while a replacement bonus ticket system is still under discussion. Do not re-enable or implement a replacement without explicit user requirements.

- This release sets `AUTO_TICKET_LIVE = false` for both live use and admin preview. Top 10 P&L, LTV, Grace Period, Risk Player, Halloween and Telegram RM28 claims no longer open the proof/ticket popup or create tickets. Claim undo no longer automatically voids old tickets; historical ticket records/references are preserved.
- Normal eligibility checks, bonus amounts, activation, claiming, Lark writes, Action log notes, and standalone/manual Tickets remain unchanged. Do not disable `ESCALATION_TICKET_ENABLED` or remove the shared ticket endpoints. Dormant auto-ticket code is retained to keep this change narrow.
- Prepared in advance for a scheduled merge at **00:05 Asia/Kuala_Lumpur on 10 November 2026**. The change takes effect only after this branch is merged and Cloudflare Pages deploys it; the planned time is not proof of deployment. Do not merge early.
- Client release/cache version: `20261110-1`. Already-open widgets must use the new-version refresh button (or reload) to pick up the disabled feature. No Durable Object deployment is needed.


## What this project is
The **Customer Approaching** widget: a small web app that runs inside LiveChat's agent sidebar and helps a retention / customer-service team handle VIP players. Live at https://test-1-7wp.pages.dev (Cloudflare Pages project `test-1`, auto-deploys GitHub `Mex676767/Test-1` branch `main`).

What agents use it for:
- **Look up a player.** The agent enters a username and brand during a chat. The widget checks about ten Lark tables (P&L tier, top-spender and LTV bonuses, grace period, risk player, VIP booster and others) and shows which bonuses the player is eligible for.
- **Claim and record cases.** Each chat gets one row in the Lark base's *Customer Approaching* table. When the chat closes, the case is recorded with inquiry type, status, released amount and chat link. A "needs attention" list catches chats that closed without being recorded.
- **Blast.** A tab that sends one message and an image to many past chats at once from a pasted list of links. It keeps a journal so a reload never sends anything twice, and it closes any chat it had to reopen.
- **Extras.** Escalation tickets (external ticket system), a knowledge assistant, an admin page for custom bonus rules.

Chat logging to Lark is automatic only while the agent is on the **Retention** tab; any other tab (Blast, Tickets, Knowledge, future ones) pauses it, and a chat closed meanwhile is recorded later by the background sweep.

## How it is built
- **Widget:** plain HTML / JavaScript / CSS. Main code `app.js`; Blast in `blast/`; `deployment-refresh.js` only shows a "new version available" notice (agents click ⟳ to update).
- **Backend:** Cloudflare Pages Functions in `functions/`, one endpoint per file (`export const onRequest = adapt(handler)`). `functions/_middleware.js` answers 404 for everything that is not widget/API (docs, tests, scripts, dot-paths). Lark client: `functions/_lib/lark.js`.
- **Auto greeting (Auto FRT):** `auto-greet.js`. Its switch and messages live on the server only (`functions/auto-greet-settings.js`, KV `UNKNOWN_TICKS`, key `auto-greet:<account>:<LiveChat login>`), because agents use incognito windows; do not move them back into browser storage. `list_chats` in API v3.6 filters open chats with `filters.active` (`include_active` is the old v3.5 name and is ignored).
- **PG maintenance banner, Tier V glow, quick PG ticket:** `pg-features.js` (shared by the widget and the admin page's test preview, so change it there only) + `functions/pg-maintenance*.js`. One general maintenance at a time, no PG name. All three are ON for agents since 27 Dec 2026; the switches are kept on the server only (`pgm:state`), the admin page no longer shows them. The banner asks our own server once a minute, never LiveChat.
- **Maintenance tracking and Follow Up Detail:** `functions/_lib/maintenance-tracking.js`. A ticket on a case whose inquiry contains "maintenance" also gets a row in `LARK_TABLE_MAINTENANCE_TRACKING`; follow-ups on every ticket go into `Follow Up Detail` of both tables. It runs beside the agent's request and must never fail or slow it.
- **Greeting server:** Worker `rtn-auto-greet` (`greet-server/`). LiveChat's webhooks tell it about each new or transferred chat; 2 s later it sends the agent's greeting with the agent's own LiveChat login (kept encrypted, at most 8 h), so a slow agent PC does not matter. The rules (what to send, what to skip) are the ones in `auto-greet.js`, imported, not copied. The widget is the safety net: it asks the server (`claim`) before it greets, so never remove that call. Off unless Pages has `GREET_SERVER_URL` and `GREET_SECRET`; then the widget greets by itself as before. **A change to the greeting rules in `auto-greet.js` needs a deploy of this Worker too** (the user deploys it).
- **LiveChat logins that renew themselves:** `functions/livechat-login.js` + `greet-server/src/logins.js`. The widget signs in with a one-time code; the greeting server keeps LiveChat's refresh token (encrypted) and gives the browser fresh 8-hour logins for a random key. The refresh token must never reach the browser or a log. Off unless Pages has `LIVECHAT_LOGIN_RENEWAL=on` (and the greeting server); if LiveChat refuses, the widget falls back to the normal 8-hour login in the same window. A change in `greet-server/` needs a deploy of that Worker (by the user).
- **Shared Lark queue:** one Durable Object (Worker `rtn-lark-rate-queue`, source `claude-lookup-review/worker-v2-deploy/src/index.ts`, identical copy in `claude-lookup-review/proposal/worker-v2/index.ts`) gates all Lark traffic: merges searches and creates, orders work by request age, runs record get/update/delete, caches rarely-changing reads, optional batch updates. Its stats are at `GET /queue-stats` (header `x-stats-key`).
- **Data:** Lark Bitable. **Auth:** none on the API yet (decision pending; do not add it unasked).

## Rules to follow
- **Tests:** `node --test functions/*.test.js tests/*.test.mjs` and `node --no-warnings --test claude-lookup-review/proposal/worker-v2/gate.test.mjs`. Both must pass before merging; CI runs them, plus `node scripts/runtime-smoke.mjs` (loads the Functions in the real Workers runtime, which catches what Node accepts and Cloudflare rejects, such as random values or timers at module load) and `node scripts/greet-server-smoke.mjs` (the greeting server against a fake LiveChat). Tests use **fakes only** — never call live Lark, LiveChat or ticket APIs from tests.
- **Keep the two Durable Object copies identical** (`diff -q` the two `index.ts`).
- **Client cache:** JS/CSS are served `no-cache, must-revalidate`, but still bump the `?v=` on any changed client file in `index.html` / `blast/index.html`.
- **Update notice ("New version available"):** agents see it only when `widget-release.json` changes (`/widget-version` hashes that file plus the Blast files, **not** `app.js`, `style.css` or `index.html`). Bump its `release` in a commit only when the commit changes what agents in the installed LiveChat widget see or do; leave it for admin-preview-only and backend-only changes, so agents are not asked to refresh for nothing. Say in the merge note whether it was bumped.
- **Branches:** work on a separate branch; merge to `main` only when the user says so, **hotfixes included** (a broken deploy is not a reason to skip the OK; branch, test, tell the user, wait). Merging deploys Pages automatically. The user deploys the Durable Object themselves, **only off-peak** (a deploy restarts it and can fail lookups running at that moment; check `/queue-stats` perMinute is quiet first) (`npx wrangler deploy` from `claude-lookup-review/worker-v2-deploy`; Windows PowerShell has no `&&`, give two separate commands).
- **Pace settings** (`GATE_CONCURRENCY`, `GATE_START_GAP_MS`, and the burst allowance `GATE_BURST`, default 1 = off) live in `claude-lookup-review/worker-v2-deploy/wrangler.jsonc`; change the file and deploy. No secrets in that file.
- **Never** commit secrets, `.env` files or stats keys; do not print credential values.
- **Production tests** (bursts against the live site) create real rows in Lark with `zz…` usernames; the user deletes them. Do not delete production data yourself. Keep bursts ≤ about 70 requests.
- **Editing files:** `app.js` and most files use mixed CRLF/LF line endings; preserve each line's ending. The Bash tool mangles backslashes — write scripts with the Write tool.
- **LiveChat's request limit is one allowance for the whole account** (LiveChat support, 24 Dec 2026; they do not give the number; the answer is HTTP 429). Every poll counts for every agent: do not add or speed up LiveChat polling without asking, and on a 429 wait, never try another call instead.
- Do not change the 5 s chat-status poll (15 s for chats not on screen; slowed from 2 s and 8 s on 24 Dec 2026 with the user's OK), and do not change Blast's checkpoint/journal duplicate-send protection, without asking.

## Where to look
- `HANDOVER.md` — runbook: architecture, variable names, deploy/rollback, DO versions, monitoring, known limits.
- `claude-lookup-review/` — Durable Object source, load simulator (`proposal/sim/`), review reports, Lark batch-update notes. Hidden from the public site.
- `scripts/stress-lookup.mjs` — guarded load-test script (refuses the production host).
- Memory notes for this project are under `C:\Users\faizf\.claude\projects\C--Users-faizf-Documents-WORK-Test-1\memory\`.
