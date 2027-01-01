# Go-live guide: automatic clean-up of Customer Approaching

Lark takes 20,000 rows in one table. This clean-up deletes the oldest rows of Customer Approaching before it is full, but only rows that are proven to be saved everywhere else. Every row is copied first, and the copy is kept for good.

- **What stays:** the newest 8,000 rows, rows of the last 24 hours, rows with the Status Activated for 14 days, and every row with something that is not saved (the dry run says which and why).
- **How much:** at most 11,000 rows in one run. By itself it starts only at 19,000 rows.
- **When:** never between 15:00 and 17:45.
- **What a delete means:** the row is gone from Lark for good. The copy is in the database of the clean-up Worker. There is no button that puts it back.
- **Keys:** you do not paste any key, and there is no new setting on the site.

Run the commands in PowerShell, one at a time, at a quiet time and never between 15:00 and 17:45. They work in the old Windows PowerShell (5.1). Every step needs your own yes. There can be days between the steps.

## 0. Before you start
1. **The import jobs are finished:** April to June, the inquiries, and Grace Activated. After the first delete they cannot run any more.
2. **The folder has everything:** other work changes the same Workers. Ask Claude: "Does the folder auto-clean have all of main and the import jobs?" Deploy only after a yes from Claude. Otherwise one deploy takes the other one back.
3. Write down the old versions. You need them only to go back (the last one of each list, with 100%):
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
**You should see:** `DAILY_CHECK` is "on" and `PROFILE_BONUS_DATES` is "on". If one of them says "off", stop and tell Claude. Nothing changes for the agents.

## 2. Deploy the clean-up Worker (OFF)
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\cleanup-server"
```
**You should see:** `CASE_CLEANUP` is "off" and `CLEANUP_RUN` is "off". It asks for no secret and has no address.

## 3. Deploy the claim Worker
This one must come after step 2, because it is connected to the clean-up Worker.
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\auto-clean\claim-server"
```
**You should see:** `CLAIM_LOG` and `CASE_CLEANUP_OBJECT` in the list. Claims go on as always.

## 4. Merge
Tell Claude. Claude merges after your yes. Agents see no change and get no "New version available".
**You should see:** on the admin page, section Player Profile, a line that starts with "Clean-up of Customer Approaching: OFF".
**Steps 1 to 3 must come before the merge.** The new site asks the claim Worker for the deleted rows. An older claim Worker does not know this, and then the QA lists show an error.
**The merge must come before the first delete.** With the new code, QA export, the QA tab and the ticket list also show the deleted rows.

## 5. Dry run
Open the log in its own window and leave it open. Every 5 minutes it shows how far it is, or the result:
```powershell
npx.cmd wrangler tail rtn-case-cleanup --format pretty
```
In the file `cleanup-server\wrangler.jsonc` of the folder `auto-clean`, change `"CLEANUP_RUN": "off"` to `"CLEANUP_RUN": "dry 1"`. Save, and do the command of step 2 again.

**You should see** in the log: first `RUNNING`, later how many rows can be deleted, how many stay and why, and "DRY RUN: nothing was copied and nothing was deleted." Send this text to Claude. There is no key and no player in it.

Each text runs once. For another dry run use the next number: `dry 2`, then `dry 3`.

## 6. The first delete, by hand: 500 rows
Only after QA looked at the dry run and you said yes.

1. In the same file change two settings: `"CASE_CLEANUP": "dry"` and `"CLEANUP_RUN": "dry 2"`. Save, and do the command of step 2 again. The dry run must be new, because its number is good for 60 minutes only.
2. Wait for the result in the log. At the end is the text for the delete, for example `delete 4821`.
3. Compare the numbers with the first dry run. Then put the text in the file, for example `"CLEANUP_RUN": "delete 4821"`. Save, and do the command of step 2 again. **This cannot be undone.**

**You should see:** `FINISHED`, and "500 rows deleted, 500 copied, 0 were already gone." The number can be a little lower: a row that an agent changed just then stays.
4. Put `"CLEANUP_RUN": "off"` back in the file. If you forget it, nothing happens: a text that ran does not run again.

Then let QA check the export, the QA tab and the Player Profile before you go on.

## 7. Turn it ON
In the same file change `"CASE_CLEANUP"` to `"on"`, save, and do the command of step 2 again. From then on it counts every hour, and from 19,000 rows on it deletes by itself. It does this only when one delete by hand (step 6) was finished.
Then tell Claude, so the "on" is saved in the repo too. Without that, a later deploy from `main` turns it off again.

## Stop it
- **A run by hand:** set `"CLEANUP_RUN"` to `"off"`, save, and do the command of step 2 again. It stops within 5 minutes.
- **Everything, at once:** set `"CASE_CLEANUP"` to `"off"` too. Then nothing more is deleted.

What was deleted stays deleted.

## Never do this after the first delete
- Never delete the Worker `rtn-case-cleanup`. The only copy of the deleted rows is in it.
- Never remove `CLAIM_LOG_URL` or `CLAIM_LOG_SECRET` from the site. Without them the lists do not show the deleted rows.
- Five old scripts need every row and now stop by themselves: `profile-topup.mjs`, `inquiry-import.mjs`, `inquiry-left-out.mjs`, `bonus-dates.mjs` and `old-claims.mjs`.
- Do not go back to the old Player Profile Worker or the old claim Worker.

## Go back, only before the first delete
First Claude takes the merge back, after your yes. Then, in this order. Put the old ID of step 0 in the place of `OLD-VERSION-ID`:
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-claim-log --message "back to the old version"
```
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-player-profile --message "back to the old version"
```

## When the admin page shows a warning
- **"... rows, and only ... of them can be deleted":** too many rows are not saved yet. Look on the admin page or in the log which reason has the most rows, and tell Claude. Lark stops at 20,000.
- **"... nothing is deleted by itself":** step 6 or step 7 was not done.
- **"The last clean-up stopped":** nothing is lost. It tries again by itself. If the warning is still there the next day, send it to Claude.
