# Guide: import jobs inside Cloudflare, without keys

Three jobs run inside Cloudflare. You do not paste any key. They use the same scripts that QA checked before.

| Job | What it does |
|---|---|
| `april-june` | the claims of April, May and June go into the claim database |
| `left-out` | the inquiries of players who got a Player Profile row later are added |
| `grace` | only a dry run: it counts the Grace Activated dates and writes nothing |

- Every job starts with a **dry run**. It writes nothing.
- An **import** needs the number that the dry run gives. The number is good for 60 minutes and for one import.
- If something changed since the dry run, the import stops by itself and writes nothing.
- Nothing runs between 14:30 and 17:30. An import does not start from 13:30 on.
- **Each deploy and each import needs your own yes.** No deploy between 15:15 and 17:30.

The commands are for PowerShell, one at a time.

## 1. Deploy the Player Profile Worker (once)
First write down the version that is live now (the last one in the list):
```powershell
npx.cmd wrangler deployments list --name rtn-player-profile
```
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\import-jobs\profile-server"
```
**You should see:** `DAILY_CHECK` is "on" and `PROFILE_BONUS_DATES` is "on". Agents see no change.

## 2. Deploy the jobs Worker (OFF)
```powershell
npx.cmd wrangler deploy --cwd "C:\Users\Mexha\Documents\ChatGPT\Livechat App\.claude\worktrees\import-jobs\jobs-server"
```
**You should see:** `RUN_JOB` is "off". It asks for no secret.

## 3. Open the log
Leave this window open. Every 5 minutes it shows how far the job is, or the last result:
```powershell
npx.cmd wrangler tail rtn-import-jobs --format pretty
```
**You should see** within 5 minutes: `RUN_JOB is "off". Nothing ran yet.`

## 4. A dry run
In the file `jobs-server\wrangler.jsonc` change `"RUN_JOB": "off"` to the job, for example `"RUN_JOB": "april-june dry 1"`. Save, and do the command of step 2 again.

| Job | Text for the dry run |
|---|---|
| April to June | `april-june dry 1` |
| Inquiries | `left-out dry 1` |
| Grace Activated | `grace dry 1` |

Each text runs once. For another dry run use the next number: `april-june dry 2`.

**You should see** in the log: first `RUNNING`, later the numbers and `FINISHED`. April to June takes a few minutes, the inquiries about half an hour. At the end is the text for the import, for example `april-june import 4821`.
**If it says "No import can follow":** the numbers are not as expected. Send the text to Claude. There is no key and no player in it.

## 5. The import
Only after QA looked at the dry run and you said yes, and within the 60 minutes. Put the text of the dry run in the file, for example `"RUN_JOB": "april-june import 4821"`. Save, and do the command of step 2 again.
**You should see** for April to June `ALL THREE MATCH`, for the inquiries `THEY MATCH`, and `FINISHED`.

**If it says STOPPED:** read the reason. Do a new dry run and a new import. What was saved stays, and nothing counts twice.

## 6. Back to off
Put `"RUN_JOB": "off"` in the file, save, and do the command of step 2 again. If you forget it, nothing happens: a text that ran does not run again.
Setting it to "off" during a run stops that run.

## 7. Take it out, when all three jobs are done
```powershell
npx.cmd wrangler delete --name rtn-import-jobs
```
It asks if you are sure. The claims and inquiries stay: they are not in this Worker. Then tell Claude: the private entry in the Player Profile Worker and the folder `jobs-server` are taken out of the code with the next release.

## Good to know
- The dry run of `grace` has no import. The dates were saved on 31/12/2026. If it shows many cells to write, ask Claude first.
- April to June must be imported before the first delete of the automatic clean-up.
- The way back for April to June is still the script: `old-claims.mjs --april-june --remove`. It needs the keys. For the inquiries there is no way back.
