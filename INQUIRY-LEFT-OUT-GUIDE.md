# Guide: players left out of the first inquiry copy

It adds the old inquiries of players who have a Player Profile row now, but have no old line in "Inquiry Log 1": from June 2026 to 28/12/2026 22:16.

**The order:** deploy the Player Profile Worker, dry run, `--add`, merge. Do it at a quiet time. The site that is live now works with the new Worker.

## 0. Write down the old version
You need it only to go back. Take the newest version ID (the last one, with 100%):
```powershell
npx.cmd wrangler deployments list --name rtn-player-profile
```

## 1. Deploy the Player Profile Worker
Skip steps 0 and 1 if you deployed it already: the change of the dates (30/12/2026) is only in the script.
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\unsaved-claims\profile-server"
```
**You should see:** `DAILY_CHECK: "on"` and `DAILY_CHECK_REPLACED` in the list. Nothing is added yet.

## 2. Set the addresses and keys
Use one PowerShell window for steps 2 to 4. What you paste for the secrets stays hidden.
```powershell
$env:PROFILE_SERVER_URL = "https://rtn-player-profile.mextest67.workers.dev"
```
```powershell
$env:PROFILE_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "PROFILE_SECRET" -AsSecureString))).Password
```
```powershell
$env:LARK_APP_ID = Read-Host "LARK_APP_ID"
```
```powershell
$env:LARK_APP_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "LARK_APP_SECRET" -AsSecureString))).Password
```
```powershell
$env:LARK_BASE_APP_TOKEN = (New-Object System.Net.NetworkCredential("", (Read-Host "LARK_BASE_APP_TOKEN" -AsSecureString))).Password
```

## 3. Dry run
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\unsaved-claims\scripts\inquiry-left-out.mjs"
```
**You should see:** the missing cases by brand and month, how many lines of each month have a real time and how many are month only, how many cases are left out because they are not certain, what will be in the sheet, a "List of cases" code, and "DRY RUN: nothing was written." Send this text to Claude and wait for the answer. There are no player names in it.
**If players do not have the same total in the sheet and the table:** it waits 6 minutes, reads both again, and says for each one if it was only the delay. Leave the window open.
**If June says NOT READ:** open June's table in Lark, copy the part of the address that starts with `tbl`, put it in here, and do step 3 again:
```powershell
$env:JUNE_TABLE = "tblXXXXXXXX"
```

## 4. Add them
If the dry run is older than 60 minutes, do step 3 again first.
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\unsaved-claims\scripts\inquiry-left-out.mjs" --add
```
It reads everything again and shows the numbers. If one number or one case is not the same as in the dry run, it stops by itself. Compare the numbers and type `YES` in capital letters. Any other answer stops it, and nothing is written.
**You should see:** "Checked:" with OK on every line, and "THEY MATCH." Leave the window open until then, about 10 to 20 minutes.
**If it stops half-way:** do step 3 and step 4 again. Only the rest is added.

## 5. Merge
Tell Claude that it says THEY MATCH. Claude merges after your yes. Agents see no change. Until the merge, deploy this Worker only from this folder.
The keys are gone when you close the PowerShell window.

## What is in the sheet
New lines at the bottom of "Inquiry Log 1", one for each inquiry. No old line is changed or moved.

| | Date | Time | Count | Case ID |
|---|---|---|---|---|
| September | 2026/09/01 | month only | 1 | yes |
| October | 2026/10/01 | month only | 1 | yes |
| June, July, August, November | "Created on" | "Created on" | 1 | yes |
| the same, "Created on" is empty | first day of the month | month only | 1 | yes |
| December | date of the case | time of the case | 1 | yes |

The old "month only" lines have no Case ID, and their Count can be higher. "Month only" lines never set Last Inquiry or Last Inquiry Time.

## How to go back
Put the old version ID of step 0 in the place of `OLD-VERSION-ID`:
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-player-profile --message "back to the old version"
```
Only the code goes back. The daily check stays on. Inquiries that were added stay counted: there is no command that takes them out. Each added line has its Case ID, and the script keeps the list of the added Case IDs on your computer, so Claude can find them if something is wrong.
