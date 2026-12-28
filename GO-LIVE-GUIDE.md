# Go-live guide: Player Profile (Part 1) and Player Inquiry (Part 2)

Run the commands in PowerShell, one at a time. Everything starts OFF. Do Part 1 first. Do Part 2 when Part 1 has worked well.

**Before you start**
- Choose a quiet time.
- The deletion of old rows in Customer Approaching must be finished.
- Cloudflare: Part 2 needs the paid Workers plan. The import would use up the free daily limit, and that would also stop lookups and the greeting server until 08:00. The paid plan is better for Part 1 too.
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

Then tell Claude to merge Part 1. The sites deploy.
**You should see:** nothing changes for agents. The admin page has a section "Player Profile" with two switches, both OFF.
**If it is wrong:** "server is not set up yet" means a setting is missing, or the site was not deployed after you added it.

### 4. Dry run
```powershell
cd "C:\Users\Mexha\Documents\ChatGPT\Livechat App"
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
**You should see:** "DRY RUN: nothing was written", a table per brand, and a list of claims that are not decided.
**If it is wrong:** "LEFT OUT: ... is a copy" means that table is a backup copy and cannot be used. Take it out of `CA_TABLES`. Any other stop: send the text to Claude (it has no player names).

### 5. Save the old claims
```powershell
node scripts/profile-topup.mjs --save-old
```
**You should see:** "Saved as already applied: (number)". The Lark tables do not change. Go straight on to step 6.

### 6. Turn ON writing
Admin page > Player Profile > "Write claims and links to the profile" > Turn ON.
**You should see:** ON, and a red box "Run the top-up to catch up".
```powershell
node scripts/profile-topup.mjs --top-up
```
Wait 5 minutes, then:
```powershell
node scripts/profile-topup.mjs
```
**You should see:** "Claims to add" is 0, and the red box is gone. Check 3 players by hand in Lark.
**If it is wrong:** turn the switch OFF. Nothing more is written. Send Claude the case IDs.

### 7. Turn ON reading
Turn ON "Read name and SW from the profile". After about 10 minutes the player table shows all players.

**Part 1 OFF again:** turn both switches OFF. The sites notice within 15 seconds.

---

## Part 2: Player Inquiry

Part 1 must be running, with at least one switch ON for 10 minutes or more.

### 1. Let the Lark app use the sheet
In the Lark developer console, give the app the permission **View, comment, edit, and manage Sheets**, and publish the new version of the app. Then open the sheet "VIP RTN - Player Inquiry Detail (all records)" and add the app with **can edit** (Share > add document app).

### 2. Deploy the Worker again
```powershell
cd "C:\Users\Mexha\Documents\ChatGPT\Livechat App"
```
```powershell
git switch feat/player-inquiry
```
```powershell
cd profile-server
```
```powershell
npx wrangler deploy
```
```powershell
npx wrangler secret put LARK_SHEET_INQUIRY_TOKEN
```
The value is the token in the sheet's link. Then tell Claude to merge Part 2. **The Worker must come first, then the sites.**
**You should see:** a third switch "Save inquiries", OFF, and a new section "Inquiry report" on the admin page.

### 3. Import the old rows
In the same PowerShell window as Part 1 (or set the two `$env:` lines again):
```powershell
cd "C:\Users\Mexha\Documents\ChatGPT\Livechat App"
```
```powershell
node scripts/inquiry-import.mjs --import
```
**You should see:** 91846 rows and 108340 in total, for the sheet and for the database, and two lines with OK. Then how many players differ from the Lark table (it should be 0). Nothing in Lark changes. A second run adds nothing.
**If it is wrong:** "forbidden" or "permission": step 1 is not finished. "STOP": do not go on, send the text to Claude. "LOOK": the sheet has other numbers than on 28/12; go on only if you know why.

### 4. Test the 0 at the start of a username
```powershell
node scripts/inquiry-import.mjs --test-row
```
**You should see:** "OK: the 0 at the start is kept" and a line number. Look at that line in the sheet: the username is `0123`. Then delete the row by hand.
**If it is wrong:** do not go on. Tell Claude.

### 5. Dry run
```powershell
node scripts/inquiry-import.mjs
```
**You should see:** "DRY RUN: nothing was written", how many cases are already in the old data, which older cases are missing there, and how many inquiries will be added.
**If it is wrong:** if hundreds of cases are "NOT in the old data", stop and ask Claude first.

### 6. Mark the old cases
```powershell
node scripts/inquiry-import.mjs --mark-old
```
**You should see:** "The old cases are marked. Nothing in Lark was changed."
**If it is wrong:** "are not the same" means a player's row in Player Inquiry differs from the sheet. Correct that row, or, if the sheet is right:
```powershell
node scripts/inquiry-import.mjs --mark-old --sheet-is-right
```

### 7. Turn ON, then add the rest
Admin page > Player Profile > "Save inquiries" > Turn ON. Then:
```powershell
node scripts/inquiry-import.mjs --add
```
Wait 6 minutes. **You should see:** new rows at the bottom of the sheet, and higher totals in Player Inquiry. Run the same command again: "Inquiries added: 0".
**If it is wrong:** turn the switch OFF and tell Claude.

### 8. The next day
Look at the problem list on the admin page and at the Inquiry report.

---

## If something goes wrong later

- **Stop it:** turn the switch OFF on the admin page. Agents go on working as before.
- **After a switch was OFF:** turn it ON, then run the command in the red box on the admin page. Nothing is counted twice.
- **The Worker itself is broken:** remove `PROFILE_SERVER_URL` from both sites and deploy them again.
- **Go back from Part 2 to Part 1:** turn "Save inquiries" OFF. That is enough. The database and the Lark rows stay.
- **January table:** set `CA_TABLES` with the new table first before you run a script.
