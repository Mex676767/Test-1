# Go-live guide: automatic clean-up of Customer Approaching

Lark takes 20,000 rows in one table. This clean-up deletes the oldest rows of Customer Approaching before it is full, but only rows that are proven to be saved everywhere else. Every row is copied first, and the copy is kept for good.

- **What stays:** the newest 8,000 rows, rows of the last 24 hours, rows with the Status Activated for 14 days, and every row with something that is not saved (the dry run says which and why).
- **How much:** at most 11,000 rows in one run. By itself it starts only at 19,000 rows.
- **When:** never between 15:00 and 17:45.
- **What a delete means:** the row is gone from Lark for good. The copy is in the database of the clean-up Worker. There is no button that puts it back.

Run the commands in PowerShell, one at a time, at a quiet time and never between 15:00 and 17:45. They work in the old Windows PowerShell (5.1).

**The order:** Player Profile Worker, claim Worker, clean-up Worker (OFF), settings and merge, dry run, 500 rows by hand, ON. There can be days between the steps. Every step needs your own yes.

## 0. Before you start
Write down the old versions. You need them only to go back (the last one of each list, with 100%):
```powershell
npx.cmd wrangler deployments list --name rtn-player-profile
```
```powershell
npx.cmd wrangler deployments list --name rtn-claim-log
```

## 1. Deploy the Player Profile Worker
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\profile-server"
```
**You should see:** `DAILY_CHECK: "on"` and `PROFILE_BONUS_DATES: "on"` in the list. If one of them says "off", stop and tell Claude. Nothing changes for the agents.

## 2. Deploy the claim Worker
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\claim-server"
```
**You should see:** an address that starts with `https://rtn-claim-log.`. Nothing changes for the agents.

## 3. Deploy the clean-up Worker (new, OFF)
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\cleanup-server"
```
**You should see:** `CASE_CLEANUP: "off"` in the list, and an address that starts with `https://rtn-case-cleanup.`. Write the address down.

Then its four secrets. Each command asks for the value. `CLEANUP_SECRET` is a new random text of 32 characters or more: make it in your password manager and do not use another secret again. The three Lark values are the same as on the site.
```powershell
npx.cmd wrangler secret put CLEANUP_SECRET --name rtn-case-cleanup
```
```powershell
npx.cmd wrangler secret put LARK_APP_ID --name rtn-case-cleanup
```
```powershell
npx.cmd wrangler secret put LARK_APP_SECRET --name rtn-case-cleanup
```
```powershell
npx.cmd wrangler secret put LARK_BASE_APP_TOKEN --name rtn-case-cleanup
```
**You should see:** "Success" each time.

## 4. Settings and merge
In Cloudflare, project test-1, Production, add two settings:

| Name | Value |
|---|---|
| `CLEANUP_SERVER_URL` | the address from step 3 |
| `CLEANUP_SECRET` (type: Secret) | the same text as in step 3 |

Then tell Claude. Claude merges after your yes. Agents see no change and get no "New version available".
**You should see:** on the admin page, section Player Profile, a line that starts with "Clean-up of Customer Approaching: OFF".
**The merge must come before the first delete.** With the new code, QA export, the QA tab and the ticket list also show the deleted rows.

## 5. Dry run
Use one window for steps 5 and 6. The secret stays hidden while you paste it:
```powershell
$env:CLEANUP_SERVER_URL = Read-Host "Worker address"
```
```powershell
$env:CLEANUP_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "CLEANUP_SECRET" -AsSecureString))).Password
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\scripts\case-cleanup.mjs"
```
**You should see:** the number of rows, how many can be deleted, how many stay and why, and "DRY RUN: nothing was copied and nothing was deleted." It deletes nothing. Send this text to Claude. There is no key and no player in it.

## 6. The first delete, by hand: 500 rows
Only after QA looked at the dry run and you said yes.

First set the Worker to "dry": in `cleanup-server\wrangler.jsonc` of the folder `auto-clean`, change `"CASE_CLEANUP": "off"` to `"CASE_CLEANUP": "dry"`, save, and do the first command of step 3 again. Then do step 5 again, because the dry run may not be older than 60 minutes. Then:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\scripts\case-cleanup.mjs" --delete
```
Compare the numbers and type `YES` in capital letters. Any other answer stops it, and nothing is deleted. **This cannot be undone.**
**You should see:** "FINISHED. 500 rows deleted, 500 copied, 0 were already gone."
Then let QA check the export, the QA tab and the Player Profile before you go on.

To look at any time (it starts nothing):
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\scripts\case-cleanup.mjs" --status
```

## 7. Turn it ON
In the same file change `"CASE_CLEANUP"` to `"on"`, save, and do the first command of step 3 again. From then on it counts every hour, and from 19,000 rows on it deletes by itself. It does this only when one delete by hand (step 6) was finished.
Then tell Claude, so the "on" is saved in the repo too. Without that, a later deploy from `main` turns it off again.

## Stop it
This stops a run that is going on. What was deleted stays deleted:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\scripts\case-cleanup.mjs" --stop
```
To switch it off for good: set `"CASE_CLEANUP"` back to `"off"` and do the first command of step 3 again. Leave the two settings on the site as they are: the lists need them to show the deleted rows.

## Save the copy on your computer
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\scripts\case-cleanup.mjs" --save-copy
```
The file is in your user folder. Player names are in it: keep it private and never put it in the project folder.

## Never do this after the first delete
- Never delete the Worker `rtn-case-cleanup`. The only copy of the deleted rows is in it.
- Never remove `CLEANUP_SERVER_URL` or `CLEANUP_SECRET` from the site.
- Five old scripts need every row and now stop by themselves: `profile-topup.mjs`, `inquiry-import.mjs`, `inquiry-left-out.mjs`, `bonus-dates.mjs` and `old-claims.mjs`. If one is still needed (for example the import of April to June), run it before step 6.
- Do not go back to the old Player Profile Worker or the old claim Worker. Before the first delete you can, in this order. Put the old ID of step 0 in the place of `OLD-VERSION-ID`:
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-player-profile --message "back to the old version"
```
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-claim-log --message "back to the old version"
```

## When the admin page shows a warning
- **"... rows, and only ... of them can be deleted":** too many rows are not saved yet. Look with `--status` which reason has the most rows, and tell Claude. Lark stops at 20,000.
- **"... nothing is deleted by itself":** step 6 or step 7 was not done.
- **"The last clean-up stopped":** nothing is lost. It tries again by itself. If the warning is still there the next day, send it to Claude.
