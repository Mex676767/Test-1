# Go-live guide: the last claim date of each bonus

The Player Profile gets the date and time of a player's last claim of each bonus, and of the last Grace Period activation. Then the "Claimed" columns of the bonus tables can read the December table **or** the Player Profile, and nothing has to be renewed every month: the December table stays the only one, with the same ID.

Run the commands in PowerShell, one at a time, at a quiet time. They work in the old Windows PowerShell (5.1). No branch has to be switched: every command has the full folder in it.

**The order:** 18 columns, claim Worker, profile Worker (setting OFF), first dry run, merge, setting ON, dry run, `--save`, and only then your "Claimed" columns.

## 0. Write down the old versions
You need them only to go back. Take the newest version ID of each list:
```powershell
npx.cmd wrangler deployments list --name rtn-claim-log
```
```powershell
npx.cmd wrangler deployments list --name rtn-player-profile
```

## 1. Make the 18 columns
In **Player Profile - TC** and in **Player Profile - ZYRA**, the same names, type Date, format with time:

| | | |
|---|---|---|
| Last TOP P&L | Last TOP LTV | Last Grace Period |
| Last 7D | Last 14D | Last 19D |
| Last 24D | Last 30D | Last 1D |
| Last 3D | Last Birthday | Last Telegram RM28 |
| Last Reload - Ang Pao | Last Redeem Code | Last Christmas Promotion |
| Last 12hour VIP Deposit Booster | Last VS96 Feedback bonus | Grace Activated |

Leave them empty. A column with another name or type stops only that one date: it goes on the problem list, and the claim is saved.

## 2. Deploy the claim Worker
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\bonus-dates\claim-server"
```

## 3. Deploy the Player Profile Worker, setting OFF
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\bonus-dates\profile-server"
```
**You should see:** `PROFILE_BONUS_DATES: "off"` in the list. Nothing is written yet.

## 4. First dry run
Use one window for steps 4 and 7. The secret stays hidden while you paste it:
```powershell
$env:PROFILE_SERVER_URL = "https://rtn-player-profile.mextest67.workers.dev"
```
```powershell
$env:PROFILE_SECRET = (New-Object System.Net.NetworkCredential("", (Read-Host "PROFILE_SECRET" -AsSecureString))).Password
```
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\bonus-dates\scripts\bonus-dates.mjs"
```
It takes a few minutes, writes nothing, and shows numbers only. At the top it says if the 18 columns are right in both tables, and names each one that is missing or not of the type Date. **Send me the whole output.** Look at the lines
- "from 01/12/2026 or later": these claims have only a day. The day is the day of the shift, and a shift ends at 08:00 the next morning. So they get the time of their case when that is from 00:00 of the day to 07:59 of the next day. When "Not known" is not 0, the script says STOP, and we decide first.
  For each one that is not known, the script shows the bonus, how many days the case is before or after the claim, and if the player has a claim of the same bonus on a later day.
- "not in the December table any more": for these cases the username and brand come from the two December backup tables. "Still without a player" should be about 2.
- "open in the claim log, but the row has no tick": when an agent undoes a claim that **another** agent made on the same case, the claim log keeps it open. When its row is in the December table, the script leaves it out, so "Claimed" stays what that table says. When the row is only in the backups, the newest backup with that row says it: without the claim it is left out too. Only a claim that is newer than that backup gets a date.
  "The daily check would list" should be 0. When it is not, tell me the number before `--save`.
- "open in the claim log, but the row is ticked for another bonus": the same, when another bonus was claimed on the case after that.
- "Grace Period activations that are not in the December table any more": from five backups of that table, about 656. The line below it says how many of them are something else in a newer backup: claimed since then, or undone. They are counted.

**No `--save` before you have decided** when one of these is not 0: "claimed after that copy was made", "the daily check would list", and "not claimed" of the Grace Period activations. The script does not stop by itself for these.

**Known and left out:** 299 removed December rows were ticked by hand and are not in the claim database (178 Reload - Ang Pao, 121 Redeem Code, none with an amount, nearly all from 01/12 to 04/12/2026). They get no date. Counted in Lark on 31/12/2026.

Do not delete a December backup table before step 7 is done: the script reads five of them every time.

## 5. Merge
Only after your OK. Agents see "New version available" and refresh once. Claims and undos of claims write their date without that refresh. **Grace Activated needs it:** as long as an agent has not refreshed, an activation of that agent gets no date, and undoing an activation does not take its date away. The daily check does not compare Grace Activated, so it does not show this. That is why step 7 has one more dry run a day later. **Known gap:** an activation made on a refreshed widget and undone on an old one keeps its date, and no dry run shows it. This is rare; correct it by hand in Lark when you see one.

## 6. Setting ON
I change `PROFILE_BONUS_DATES` to `"on"` in the code and merge that too, so a later deploy does not switch it off again. Then you deploy the profile Worker with the command of step 3.
**You should see:** `PROFILE_BONUS_DATES: "on"`. From now on every claim writes its date.

## 7. Dry run again, then save
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\bonus-dates\scripts\bonus-dates.mjs"
```
This time it also counts the cells to write. When the numbers are right, within 60 minutes:
```powershell
node "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\bonus-dates\scripts\bonus-dates.mjs" --save
```
Type YES. **You should see:** "Checked again: every date is in the profile rows." It can be stopped and run again.

**One day later, one more dry run**, when all agents have refreshed. The cells to write for "Grace Activated" are activations of agents who had not refreshed yet. When there are some, run `--save` again.

**Claims of the second site:** `--save` also adds the claims that were made there up to now. Claims made there later come in only when you run `--save` again. It does **not** take back a claim that was undone there after it was added: the date stays, so the bonus looks claimed, not free. The daily check lists such a player. Correct that date by hand in Lark (empty, or the date of the claim before it), and look at it again after a later `--save`, which can write the old date back.

## 8. Check, then change your "Claimed" columns
- Look at one or two players in Lark, and at the Player Profile section of the admin page: Problems, and after the next daily check the line "Dates of the last claims".
- **Only now** change the "Claimed" columns: claimed = the December table says so (as today) **or** the date in the Player Profile says so.
- **Never let "Claimed" read only the Player Profile.** Claims of the second site, and cases ticked by hand there, do not reach the profile by themselves. Only the December table has them at once.

The line "Dates of the last claims" also counts dates "without a claim that is open in the claim log but not in its row". These are OK: another agent undid the claim. They are not listed one by one.

## Going back
1. First take the Player Profile out of the "Claimed" columns, so they read only the December table again. With the setting OFF the dates are not written any more.
2. Set `PROFILE_BONUS_DATES` to `"off"` and deploy the profile Worker. The columns and dates can stay.
   If you go back to an older **version** of the profile Worker or of Pages instead: a version from before `PROFILE_SECRET` was changed can bring the old secret back. Set the new secret again right after it, in both places.
3. After switching ON again, run step 7 again: it adds what was missed.

## Good to know
- Ticked by hand (Claim Secret, but no Claim button): the time of the save. It takes up to a minute or two, because the app first waits for a line of the claim log.
- A claim made with the button is taken back only with Undo. Removing the tick by hand does not take it back, as in the claim database.
- Do not delete old rows of Customer Approaching before step 7 is done.
- **Grace Activated of old cases:** the tables only know the status of today. A case that was activated and then claimed says "Given", so it gets "Last Grace Period" but no "Grace Activated". From the go-live on, the app keeps both dates.
