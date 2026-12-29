# Go-live guide: Bonus Claim Log

New claims and undos go to a database and to a Lark Sheet. The old Base table is still written to until you stop it. No row of the Base table is ever changed or deleted.

You do not need to switch any branch. Every command has the full folder in it. Run them in PowerShell, one at a time, at a quiet time.

## 1. Let the Lark app use sheets
In the Lark developer console, give the app the permission **View, comment, edit, and manage Sheets**, and publish the new version of the app. (Part 2 needs the same permission. Do it once.)

## 2. Make the sheet
Make a new, empty Lark Sheet, for example "VIP RTN - Bonus Claim Log". Open Share, add the document app, and give it **can edit**. Copy the link. It must have `/sheets/` in it.
The app makes its own tab, "Claim Log 1". Do not rename or delete that tab. Sorting and filtering are fine.

## 3. Deploy the Worker
```powershell
npx wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\claim-log\claim-server"
```
**You should see:** an address that starts with `https://rtn-claim-log.` and ends with `workers.dev`. Write it down.

## 4. Set the Worker's secrets
Each command asks for the value. `CLAIM_LOG_SECRET` is a new random text of 32 characters or more. Do not use `PROFILE_SECRET` again.
```powershell
npx wrangler secret put CLAIM_LOG_SECRET --name rtn-claim-log
```
```powershell
npx wrangler secret put LARK_APP_ID --name rtn-claim-log
```
```powershell
npx wrangler secret put LARK_APP_SECRET --name rtn-claim-log
```
The base token has 27 characters:
```powershell
npx wrangler secret put LARK_BASE_APP_TOKEN --name rtn-claim-log
```
The ID of the Bonus Claim Log table. It starts with `tbl`:
```powershell
npx wrangler secret put LARK_TABLE_BONUS_CLAIM_LOG --name rtn-claim-log
```
The link of the new sheet:
```powershell
npx wrangler secret put LARK_SHEET_CLAIM_LOG --name rtn-claim-log
```
**You should see:** "Success" each time. `<address>/health` in the browser says `{"ok":true}`.

## 5. Set up test-1
In Cloudflare, project test-1, Production, add two settings. They do nothing until the new code is merged.

| Name | Value |
|---|---|
| `CLAIM_LOG_URL` | the address from step 3 |
| `CLAIM_LOG_SECRET` (type: Secret) | the same text as in step 4 |

Then tell Claude that steps 1 to 5 are done. Claude merges after your OK, and test-1 deploys. From then on new claims go to the database and to the Base table.

## 6. Copy the old rows and check
```powershell
$env:CLAIM_LOG_URL = Read-Host "Worker address"
```
```powershell
$env:CLAIM_LOG_SECRET = Read-Host "CLAIM_LOG_SECRET" -MaskInput
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\claim-log\scripts\claim-log.mjs" --start
```
**You should see:** the rows and the total amount of the Base table, the database and the sheet, per month, and then `ALL THREE MATCH.` Type YES, and QA export reads the database from then on.
**If it is wrong:** `THEY DO NOT MATCH YET` lists the lines. Nothing is switched. Run the same command again. It adds only what is missing. If it still does not match, send the text to Claude.

## 7. During the test period
Run the check when you like. It changes nothing in the Base table:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\claim-log\scripts\claim-log.mjs"
```
It also says when the sheet's tab and the Base table are full. Rows that you delete in the Base table (for example `zz` test rows) stay in the database and the sheet; the check lists them. In the sheet, do not change or delete lines: the check would show them as different.

## 8. Stop writing to the Base table
**Before this**, the Player Profile top-up must read the database, and nothing of your own (Google scripts, Lark views, automations) may still need the Base table. Ask Claude for that change first.
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\claim-log\scripts\claim-log.mjs" --stop-base
```
It does the check first and asks for YES. To go back, use `--start-base`. The lines the Base table missed are then written too.

**The second site** (live-chat-widget.96ghq.com) goes on writing its own claims to the Base table, and the database picks them up. But that site no longer sees claims from test-1. If an agent undoes a test-1 claim there, no undo line is written. So let everybody use test-1 first, or let the owner of that site add the two settings of step 5. Until then, an agent should not work the same case on both sites.

## If something goes wrong
Remove `CLAIM_LOG_URL` from test-1 and deploy again. The site then writes to the Base table by itself, as before. Lines that were saved meanwhile stay in the database, and lines from the Base table still go into it.
