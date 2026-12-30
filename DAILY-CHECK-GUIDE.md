# Go-live guide: inquiry catch-up and daily check

Two things, both in the Player Profile Worker:
- **Missing inquiries.** A case that was saved before its player had a Player Profile row is added later, with the time of the case.
- **Total Claim too low.** A new Player Profile row whose Total Claim is lower than the claims in the claim database goes on the problem list. No total is ever changed.

Run the commands in PowerShell, one at a time, at a quiet time. They work in the old Windows PowerShell (5.1). No branch has to be switched: every command has the full folder in it.

**The order:** claim Worker, Player Profile Worker (check OFF), dry run, `--add`, merge, check ON. The site that is live now works with both new Workers, so there can be days between the steps.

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
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\profile-inquiry-catchup\claim-server"
```
**You should see:** an address that starts with `https://rtn-claim-log.`. Nothing changes for the agents.

## 2. Deploy the Player Profile Worker
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\profile-inquiry-catchup\profile-server"
```
**You should see:** `DAILY_CHECK: "off"` in the list, and the address `https://rtn-player-profile.mextest67.workers.dev`. The daily check is still OFF.

## 3. Dry run
Use one window for steps 3 and 4. The secret stays hidden while you paste it:
```powershell
$env:PROFILE_SERVER_URL = "https://rtn-player-profile.mextest67.workers.dev"
```
```powershell
$env:PROFILE_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "PROFILE_SECRET" -AsSecureString))).Password
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\profile-inquiry-catchup\scripts\inquiry-catchup.mjs"
```
**You should see:** the missing cases and players for each brand (about 9 cases and 8 players on 30/12), the old lines (91,846 lines and 108,340 inquiries), the Player Profile rows with a total that is too low, the claim lines without a row in Customer Approaching (8 lines and RM126 on 30/12), and "DRY RUN: nothing was written". Send this text to Claude. There are no usernames in it.
**If it is wrong:** "LOOK" is something to ask Claude about before you go on. "The claim log Worker is still the old version": do step 1. "The profile Worker is still the old version": do step 2.

## 4. Add the missing cases
If the dry run is older than 60 minutes, do step 3 again first.
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\profile-inquiry-catchup\scripts\inquiry-catchup.mjs" --add
```
Compare the numbers and type `YES` in capital letters. Any other answer stops it, and nothing is written. It also stops by itself above 30 cases, or when the old lines are not all in the database.
**You should see:** "Added: ...", "Written to the sheet and the table." and "Checked again: nothing is missing."
**If it stops half-way:** run the same command again. Nothing counts twice.

## 5. Merge
Tell Claude that steps 1 to 4 are done. Claude merges after your yes, and test-1 deploys the admin page. Agents see no change and get no "New version available".
**You should see:** "Daily check: OFF." on the admin page, section Player Profile.

## 6. Turn the daily check ON
In `profile-server\wrangler.jsonc` of the folder `profile-inquiry-catchup`, change `"DAILY_CHECK": "off"` to `"DAILY_CHECK": "on"` and save the file. Then do step 2 again.
**You should see:** within an hour, "Daily check: ON, next (date) 17:00" on the admin page. It starts at the next 17:00.
Then tell Claude, so the "on" is saved in the repo too. Without that, a later deploy from `main` turns the daily check off again.

## How to switch it off
Change `"DAILY_CHECK"` back to `"off"` and do step 2 again. What was added stays. Warnings that are listed stay until you press "OK, seen". For a problem with the daily check only, this is enough.

## How to go back to the old Workers
You need the old version IDs of step 0. Always go back with the Player Profile Worker first, then the claim Worker. Put the old ID in the place of `OLD-VERSION-ID`:
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-player-profile --message "back to the old version"
```
```powershell
npx.cmd wrangler rollback OLD-VERSION-ID --name rtn-claim-log --message "back to the old version"
```
**You should see:** the old version ID with 100%. It works at once, without a merge.
- It changes only the code. Claims, inquiries and the databases stay as they are, and what `--add` added stays counted.
- One Worker can go back alone. With the old claim Worker and the new Player Profile Worker, only the daily check and the dry run stop, with "The claim log Worker is still the old version".
- Press "OK, seen" on the daily check's warnings before you go back. The old version shows them, but cannot take them off the list. They do no harm.
- You can also do it in Cloudflare: Workers & Pages, the Worker, Deployments, the three dots next to the old version, Rollback.

## The warnings
- **Retry:** reads the total in Lark again. If you corrected it, the line goes away.
- **OK, seen:** takes the line off. It comes back only when more is missing than you saw.
- **Claims without a player:** new claims only. The claim's row in Customer Approaching was not found, or has no username. The app does not guess whose it is. An old claim has its username in the claim database and is never listed here.

- **A claim whose row has no amount or no tick:** the claim is in the claim database, but its row in Customer Approaching is not complete. Fill in the row in Lark; the line goes away with the next check. "OK, seen" takes it off for good.

## A new Customer Approaching table
Put its ID first in `DAILY_CHECK_TABLES` in `profile-server\wrangler.jsonc`, keep the old one after a comma, and do step 2 again. If you forget it, the admin page shows a red box, "The daily check finds no new cases in Customer Approaching", at the first 17:00 after 24 hours without a new case. Nothing is lost: the check looks 7 days back. The box goes away with the next daily check, or right after a dry run.
