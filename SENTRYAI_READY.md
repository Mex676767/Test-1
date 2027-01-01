# SentryAI-ready case logging — review handover

Prepared on `feature/sentryai-ready`. No merge, deployment, production write, schema change, or execution of the inquiry migration script is part of this work. Production/domain settings are unchanged.

## SentryAI audit rules and export fixes — 15 December 2026 (branch `fix/sentryai-export-15dec`)

Only new fields were added to `GET /qa-export`; existing ones keep their names, types and meaning.

**Read path.** Since 14/12/2026 12:26 MYT, SentryAI reads only `GET /qa-export`. There is no database read path.

**Ticket audit rules** (confirmed by Mexha on 15/12/2026, dates updated 16/12/2026) and the fields that answer them:

| Rule | Fields |
|---|---|
| 1. Only CS TO FOLLOW UP (`CS_TO_FOLLOW_UP`) starts the 2 hours for CS to reply to the department | `cs_to_follow_up_at`: one clock per time in the list; `comments` for the reply |
| 2. PYM TO FOLLOW UP and any other "<DEPT> TO FOLLOW UP" is the department's own working status | None needed: never in `cs_to_follow_up_at` |
| 3. X. VOID TICKET (`X_VOID_TICKET`) is closed, no follow-up deduction | `closed_reason` is `void`; `void_at` |
| 4. A department Solved (`PYM_SOLVED`, `COMP_TEAM_SOLVED`) starts the 2 hours for CS to set CS TEAM SOLVED (`SOLVED`) | From `dept_solved_at` to `cs_solved_at`. Do not use `solved_at` for this: it can be either kind of Solved |
| 5. A follow-up counts only in a LiveChat chat with that customer after the department Solved | A time in the follow-up's `times` later than `dept_solved_at`; `chatId`, `threadId` and `account` give the chat |
| 6. Tickets created 12–16/12/2026 go to QA only (no auto deduction). From tickets created 17/12/2026 the 5 follow-up marks are deducted when the agent was on shift; the 2-hour clock pauses off shift | `created_at` gives the day. Agent shifts come from the HR Portal on the SentryAI side, not from this repository. Until that link is live, all tickets go to QA only |
| 7. The missed chat rule for a first response above 15 seconds is paused (16/12/2026) | None: this repository has no first-response-time logic for the audit |

No roster, shift, deduction or first-response-time rule belongs in this repository.

**Exclusion reasons.** `No ID` means the customer gave no username or UID. `Non-VVIP` means a lookup confirmed no P&L match. A Non-VVIP chat stays `Non-VVIP` when somebody ticks Unknown in it later; an untick clears it. When the reason is not known no exclusion is written and the case row is kept (`kept: "noReason"`), without a Non-VVIP or No ID mark: `/unknown-tick` answers with a warning and `/queue-stats` counts `exclusionNoReason`. Such a chat is exported as a case, with null Inquiry and Status if the agent never saved them; without a case row it is in neither list. Before this fix every tick by hand was stored as `No ID`, so `No ID` from 12/12/2026 until this is deployed also holds Non-VVIP and other chats. Stored records are not corrected.

**No chat in both cases and exclusions.** Saving a case removes the chat's exclusion, and an exclusion is not written for a chat that has a case row (any agent's). As a safety net the export leaves out an exclusion whose chat has a case in the same range and account, and says how many in `warnings`. Chats are matched by thread ID, or by chat ID when one side has no thread ID. If that check fails, the exclusions are still returned, with a warning.

**What the data cannot tell**

- Exclusions exist only from 12/12/2026 about 15:45 MYT. Non-VVIP chats before that were never stored and cannot be added. "Not logged" before 13/12/2026 is not reliable.
- A case is exported as it is at that moment. The row is created at the lookup, and Inquiry and Status are filled when the agent saves, so a case read in between has null for both. Read a day again after it has ended before judging missing values.

## Decisions implemented

