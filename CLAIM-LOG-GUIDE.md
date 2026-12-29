# Go-live guide: Bonus Claim Log

New claims and undos go to a database and to a Lark Sheet. The old Base table is still written to until you stop it. No row of the Base table is ever changed or deleted.

You do not need to switch any branch. Every command has the full folder in it. Run them in PowerShell, one at a time, at a quiet time. They work in the old Windows PowerShell (5.1) too.

## 1. Let the Lark app use sheets
In the Lark developer console, give the app the permission **View, comment, edit, and manage Sheets**, and publish the new version of the app. (Part 2 needs the same permission. Do it once.)

## 2. Use the sheet you have
There is no new sheet to make. Both logs are in ONE Lark Sheet file, each with its own tab:

| Tab | For |
|---|---|
| `Inquiry Log 1` | Player Inquiry (Part 2) |
| `Claim Log 1` | Bonus Claim Log |

- Open the file, then Share, add the document app, and give it **can edit**. Once is enough for both logs.
- Leave `Claim Log 1` empty and do not change its name. The app writes the 11 headers itself.
- The claim log never reads or writes `Inquiry Log 1`. If it cannot find `Claim Log 1`, or something else is in it, it stops and writes nothing.
- Only when `Claim Log 1` is full, the app makes `Claim Log 2` in the same file.

## 3. Deploy the Worker
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\claim-log\claim-server"
```
**You should see:** an address that starts with `https://rtn-claim-log.` and ends with `workers.dev`. Write it down. You find it again in Cloudflare: Workers & Pages, rtn-claim-log, Domains.

## 4. Set the Worker's secrets
Each command asks for the value. `CLAIM_LOG_SECRET` is a new random text of 32 characters or more. Do not use `PROFILE_SECRET` again.
```powershell
npx.cmd wrangler secret put CLAIM_LOG_SECRET --name rtn-claim-log
```
```powershell
npx.cmd wrangler secret put LARK_APP_ID --name rtn-claim-log
```
```powershell
npx.cmd wrangler secret put LARK_APP_SECRET --name rtn-claim-log
```
The base token has 27 characters:
```powershell
npx.cmd wrangler secret put LARK_BASE_APP_TOKEN --name rtn-claim-log
```
The ID of the Bonus Claim Log table. It starts with `tbl`:
```powershell
npx.cmd wrangler secret put LARK_TABLE_BONUS_CLAIM_LOG --name rtn-claim-log
```
The link of the Lark Sheet file from step 2. It must have `/sheets/` in it:
```powershell
npx.cmd wrangler secret put LARK_SHEET_CLAIM_LOG --name rtn-claim-log
```
**You should see:** "Success" each time. `<address>/health` in the browser says `{"ok":true}`.

## 5. Set up test-1
In Cloudflare, project test-1, Production, add two settings. They do nothing until the new code is merged.

| Name | Value |
|---|---|
| `CLAIM_LOG_URL` | the address from step 3 |
| `CLAIM_LOG_SECRET` (type: Secret) | the same text as in step 4 |

**Check the setup.** This only looks. It writes nothing:
```powershell
$env:CLAIM_LOG_URL = Read-Host "Worker address"
```
The secret stays hidden while you type or paste it:
```powershell
$env:CLAIM_LOG_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "CLAIM_LOG_SECRET" -AsSecureString))).Password
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\claim-log\scripts\claim-log.mjs" --setup
```
**You should see:** three lines with OK, the number of rows of the Base table, and `Nothing was written.` Send this text to Claude. There is no key and no player in it.
**If it is wrong:** `NOT OK` says which secret to look at. "The Worker refused the secret" means you typed another `CLAIM_LOG_SECRET` than in step 4.

Then tell Claude that steps 1 to 5 are done. Claude merges after your OK, and test-1 deploys. From then on new claims go to the database and to the Base table.

## 6. Copy the old rows and check
In a new PowerShell window, first set the address and the secret again (the first two commands of the check in step 5).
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

## Old claims (July to December 2026)
History only, from the 6 monthly tables. They get their own table in the database and the tab `Old Claims 1` in the same Lark Sheet file. The Bonus Claim Log, its check, QA export, Player Profile, P&L and all Base tables stay as they are.

### A. Test: can the tables be read?
Set the three Lark keys in this window. They stay hidden, and are gone when you close the window:
```powershell
$env:LARK_APP_ID = (New-Object System.Net.NetworkCredential("", (Read-Host "LARK_APP_ID" -AsSecureString))).Password
```
```powershell
$env:LARK_APP_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "LARK_APP_SECRET" -AsSecureString))).Password
```
The base token has 27 characters:
```powershell
$env:LARK_BASE_APP_TOKEN = (New-Object System.Net.NetworkCredential("", (Read-Host "LARK_BASE_APP_TOKEN" -AsSecureString))).Password
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\old-claims\scripts\old-claims.mjs" --test
```
**You should see:** six lines with `OK`. An error shows the Lark error code. Send it to Claude.

### B. Dry run
It needs `CLAIM_LOG_URL` and `CLAIM_LOG_SECRET` in the same window (step 5). It reads all six tables, so do it at a quiet time. It writes nothing:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\old-claims\scripts\old-claims.mjs"
```
**You should see:** the numbers of each month next to the expected ones, and `OK` or `DIFFERENT`. `Without an agent name` should be 0 (an empty Agent Name is filled from the column `PIC.`, then `PIC`). Send this text to Claude. There is no key and no player in it.

### C. Import
Only after your OK. First deploy the Worker again, because the import is new in it. test-1 needs no merge for this. The secrets stay as they are:
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\old-claims\claim-server"
```
Do the dry run again if the last one is older than 60 minutes. Then:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\old-claims\scripts\old-claims.mjs" --import
```
It shows the numbers again and asks for YES.
**You should see:** `ALL THREE MATCH.` Run it again if it stopped halfway. It adds only what is missing.

Compare the tables, the database and the sheet at any time. This writes nothing:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\old-claims\scripts\old-claims.mjs" --check
```

## If something goes wrong
Remove `CLAIM_LOG_URL` from test-1 and deploy again. The site then writes to the Base table by itself, as before. Lines that were saved meanwhile stay in the database, and lines from the Base table still go into it.
