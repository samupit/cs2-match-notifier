# CS2 Match Notifier: Discord bot, no server needed

A Discord bot that any server can add. Each server picks **its own teams, channel, ping role and
reminder times** with slash commands. By default it posts:

- 📅 2 days and 3 hours before a match
- 🔴 when the match starts
- ⏰ when HLTV changes the start time
- ❓ if a match disappears from HLTV (possibly cancelled)

Times are Discord timestamps, so everyone sees their own timezone.

It runs entirely on free services. Nothing runs on your computer.

```
Discord ──slash commands──▶ Cloudflare Worker ◀──HLTV data── GitHub Actions ──▶ HLTV
   ▲                        (settings in D1,       (started by the Worker
   └──── notifications ──── reminders every min)    every 10 min)
```

Why two services? HLTV blocks requests that don't look like a real browser. The GitHub job uses
Python's `curl_cffi` to look like Chrome; a Cloudflare Worker can't do that. The Worker does
everything else: commands, storage and on-time reminders.

## Commands

| Command | Who | What |
|---|---|---|
| `/cs2 setup channel [ping_role]` | admins | Where to post (posts a confirmation there) |
| `/cs2 follow team` | admins | Follow a team. Type a name (top-ranked HLTV teams autocomplete) or paste its HLTV link |
| `/cs2 unfollow team` | admins | Stop following |
| `/cs2 reminders times [at_start]` | admins | e.g. `2d,3h` or `1d,6h,30m` (max 5) |
| `/cs2 ping [role]` | admins | Set or clear the role to @mention |
| `/cs2 settings` | admins | Show settings and any problems |
| `/cs2 test` | admins | Post a test notification |
| `/nextmatch` | everyone | Upcoming matches of the followed teams |

"Admins" means people with *Manage Server*. Server owners can change this under
Server Settings → Integrations.

---

## Deploying (one time, about 30 minutes)

You need [Node.js](https://nodejs.org) 20+, [Git](https://git-scm.com), a free
[Cloudflare](https://dash.cloudflare.com/sign-up) account and a free [GitHub](https://github.com) account.

### 1. Discord application
In <https://discord.com/developers/applications>, open your app:
- **General Information**: note the **Application ID** and **Public Key**.
- **Bot** → **Reset Token**: copy the **bot token** (shown once; keep it secret).
- **Bot** → **Public Bot**: turn it **on** if other people should be able to add the bot.

### 2. Put the code on GitHub
Create a new **public** repository on GitHub (scheduled jobs are free and unlimited on public
repos). Push this folder to it. `.gitignore` keeps `.env` and other secrets out.

### 3. Cloudflare Worker
```powershell
cd worker
npm install
npx wrangler login
npx wrangler d1 create cs2-notifier
```
Copy the printed `database_id` into [worker/wrangler.toml](worker/wrangler.toml). Also fill in
`DISCORD_APP_ID` and `GITHUB_REPO` (e.g. `yourname/cs2-notifier`) there. Then:
```powershell
npm run db:init
npx wrangler secret put DISCORD_TOKEN
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put INGEST_SECRET
npm run deploy
```
For `INGEST_SECRET`, use any long random string. This prints one in PowerShell:
`[guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')`.
`deploy` prints your Worker URL, like `https://cs2-match-notifier.<you>.workers.dev`.

### 4. Connect GitHub ⇄ Worker
- In the GitHub repo, go to **Settings → Secrets and variables → Actions** and add the secrets
  `WORKER_URL` (the Worker URL) and `INGEST_SECRET` (the same string as above).
- Create a token at **GitHub → Settings → Developer settings → Fine-grained tokens**:
  access to **only this repository**, permission **Actions: Read and write**. Then:
  ```powershell
  npx wrangler secret put GITHUB_TOKEN
  ```
- **Important test:** in the repo's **Actions** tab, open **Poll HLTV** and click **Run workflow**.
  The log should show `Ranking: 238 teams` (or similar). If it fails with 403 errors, HLTV is
  blocking GitHub's servers; see *Troubleshooting*.

### 5. Hook up Discord
- In the developer portal under **General Information**, set **Interactions Endpoint URL** to your
  Worker URL and save. Discord checks it immediately, so it must be deployed first.
- Register the slash commands. Copy `worker/.dev.vars.example` to `worker/.dev.vars`, fill in
  the token and app ID, then:
  ```powershell
  npm run register
  ```

### 6. Invite the bot and set it up
Open this link (replace `YOUR_APP_ID`) and pick your server:
```
https://discord.com/oauth2/authorize?client_id=YOUR_APP_ID&scope=bot+applications.commands&permissions=19456
```
In the server: `/cs2 setup` → `/cs2 follow` → `/cs2 test`. Share the same link with anyone who
wants the bot on their server.

---

## Costs and limits (free tiers)
- **Cloudflare:** the cron uses about 1,500 of the 100,000 free daily requests.
- **GitHub Actions:** free on public repos. On a *private* repo, set `POLL_MINUTES = "30"` in
  `wrangler.toml` to stay within the 2,000 free minutes/month.
- Each server can follow up to 10 teams. Every followed team is checked every 10 minutes, with
  2 seconds between HLTV requests.
- "Match is starting" uses HLTV's scheduled time. Matches often start late when the previous one
  runs over.
- If GitHub is down or blocked, reminders for already-known matches still go out on time.
  Only new matches and time changes wait for the next successful check.

## Troubleshooting
- **`/cs2 settings` shows ⚠️ Problem:** the bot can't post in the channel. Give it *View Channel*,
  *Send Messages* and *Embed Links*, then run `/cs2 test`.
- **Team shows ⏳ for a long time:** look at the latest **Poll HLTV** run in GitHub Actions.
- **GitHub emails about a failed "Poll HLTV" run:** one-off HLTV errors are retried and ignored. A run
  only fails, and GitHub only emails you, when HLTV has been failing for about an hour, and then at
  most every 6 hours while it lasts. Single failed runs show up as warnings in the Actions tab.
  To change GitHub's emails themselves: github.com/settings/notifications → System → Actions.
- **Poll HLTV fails with 403:** HLTV is blocking GitHub's servers. Run the poller from any
  always-on device instead (a Raspberry Pi, a PC), e.g. every 10 minutes with Task Scheduler or cron:
  `python poller/poll.py` with `WORKER_URL` and `INGEST_SECRET` set.
- **Logs:** `npx wrangler tail` shows the Worker's live logs.

## Development
```powershell
cd worker
npm test                     # notification logic tests
python ..\poller\hltv.py 4608   # live HLTV check (needs: pip install -r ..\poller\requirements.txt)
```

## Files
- `worker/src/index.js`: commands, the endpoint for HLTV data, and the every-minute job
- `worker/src/scheduler.js`: when to send what (pure logic, unit tested)
- `worker/src/discord.js`: signature checks, posting, message formatting
- `worker/src/db.js`, `worker/schema.sql`: storage
- `worker/src/commands-def.js`, `worker/scripts/register.mjs`: slash command definitions and registration
- `poller/`: HLTV fetcher run by `.github/workflows/poll.yml`