- Canonical inquiries: Deposit Challenge, PG Maintenance, Reload - Ang Pao, Unknown, Technical Issue, VIP SMS, Telegram Transition Message, Complain, and `12hour VIP Deposit Booster` (no trailing space). Old labels are accepted only as compatibility aliases and normalized before case/claim writes. The Special Reload bonus keeps its existing eligibility source and now uses the canonical Ang Pao inquiry.
- Free Spin, Free Spin Request, and Reload - Free Spin remain available: deletion is on hold pending the automation check. Ang Pao merging was separately approved.
- *(Replaced for Non-VVIP and No ID chats by the 12 December 2026 section below.)* Writable successful lookups retain cases for VVIP and Non-VVIP players, including incomplete cases. Read-only/preview lookups do not create case metadata. A supplied customer ID is not an Unknown-player tick simply because P&L has no match.
- A real P&L match produces VVIP; a confirmed no-match produces Non-VVIP; unavailable/unconfigured P&L produces Unknown. Tier/status are initial snapshots, including Unknown. Repeat lookups do not overwrite them; first snapshot writes use a stable Lark idempotency token and bypass update batching.
- *(Replaced by the 12 December 2026 section below.)* Explicit Unknown-player ticks write Customer Gave ID = No on an existing case and keep the existing KV tracking. They do not create a case without a lookup or invent an Inquiry. No-ID cases are exempt from missing-inquiry/status QA findings.
- Existing incomplete cases are not deleted by repeat lookup, Unknown tick, case switching, or duplicate cleanup. Manual deletion endpoints enforce the 45-day age boundary too.
- No automatic bonus tickets: `AUTO_TICKET_LIVE` remains false. The two-second chat-status poll and Blast duplicate-send journal/protection are unchanged.

## Lark schema

The owner creates fields manually. Code never creates schema. Additional metadata writes skip missing columns and return warnings; the original agent action remains successful. Existing CA columns, especially `link`, remain in use.

Customer Approaching (existing table):

| Field | Type | Options / meaning |
|---|---|---|
| Chat ID | Text | Actual LiveChat chat ID; never substitute an archive thread ID |
| Thread ID | Text | LiveChat thread ID |
| LiveChat Account | Single select | lc1, lc2 |
| Player Tier at Lookup | Text | Initial P&L tier; empty if unavailable |
| VIP Status | Single select | VVIP, Non-VVIP, Unknown |
| Customer Gave ID | Single select | Yes, No |
| Ticket ID | Text | Distinct newline-separated `<ref> | <id>` entries |
| Created Time | Automatic Created time (1001) | The export filter column; not a manually entered date |

The export configuration must identify the automatic field. Existing manual `Created on` / `Created Date` fields are not used. Expiry and response timestamps use Lark's native `created_time`.

Bonus Claim Log (already exists; use the supplied table through its environment binding):

| Field | Type / options |
|---|---|
| Chat ID | Text, primary |
| Thread ID | Text |
| LiveChat Account | Single select: lc1, lc2 |
| Agent Name | Text |
| Brand | Text |
| Program | Text |
| Inquiry | Text |
| Amount | Number, two decimals |
| Claim Time | Date with time |
| CA Record ID | Text |
| ATL Approved By | Text. **Optional**, added 19 December 2026: the ATL the agent named for a claim above RM300 |

No Event ID, Status, Undo, or other extra claim columns are required. `ATL Approved By` is not part of the required-column check: while it is missing, renamed or not a text column, claims are still saved and only the ATL name is skipped (the widget tells the agent the name was not saved).

## Configuration names

New Pages configuration:

- `LARK_TABLE_BONUS_CLAIM_LOG`
- `QA_EXPORT_KEY` (secret; Luna read access only)
- `QA_EXPORT_CREATED_TIME_FIELD`
- `TICKETS_EXPORT_AS` (email of the ticket account the ticket list is read as; needed for `tickets`)
- `TICKETS_EXPORT_DEPARTMENT` (optional; department code whose tickets are listed, default `RTN`)

Maintenance runner configuration:

- `QA_APP_BASE_URL` (new; deployment origin, supplied by the scheduler)
- `SCAN_KEY` (existing admin secret; not the export key)

Existing `LARK_BASE_APP_TOKEN`, `LARK_TABLE_CUSTOMER_APPROACHING`, Lark credentials/queue binding, `UNKNOWN_TICKS`, optional `BLAST_AUDIT`, optional `TICKET_IMAGES`, and ticket settings are reused. No secret values belong in this file, command arguments, commits, or console output.

## Tickets and claims

Chat-created manual tickets append chat link and CA record ID to the configured remarks/image-links field while preserving existing remarks and images. Tickets without chat context still work. On-behalf-of enforcement and ticket-update `412 precondition_failed` behavior are unchanged.

