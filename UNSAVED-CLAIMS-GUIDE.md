# Go-live guide: claims whose row stayed empty

What it does:
- A claim or inquiry that Lark did not take stays with its own row and player. It is sent again until it is saved, also after the browser was closed.
- Remove is refused when the claim log has a claim for the row.
- The free bonus limit also counts claims that are only in the claim log.
- The daily check lists claims whose row has no amount or no tick at Claim Secret, and claims whose row is gone. It only lists them.

Run the commands in PowerShell, one at a time, at a quiet time. They work in the old Windows PowerShell (5.1).

**The order:** claim Worker, Player Profile Worker, merge. The claim Worker must go **before** the merge: without it the new site cannot ask it about a row, so Remove is refused, waiting claims stay waiting, and every lookup warns about the free bonus limit. The site that is live now works with both new Workers, so there can be days between the steps.

## 0. Write down the old versions
You need them only to go back. Take the newest version ID of each list (the last one, with 100%):
```powershell
npx.cmd wrangler deployments list --name rtn-claim-log
```
```powershell
npx.cmd wrangler deployments list --name rtn-player-profile
```

## 1. Deploy the claim Worker
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\unsaved-claims\claim-server"
```
**You should see:** an address that starts with `https://rtn-claim-log.`. Nothing changes for the agents.

## 2. Deploy the Player Profile Worker
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\unsaved-claims\profile-server"
```
**You should see:** `DAILY_CHECK: "on"` and `DAILY_CHECK_REPLACED` in the list. The next check at 17:00 also lists the empty rows.
**To see the list before that:** run the dry run (step 3 of `DAILY-CHECK-GUIDE.md`) with `unsaved-claims` in the place of `profile-inquiry-catchup`. It writes nothing. From now on deploy this Worker only from this folder, or from `main` after the merge.

## 3. Merge
Tell Claude that steps 1 and 2 are done. Claude merges after your yes. Agents get "New version available" and press the refresh button.

## A row that was replaced
When you approve a new row for a claim whose row is gone, put both IDs in `DAILY_CHECK_REPLACED` in `profile-server\wrangler.jsonc`: `"old id=new id, old id=new id"`, and do step 2 again. The claim then counts as on the new row. It is listed again only when the new row is empty or gone too.

## How to go back
The site: tell Claude to undo the merge. The Workers (first the site, then these):
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-player-profile --message "back to the old version"
```
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-claim-log --message "back to the old version"
```
Only the code goes back. Claims, rows and lists stay. Saves that still wait on the site are kept for 90 days and go on when the new version is back.
