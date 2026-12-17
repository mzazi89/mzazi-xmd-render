# Always-on hosts for MZAZI XMD

The bot is a long-lived process holding a WhatsApp WebSocket. It cannot run on a
request/response platform (Vercel functions, Cloudflare Workers) and it cannot
stay on a free tier that suspends idle services. This page lists the hosts that
can keep it online 24/7, in order of how little setup they need.

The application itself is unchanged: `node web.js`, port from `PORT`, health at
`/health`, sessions in Postgres. `Dockerfile` is the single image used by Fly,
Railway, Koyeb and any container host.

## Required environment

| Name | Why |
|---|---|
| `DATABASE_URL` | Neon **pooler** URL — accounts, sessions, `bot_kv` |
| `DIRECT_URL` | Neon direct URL — Prisma needs it |
| `NODE_ENV=production` | standard |
| `XMD_BOT_API_KEY` | fetches commands from `mzazi.shop/api/xmd-command` |
| `MZAZI_API_KEY` | site API for download commands |
| `MAX_SESSIONS` | how many numbers this instance holds (default 3) |
| `SIGNUP_CODE`, `ALLOW_SIGNUP`, `NUMBERS_PER_USER` | optional panel policy |

`SELF_URL` is only used by the self-ping fallback; it is not needed on Fly,
Railway or a VM.

## 1. Fly.io — recommended quick path (paid, never sleeps)

One `shared-cpu-1x` / 512 MB machine is enough for a few sessions. `fly.toml` in
this repo already sets `auto_stop_machines = "off"` and
`min_machines_running = 1`, so Fly keeps it running.

```bash
npm install -g flyctl
fly auth login
fly launch --copy-config --no-deploy        # change `app` if the name is taken
fly secrets set DATABASE_URL='postgresql://...pooler...' \
                DIRECT_URL='postgresql://...' \
                XMD_BOT_API_KEY='...' \
                MZAZI_API_KEY='...'
fly deploy
fly logs                                  # should print "listening on :3000"
curl https://<your-app>.fly.dev/health
```

No volume is required: pairing credentials live in Neon. Fly bills the machine
by the second while it runs; with the November 2026 new-account allowance
(\$5/month with a card, \$1 for seven days without one) a single 512 MB machine
fits inside the credit. Check current pricing before deploying.

## 2. Railway — paid after trial, no sleep

1. **New Project → Deploy from GitHub → `mzazi89/mzazi-xmd-render`.**
2. Railway detects `railway.json` and builds the Dockerfile.
3. Add the environment variables above; set the generated domain to port 3000 or
   let Railway use `/health`.
4. `numReplicas` is pinned to 1 in `railway.json` — two replicas would fight over
   the same WhatsApp credentials.

Railway gives trial credit, then charges per usage. It does not suspend a
running service when idle; it suspends when the account runs out of credit.

## 3. Koyeb — free tier, but scales to zero after ~1 h idle

The Dockerfile deploys as a Koyeb Web Service (port 3000, health `/health`).
Koyeb's free instances go to sleep after about an hour without traffic, which
would drop the socket. Wake it with the included GitHub Actions ping:

- Push this repo to GitHub.
- Repository → **Settings → Secrets and variables → Actions** → add
  `BOT_HEALTH_URL = https://<your-service>.koyeb.app`.
- `.github/workflows/keepalive.yml` calls `GET /health` every 5 minutes. Keep in
  mind GitHub can delay scheduled runs at busy times; if the bot must never
  drop, use Fly or a VM instead.

## 4. Render — already supported, but the free plan sleeps

`render.yaml` and `DEPLOY-RENDER.md` still apply. Render free web services spin
down after **15 minutes without inbound traffic**, and a workspace that uses its
750 free instance hours is suspended until the next month (this is what happened
to the old deployment). If you stay on Render:

- switch the service to the **Starter** plan (always on), **or**
- set `BOT_HEALTH_URL` for the keepalive workflow above (works until you hit the
  monthly hours cap).

## 5. Any always-on VM — the only truly free option

`deploy/FREE-HOSTING.md` has the complete Oracle Cloud Always Free walkthrough
(2 OCPU / 12 GB ARM, Ubuntu 24.04) and the Termux fallback for a spare Android
phone. `deploy/install.sh` installs Node, ffmpeg and a systemd unit:

```bash
sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/mzazi89/mzazi-xmd-render/main/deploy/install.sh)"
```

The same Dockerfile also works on any VPS with Docker:

```bash
docker build -t mzazi-xmd .
docker run -d --restart unless-stopped --env-file .env -p 3000:3000 mzazi-xmd
```

## What not to use

| Platform | Why not |
|---|---|
| Vercel / Netlify functions | max runtime minutes, no persistent WebSocket |
| Cloudflare Workers | no long-lived raw TCP/WebSocket session for Baileys |
| Render free, Koyeb free **without** a keepalive | sleep drops WhatsApp |
| GitHub Actions as a 24/7 runner | 6-hour job cap, delayed crons, and Actions is not intended as production hosting |

## After it boots

Open the service URL (or your custom domain), sign in, and the numbers restored
from Postgres reconnect on their own. The watchdog in `web.js` reopens a socket
every 45 s if a paired number is offline, so a transient network drop heals
without a redeploy.