A successful ticket stays HTTP 201 even if the CA link cannot be saved. The response warns not to recreate the ticket. KV receipts allow maintenance to reconcile links without creating tickets; receipts remain until expiry so later reconciliation can repair concurrent append races. If receipt storage fails too, the response explicitly requires manual reconciliation. Ticket-field append is eventually reconciled, not a distributed transaction.

Claims keep the existing KV log and append to Bonus Claim Log. The selected undo design uses negative `undo:<program>` rows. A claim-report transport retry reuses its original client timestamp and stable Lark client token; it never repeats the bonus action. Durable receipts save exact undo amounts before sending, so a later retry cannot undo a newer claim. Maintenance retries incomplete receipts. Failures leave a conservative incomplete-history warning for Luna; a successful retry does not silently erase that warning. An unavailable claim table/schema never fails the bonus action.

Training usernames/record IDs and read-only/preview requests are guarded before new business writes. No historical account or chat ID is guessed. Missing context is reported as incomplete logging.

## Luna read API

`GET /qa-export?from=YYYY-MM-DD&to=YYYY-MM-DD&account=lc1&limit=25&cursor=...`

- Header: `x-export-key`; absent/incorrect key returns 401 before any Lark read.
- `account`: lc1, lc2, or all. `all` includes legacy missing-account rows. Account-specific exports exclude those rows.
- Inclusive date range in Asia/Kuala_Lumpur; limit 1–100, default 25. Pass the returned `next` as `cursor` until null, even when a filtered page has no rows.
- Explicit case allowlist: recordId, createdTime, agent, brand, username, inquiry, status, releasedAmount, chatId, threadId, account, vipStatus, tierAtLookup, customerGaveId, ticketIds. Missing historical values remain null.
- Each row includes allowed claim fields, `claimNetByProgram`, `claimsComplete`, and warnings. Claims are read in one search per 50 chats and joined by account + actual chat ID. At most 100 claim entries are joined per case; overflow is explicitly incomplete and totals must not be treated as final. This bound avoids an unbounded agent-queue workload.
- Each claim also carries `atlApprovedBy` (string or null) and `bonusOver300` (true/false). `bonusOver300` is true when the claim amount is above RM300 (RM300 exactly is false; a negative `undo:` row is false). `atlApprovedBy` is the name the agent typed in the widget's "Check with an ATL first" step, which every bonus claim above RM300 must pass since 19 December 2026; **null = no ATL name recorded** (a claim of RM300 or less, a claim made before this release or from a widget not yet refreshed, an undo row, or a Bonus Claim Log without the `ATL Approved By` column). So `bonusOver300: true` with `atlApprovedBy: null` on a claim made after the release is the case QA should look at. A Birthday Bonus claim above RM300 keeps writing `Approved by <ATL>` in the Birthday Bonus table Remark and now also sends the same name with its claim; the export does not read the Birthday Bonus table, so older birthday claims stay null.
- Never exports DOB, customer/player name, notes, remarks, credentials, or raw upstream records.
- Only records within the 45-day window are returned. Ten-second in-memory caching, bounded sequential reads, and an advisory KV lease limit load. Each background read rejoins the shared queue with a fresh request age. KV is eventually consistent: the lease is not a distributed lock. The existing queue has no separate priority lane, so this reduces contention but cannot promise zero impact; Luna should poll off-peak and respect 429/Retry-After.
- Export never edits Lark records. Its only KV changes are the short-lived coordination lease. There is no full-table fallback if field/filter configuration is invalid.

### Non-VVIP / No ID exclusions and export extras — 12 December 2026 (live in main `73e1b24`)

Owner decision: confirmed Non-VVIP chats and Unknown-player (no ID) chats are not stored in Customer Approaching. This replaces the "retain Non-VVIP cases" and "Customer Gave ID = No" points under Decisions above.

Owner decision (12 December 2026): SentryAI reads Customer Approaching data from `GET /qa-export` only. Do not add database views or other read paths.

**How to read it.** Same endpoint and key as the cases: `GET /qa-export` with header `x-export-key`. There is no database or view in this repository. `part=exclusions` returns only the exclusion list (KV reads, plus a few small Lark searches for chats that also have a case); `part=cases` returns only the cases; without `part` everything is returned.

