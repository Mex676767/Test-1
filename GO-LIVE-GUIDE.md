# Go-live guide: Player Profile (Part 1) and Player Inquiry (Part 2)

Run the commands in PowerShell, one at a time. Nothing is on until you run the go-live scripts. They turn each part ON by themselves, and it stays ON; there are no ON/OFF buttons. Both of these scripts need a dry run of the last 60 minutes, show its numbers again, and wait until you type YES. Part 1 comes first. It is live since 29/12/2026.

**Before you start**
- Choose a quiet time.
- The deletion of old rows in Customer Approaching must be finished.
- Cloudflare: the free plan is enough. The old inquiries (91,846 lines) come into the app's database by themselves, a safe amount every night, so player search never stops.
- Keep the secret keys in your password manager. Never paste them in a chat.

---

## Part 1: Player Profile

### 1. Deploy the Worker
```powershell
cd "C:\Users\Mexha\Documents\ChatGPT\Livechat App"
```
```powershell
git switch feat/player-profile
```
```powershell
cd profile-server
```
```powershell
npx wrangler deploy
```
**You should see:** an address that ends with `workers.dev`. Write it down.
**If it is wrong:** "script rtn-lark-rate-queue not found" means you are in another Cloudflare account. Run `npx wrangler login` and choose the right one.

### 2. Set the Worker's secrets
Each command asks for the value. `PROFILE_SECRET` is a new random text of 32 characters or more. The others are the same values as on the site.
```powershell
npx wrangler secret put PROFILE_SECRET
```
```powershell
npx wrangler secret put LARK_APP_ID
```
```powershell
npx wrangler secret put LARK_APP_SECRET
```
```powershell
npx wrangler secret put LARK_BASE_APP_TOKEN
```
```powershell
npx wrangler secret put LARK_TABLE_BONUS_CLAIM_LOG
```
**You should see:** "Success" each time. Then open `<address>/health` in the browser: it says `{"ok":true}`.

### 3. Set up both sites
In Cloudflare, on **both** sites (test-1 and live-chat-widget.96ghq.com), add these settings:

| Name | Value |
|---|---|
| `PROFILE_SERVER_URL` | the address from step 1 |
| `PROFILE_SECRET` | the same text as in step 2 |
| `LARK_TABLE_PROFILE_TC` | `tblO1cEAauDvqN6q` |
| `LARK_TABLE_PROFILE_ZYRA` | `tbll61ZM9rgj2QoA` |
| `LARK_TABLE_AGENT_LOGINS` | the ID of the table "Livechat App Agent Logins" (it starts with `tbl`). If a site has this setting already, leave it as it is. |

Then tell Claude that steps 1 to 3 are done on both sites. Claude merges Part 1 into `main`, and the sites deploy.
**You should see:** agents get the "New version available" notice once, and then work as before. People with the role Leader also get the QA tab. The admin page has a section "Player Profile" that says "Not live yet". **Check this on both sites.** If the second site still shows the old version, deploy it by hand.
**If it is wrong:** "server is not set up yet" means a setting is missing, or the site was not deployed after you added it. If a Leader does not get the QA tab, check `LARK_TABLE_AGENT_LOGINS` on that site, and the Role in that table.

### 4. Dry run
```powershell
cd "C:\Users\Mexha\Documents\ChatGPT\Livechat App"
```
```powershell
git switch feat/player-profile
```
```powershell
$env:PROFILE_SERVER_URL = Read-Host "Worker address"
```
```powershell
$env:PROFILE_SECRET = Read-Host "PROFILE_SECRET"
```
Only if there is more than one Customer Approaching table (the table in use first):
```powershell
$env:CA_TABLES = "tblNEW,tblrvDBbsHjdJ5QX"
```
```powershell
node scripts/profile-topup.mjs
```
**You should see:** "DRY RUN: nothing was written", a table per brand, a list of claims that are not decided, and "This dry run is good for 60 minutes, until (time)".
**If it is wrong:** "LEFT OUT: ... is a copy" means that table is a backup copy and cannot be used. Take it out of `CA_TABLES`. Any other stop: send the text to Claude (it has no player names).

### 5. Save the old claims (this turns Player Profile ON)
```powershell
node scripts/profile-topup.mjs --save-old
```
It reads everything again and changes nothing yet. Then it shows the numbers of your dry run, and the new numbers if something changed. Compare them. Type `YES` in capital letters to go on. Any other answer stops it, and nothing is written.
**You should see:** "Player Profile is ON. Waiting 20 seconds", and then "Saved as already applied: (number)". From now on new claims are written to the profile. Go straight on to step 6.
**If it is wrong:**
- "There was no dry run in the last 60 minutes": do step 4 again.
- "Stopped halfway. Nothing was turned ON": run the same command again. Nothing counts twice.
- "it is not certain if it is ON": the internet connection was lost at the last moment. Run the same command again.

### 6. Add the claims made since 28/12
```powershell
node scripts/profile-topup.mjs --top-up
```
Wait 5 minutes, then:
```powershell
node scripts/profile-topup.mjs
```
**You should see:** "Claims to add" is 0, and the red box is gone. Check 3 players by hand in Lark.
**If it is wrong:** send Claude the case IDs. For an emergency stop, see the end of this guide.

After about 10 minutes the player table on the admin page shows all players.

### 7. Change "Left Secret Wallet" in P&L
Do this only when step 6 is finished: "Claims to add" is 0, and the page says "All claims the app saved are in the Player Profile".