| `exclusions` item | Meaning |
|---|---|
| chatId | LiveChat chat ID; null if unknown |
| threadId | LiveChat thread ID; null if unknown |
| account | lc1 or lc2 |
| agent | Agent Name |
| brand | Brand code; null if unknown |
| reason | `Non-VVIP` or `No ID` |
| time | First exclusion of the chat, epoch milliseconds. Filtered by `from`/`to` (Malaysia days) and `account` |

- `exclusionsNext`: send it back as `exclusionsCursor` until it is null, even when a page is empty.
- `exclusionsIncomplete`: always present. true means records are missing from this page that paging will not return (the list could not be read, was cut short, or a record was damaged): send the same request again. `exclusions` is null when nothing could be read; it is never a silent empty list. More pages to read are announced by `exclusionsNext` alone.
- A chat with a case in the same range is left out of `exclusions`, so a page can hold fewer items than `limit`. If one is still in both, the case wins.
- `doubleBonusAck` (each case): the stored value of Agent Acknowledgment For Double Bonus, null if empty or the field is missing.
- `inquiryOptions` (top level, with the cases): current Inquiry option names exactly as in Lark, cached for 10 seconds. On a load failure it is null and `inquiryOptionsError` is true.

**How it is written.**
- The widget sends `forceVip: false` on a normal lookup. On a confirmed no-match it ticks Unknown; `/unknown-tick` removes the chat's case row and the agent's blank leftover rows for that chat, then writes the exclusion. A widget that has not been refreshed sends no `forceVip`; since 14 December 2026 the server does the same for it.
- A chat with a claimed bonus (claim log, released amount, or the widget's claim state) keeps its row as before and gets no exclusion. So does a row that could not be deleted, or that belongs to another agent.
- P&L unavailable (`VIP Status = Unknown`), Force lookup and VVIP matches keep the row and delete any exclusion of the chat. Unticking Unknown deletes it too.
- KV binding `UNKNOWN_TICKS`: key `excl:{YYYYMMDD MYT}:{lc1|lc2}:{threadId | c-chatId}`, metadata only, expiring 45 days after the first exclusion. `exclref:{threadId | c-chatId}` points to it so a chat keeps one key. The per-agent `t:` tick is still written. Nothing is written when the LiveChat account is unknown (the response warns). `/qa-retention` leaves these keys to their expiry and lists only its own key prefixes, so they cannot use up the maintenance run's page budget.
- One chat's ticks are sent one after another, a lookup waits for a removal still running, and a lost answer is repeated once.
- The QA scan, chat check, crosscheck, the agent's unrecorded list and stale records treat an excluded chat as intentionally not logged.
- Rows written before this release are not removed or converted.

### Ticket follow-up chats — 12 December 2026

A ticket follow-up (the agent reopens the customer's chat from a ticket to update them) needs no Customer Approaching case. The export lists these chats so SentryAI does not report them as not logged.

`GET /qa-export` with the same key, `from`/`to` and `account`. `part=followUps` returns only this list (KV reads, no Lark traffic); without `part` it comes with the cases.

| `followUps` item | Meaning |
|---|---|
| chatId | LiveChat chat ID; null if unknown |
| threadId | LiveChat thread ID of the follow-up conversation; null if unknown |
| account | lc1 or lc2 |
| agent | Agent Name; null if unknown |
| ticketRef | Ticket reference, such as TK2612120001 |
| ticketId | The ticket system's ID, as text; null if it could not be read |
| time | First follow-up in that conversation, epoch milliseconds (Malaysia days for `from`/`to`) |
| lastTime | Latest follow-up in that conversation, epoch milliseconds |
| times | Every follow-up time, oldest first; the newest 20 |
| timesTruncated | true when older times were left out of `times`; `time` is still the first |

- The list is filtered by `time`, the first follow-up. A later one in the same conversation stays under that first day, so to check a ticket read `followUps` from the day the ticket was raised.
- `ticketRef` is the latest ticket followed up in the conversation; `times` holds the follow-ups of all its tickets.
- For follow-ups made before this release only the first time was kept.

- `followUpsNext`: send it back as `followUpsCursor` until it is null, even when a page is empty.
- `followUpsIncomplete`: always present; same meaning as `exclusionsIncomplete`. `followUps` is null when nothing could be read.
- A bonus claimed in a follow-up chat is still logged as a case, so a chat can be in both `rows` and `followUps`.

**How it is written.** `/ticket-comment` saves the record after the ticket system has accepted the widget's follow-up comment (`/ticket-followup` only opens the chat). The server recognises that comment by its fixed wording, so widgets need no refresh; a test keeps `followUpComment` in app.js and the server in step. It reads the ticket once for its ID and for the training check. A storage problem never fails the comment.

KV binding `UNKNOWN_TICKS`: `followup:{YYYYMMDD MYT}:{lc1|lc2}:{threadId | c-chatId}`, metadata only, expiring 45 days after the first follow-up. `followupref:{account}:{threadId | c-chatId}` points to it so a conversation keeps one key; a later follow-up there updates the agent and ticket. Follow-ups made before this release have no record. `/qa-retention` leaves these keys to their expiry.

### Ticket timeline — 12 December 2026

`GET /qa-export` with the same key, `from`/`to` and `account`. `part=tickets` returns only this list; without `part` it comes with the cases. At most 20 tickets a page, whatever `limit` says.

**Set `TICKETS_EXPORT_AS` first** (Cloudflare Pages, Production, then redeploy): the ticket system refuses any read that names nobody. Use a ticket account that can see all of Retention's tickets and their Status. Without it (and without a default person on the key) `tickets` is null and `ticketsIncomplete` is true.

The list holds every ticket on a case in the range (whenever the ticket was raised), then every ticket raised in the range by the Retention department that is on no case. Tickets without a chat have no account and come with every `account` value.

| `tickets` item | Meaning |
|---|---|
| ref, id | Ticket number and the ticket system's ID, as text |
| created_at, created_by | When and by whom it was raised |
| raised_by_department, department | Department codes: who raised it, who holds it now |
| category | Query type |
| status, status_code | Current status: the name people see and the stored code (`CS TEAM SOLVED` is `SOLVED`, `PYM PROCESSING` is `IN_PROGRESS`) |
| status_history | `[{ status, status_code, at, by }]`, oldest first, starting with the status it was raised in; null if unreadable |
| comments | `[{ at, author, author_type, is_internal }]`, oldest first, replies included, deleted ones left out; never the text; null if unreadable |
| solved_at | First time it reached a solved status, a department's or CS's; null if it has not |
| dept_solved_at | First time a department solved it (`PYM_SOLVED`, `COMP_TEAM_SOLVED` or a later "<DEPT>_SOLVED"); null if none |
| cs_solved_at | First CS TEAM SOLVED (`SOLVED`) after `dept_solved_at`, or the first one at all when no department solved it; null if none |
| cs_to_follow_up_at | Every time the status became CS TO FOLLOW UP, oldest first; empty if never |
| void_at | When it became X. VOID TICKET (the latest time, if voided again); null if never |
| closed_reason | `void`, `cs_solved` or null, from the current status |
| chatId, threadId, account, caRecordId | The case it belongs to; null for a ticket without a chat |
| username, brand, amount | From the ticket |
| has_screenshot | Whether a file is attached to the ticket itself (not to a comment) |
| complete | false: something about this ticket could not be read |

- The five fields after `solved_at` come from `status_history` only. When it is null they are all null, `cs_to_follow_up_at` included: unknown, not "none".
- Times are ISO with `+08:00`. The ticket API itself answers in UTC; its day filters and the date in a ticket number are GMT+7.
- `author_type`: `rtn_agent` raised one of Retention's 250 newest tickets (or this one); `system` has no person or an automation name; everyone else is `department`. The ticket API gives no department for a comment's author.
- `is_internal` is null: the ticket API does not say.
- `ticketsNext`: send it back as `ticketsCursor` until it is null, even when a page is empty.
- `ticketsRetryAfter`: null, or the seconds to wait before asking for the next page. The page stopped early because the ticket system's limit is shared with agents (the export leaves them half). Nothing is missing.
- `ticketsIncomplete`: true when a ticket or the list could not be read. `tickets` is null when nothing could be read.

Code: `functions/_lib/ticket-timeline.js`. GET calls only, with the server's read key. A ticket is kept 5 minutes per isolate.

## Retention and recovery

**Changed 1 January 2027: this clean-up deletes no cases any more.** It handles the logs, the Blast audit log and the pictures. Old rows of Customer Approaching are deleted only by the clean-up Worker, after they are proven to be saved (`AUTO-CLEAN-GUIDE.md`); `/qa-export` goes on giving them from the copy.

**For the reader of `/qa-export`: the record ID (`recordId`) is the key.** The cases come from the table first and then from the copies. A row that is deleted between two pages can come twice, with the same record ID. Keep one line for each record ID: a second one replaces the first. Never count both.

**Changed 29 December 2026 (user decision): the Bonus Claim Log is kept for good.** The cleanup no longer reads or deletes any of its rows; what is said about claims below is history. Everything else stays at 90 days.

**Changed 19 December 2026 (user decision): retention is 90 days, not 45, and deletion is automatic.** `RETENTION_DAYS` in `functions/_lib/case-context.js` is the one setting (the Blast audit log and the widget's local cache use the same 90 days). `.github/workflows/retention-cleanup.yml` runs `node scripts/qa-maintenance.mjs --apply` every day at 04:00 Malaysia time (20:00 UTC) against the production site, for all five scopes: Customer Approaching rows, Bonus Claim Log rows, KV logs, Blast audit entries and ticket images. Deletion cannot be undone.

- Setup: add the repository secret `SCAN_KEY` in GitHub (Settings > Secrets and variables > Actions), with the same value as the Pages variable `SCAN_KEY`. Without it every run fails and deletes nothing.
- Preview: Actions > retention cleanup > Run workflow, leaving "apply" unticked, prints the counts that would be deleted. Do this once before the first scheduled run.
- Stop: Actions > retention cleanup > Disable workflow.
- A run prints one line of counts, for example `{"dryRun":true,"counts":{"cases":120,"claims":80,"kv":0,"images":3},"pages":14,"unfinished":[]}`. It stops at 300 pages; if that is reached the run still passes, shows a yellow warning naming the scopes it did not finish, and (when deleting) the next day's run carries on. A preview reads large pages because it only counts; a deleting run handles 100 Lark rows per table per request.
- A failed run (red in Actions) means an error, not the page limit: what it had already deleted stays deleted, and the next day's run tries again. The first preview on 19 December 2026 hit the old 100-page limit, which then counted as a failure and printed no counts; that is what this paragraph replaced.
- KV records written before this change were stored with a 45-day expiry and still disappear at 45 days unless the app updates them; records written after it are kept 90 days. `/qa-export` now returns up to 90 days and reports `retentionDays: 90`.
- Still unverified when deletion was switched on: whether Birthday Bonus `Claimed` history and Lark reports or views survive the deletion of old Customer Approaching rows, and a ticket still open after 90 days loses its pictures. The user chose to enable all scopes knowing this.

The original notes follow; where they say 45 days, read 90.

`POST /qa-retention`, protected by existing `x-scan-key`, defaults to dry-run. Mutation requires JSON `apply: true`. It uses bounded pages and returns per-scope cursors. It is separate from export and agent polling.

Expiry is 45 days after record creation for every tier, including incomplete cases. The operation checks native creation time again immediately before deletion. It covers CA rows, Bonus Claim Log rows, recognized app log/recovery KV prefixes, and expired app-owned `tickets/` R2 image objects. Source P&L/eligibility tables, original LiveChat conversations, and the external ticket system are not deleted. Training records are skipped. Image removal means old ticket image links expire too.

KV log updates preserve the original retention clock. The browser's case cache keeps its existing seven-day idle limit and now also has an absolute 45-day limit; expired local entries are removed when the app next runs. Restored cases use their recorded creation time. An offline browser cannot be remotely purged.

After review and deployment, configure a secure off-peak scheduler to run:

```sh
node scripts/qa-maintenance.mjs
node scripts/qa-maintenance.mjs --apply
```

The first command previews; the second applies. They read configuration only from the environment. Run preview first and review counts. The runner follows unfinished cursors, stops on failures/warnings or its page budget, and prints only aggregate counts. Schedule repeated runs and monitor failures; physical deletion occurs on a successful maintenance run, not at an exact millisecond. When this was written no scheduler was installed (one now exists, see the top of this section) and no maintenance command had been run against production. A missing scheduler means Lark/R2 physical deletion will not happen automatically, although export still excludes expired records and KV TTLs still apply.

## Attached merge script review — not executed

Reviewed `merge-inquiry-options.mjs` as supplied. The Bitable route/payload shapes are consistent with the official SDK: record search, `batch_get` returning `records`, `batch_update` accepting `records`, and full field-property replacement. The script handles HTTP 429 and Lark 1254290, uses small batches, rereads rows, and saves pre-write Inquiry values.

Required fixes/operating constraints before running it:

1. Remove the three Free Spin deletion mappings while that decision is on hold. The current script would clear those tags and can leave an empty Inquiry.
2. It has no training-record/username guard. Add one before writes; a record-ID prefix check alone cannot identify every training row.
3. A reread is not compare-and-swap. An agent edit between `batch_get` and `batch_update` can still be lost. The final no-old-option scan and field PUT have the same race. Pause affected writes/automations for the operation.
4. Check every requested batch-get ID against returned, forbidden, and absent IDs. Stop on partial coverage; otherwise the script can report completion while skipping inaccessible records.
5. Validate HTTP success, returned record coverage, token expiry, and write conflicts, not only `data.code`. Retry transient write conflicts with a fresh read; do not blindly replay a stale whole-cell replacement.
6. Save the backup through an atomic temporary-file rename before each write. The current backup begins as an ID-only list and is then overwritten; interruption during that overwrite can damage the recovery file. Record IDs are operational data: keep the backup outside git.
7. Its standalone requests bypass this app's shared queue. Do not run it concurrently with normal app traffic. The app's canonical normalizer does not make the migration race-free.

References: [official Lark Bitable SDK models](https://raw.githubusercontent.com/larksuite/oapi-sdk-go/v3_main/service/bitable/v1/model.go), [official filter examples](https://github.com/larksuite/openclaw-lark/blob/main/skills/feishu-bitable/references/examples.md). Date filtering uses `isGreater`/`isLess` and native millisecond checks; date fields do not support numeric `isGreaterEqual`. Lark client tokens and `automatic_fields` are supported by the SDK.

## Review/deployment follow-up

### Birthday history follow-up — 4 December 2026

- Birthday eligibility additionally reads the existing Birthday Bonus table through the shared Lark helpers. Match username and brand; `Claimed = 1` plus `Time of Inspection` in the current Malaysia year means already claimed. A claimed inspection less than three days old also blocks across New Year, preserving the 31 December rule. Existing Customer Approaching checks remain in place.
- An unclaimed Check amount row does not block. Missing history fields, failed reads, or invalid inspection dates on claimed rows prevent birthday claiming until history can be verified. The Check amount endpoint rechecks before uploading or updating a row; the widget cannot reuse a positive amount after a failed check.
- No new fields, tables or environment variables. Existing `LARK_TABLE_BIRTHDAY`, `Claimed`, and `Time of Inspection` are used. Client release/cache version: `20261204-1`.
- This fix is on `fix/birthday-claimed-history`, not deployed. It does not enable or alter cleanup. Before enabling deletion, verify that Birthday `Claimed` and its inspection date survive deletion of linked CA records; a lookup/formula dependent on those records would still lose history. Reporting, workflow links and open-ticket image retention remain separate unresolved concerns.
- Fake tests cover claimed/unclaimed rows, matching, Malaysia dates, cross-year expiry, invalid dates, empty CA history, preview/training isolation and stale widget amounts. The full suite passed 1,054 tests before the additional lookup integration test; all six new history tests pass separately. Queue suite: 112 passed. Workers runtime smoke passed.

- Owner confirms the existing/new Lark schema and environment names above are configured before rollout. Missing fields warn rather than block agent actions.
- Free Spin automation check/deletion remains unresolved; no removal is included.
- Owner chooses/enables the off-peak maintenance schedule after approving deployment.
- No historical backfill or guessing of missing metadata is included.
- Client release is bumped because inquiry choices and Non-VVIP/Unknown behavior change. Main and both Durable Object implementation copies are untouched.

## Verification — 4 December 2026 (Malaysia)

- `node --test functions/*.test.js tests/*.test.mjs`: **1,049 passed, 0 failed**.
- `node --no-warnings --test claude-lookup-review/proposal/worker-v2/gate.test.mjs`: **112 passed, 0 failed**.
- `node scripts/runtime-smoke.mjs`: **passed** in the local Workers runtime, using the repository's pinned Wrangler version. A temporary local launcher bridged this machine's pnpm installation to the script's expected npx command; it is not committed.
- Both Durable Object implementation files have identical SHA-256 hashes. No queue Worker deployment is required.
- `git diff --check`: passed. Tests used fake services; no real LiveChat, Lark, ticket, KV, or R2 writes were performed. The migration script was read only.