**First look at the P&L CHECK** at the end of the last dry run. It compares today's "Left Secret Wallet" with Secret Wallet + Total Claim, player by player:

| It says | What to do before you change the formula |
|---|---|
| 0 players | Nothing. Go on. |
| no Player Profile row | Do not go on: their earlier claims would not be taken off any more. Send Claude the number. |
| 2 or more Player Profile rows | Keep one row, or both are taken off. |
| this brand has no Player Profile table | Brand AS: the new formula takes off nothing. Go on only if that is OK. |
| the profile has another Total Claim | Check a few by hand. A claim row that was deleted in Lark is one reason; then the profile is right. |

**Then change the formula** to Secret Wallet + Total Claim from both Player Profile tables (TC and ZYRA), matched by Username + Brand. Use plus: Total Claim is already a minus number. Keep the field's name. Keep a copy of the old formula.

Wait until Lark has worked it out, then run the dry run again:
```powershell
node scripts/profile-topup.mjs
```
**You should see:** "P&L CHECK: 0 of (number) players".
**If it is wrong:** put the old formula back and send Claude the lines.

**Do not remove the old monthly columns yet.** You need them for the emergency stop. Remove them when Part 1 has worked well for some weeks, and first make sure your Google script and Lark views do not use them.

**From now on:** a claim changed by hand in Lark is not in the profile by itself. Change claims in the app. If somebody did it in Lark, run `--top-up` (step 6). A deleted claim row gives nothing back: undo the claim in the app first.

---

## Part 2: Player Inquiry

For test-1 only. No branch has to be switched: every command has the full folder in it. They work in the old Windows PowerShell (5.1).

The order: new inquiries first, then everything since 28/12/2026 22:16, and the old lines last, by themselves.

### 1. Give the Worker the link of the sheet
The Lark app must have the permission **View, comment, edit, and manage Sheets** and **can edit** on the file (the Bonus Claim Log uses the same file, so this is done already). Paste the whole link of the sheet when it asks:
```powershell
npx.cmd wrangler secret put LARK_SHEET_INQUIRY_TOKEN --name rtn-player-profile
```
**You should see:** "Success".

### 2. Deploy the Worker
At a quiet time:
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\player-inquiry\profile-server"
```
**You should see:** the address `https://rtn-player-profile.mextest67.workers.dev`. Nothing is counted yet. Wait 10 minutes.

### 3. Check the setup
Use one window for steps 3 to 6. The secret stays hidden while you paste it:
```powershell
$env:PROFILE_SERVER_URL = "https://rtn-player-profile.mextest67.workers.dev"
```
```powershell
$env:PROFILE_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "PROFILE_SECRET" -AsSecureString))).Password
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\player-inquiry\scripts\inquiry-import.mjs" --setup
```
**You should see:** OK on each line, 91,846 lines and 108,340 inquiries, and "EVERYTHING IS READY". Nothing is written.
**If it is wrong:** "forbidden" or "permission": step 1 is not finished. "NOT READY: the copy": wait 10 minutes and run it again. "The Worker is still the old version": do step 2. Any other text: send it to Claude.

### 4. Dry run
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\player-inquiry\scripts\inquiry-import.mjs"
```
**You should see:** the rows and inquiries since 28/12/2026 22:16, what is left out and why, your own count next to it, and "DRY RUN: nothing was written". Send this text to Claude. There are no player names in it.

Then tell Claude **"setup is done"**. Claude merges, and test-1 deploys. Wait until Claude says it is live.

### 5. Turn it ON and add everything since 28/12/2026 22:16
If the dry run is older than 60 minutes, do step 4 again first.
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\player-inquiry\scripts\inquiry-import.mjs" --add
```
Compare the numbers and type `YES` in capital letters. Any other answer stops it, and nothing is written. Leave the window open, it can take up to 45 minutes: it waits for the sheet and the table, and then compares them with Customer Approaching.
**You should see:** "The counting is ON", "Added: ...", and at the end "THEY MATCH."
**If it is wrong:** "There was no dry run in the last 60 minutes": do step 4 again. If it stops half-way, run the same command again: nothing counts twice.

### 6. Compare again, whenever you want
It only looks:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\player-inquiry\scripts\inquiry-import.mjs" --compare
```

### 7. The old lines
Nothing to do. They come in every night between 04:00 and 07:45, for about 7 to 8 nights. The page Player Profile shows how many are in. Until then the Inquiry report shows too few inquiries for the months before 29/12/2026, and says so. The totals in the table Player Inquiry are right from the first day.
**Do not sort the tab "Inquiry Log 1" and do not insert or delete lines** while the old lines come in.

---

## Emergency stop

There is no OFF button. If the app writes something wrong:
0. If you already changed "Left Secret Wallet" (Part 1, step 7), put the old formula back first. Otherwise new claims are not taken off.
1. In Cloudflare, delete the setting `PROFILE_SERVER_URL` on test-1 (and on any other site that has it) and deploy it again. Agents work as before Part 1, and nothing new is counted.
2. Tell Claude what is wrong.
3. When it is solved, add the setting again, deploy, and run both commands. They catch up what was missed, and nothing counts twice:
```powershell
node scripts/profile-topup.mjs --top-up
```
The second one needs its dry run first:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\player-inquiry\scripts\inquiry-import.mjs"
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\player-inquiry\scripts\inquiry-import.mjs" --add
```
4. Do Part 1, step 7 again to go back to the new formula.

**January table:** set `CA_TABLES` with the new table first before you run a script.
