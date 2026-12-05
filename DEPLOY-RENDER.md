# Run MZAZI XMD on Render — with pairing on the website

This is the MZAZI XMD bot hosted on **Render** instead of a Pterodactyl panel. The
command engine is unchanged (`whatsapp.js` + `case.js` + `lib/*`); what changed is
how the bot is started and how a number gets linked.

| | Pterodactyl / original | This deployment |
|---|---|---|
| Process | `node index.js` (Telegram bot + bot) | `node web.js` (HTTP panel + bot) |
| Pairing | pairing code sent inside Telegram | pairing code issued on the panel page |
| Session storage | `database/sessions/<number>/` on disk | Postgres `bot_kv` (Render has no disk) |
| Needs a Telegram bot | yes | no |

## What was added

| File | Purpose |
|---|---|
| `web.js` | Render entry point: panel, `/api/pair`, `/api/state`, `/api/unpair`, `/health`, session watchdog, keep-alive |
| `public/pair.html` | the pairing panel (one number at a time) |
| `lib/kv.js` | tiny Postgres key/value store (`bot_kv` table, created on boot) |
| `lib/authState.js` | Baileys auth state backed by Postgres, with multi-file fallback when no DB |
| `lib/sessionStore.js` | mirrors `database/paired.json` ⇄ Postgres |
| `render.yaml` | blueprint equivalent of the service settings |

`whatsapp.js` changed in three places only: both `useMultiFileAuthState(...)` calls now
go through `lib/authState.js`, and `requestPairingCode()` accepts an `onPaired`
callback that the web layer uses to start the real session.

## Environment variables

| Key | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Neon **pooler** URL. Holds auth credentials + the paired-number registry. |
| `DIRECT_URL` | yes | Neon **direct** (non-pooler) URL — Prisma needs it, even though this entry point never migrates. |
| `PANEL_PASSWORD` | yes | Password for the panel. Without it `/` is open and anyone can unlink the number. |
| `MZAZI_PAIRING_CODE` | no | Default `MZAZIBOT` (the fork's branded code). Empty string = random code per request. |
| `MAX_SESSIONS` | no | Default `1`. |
| `NODE_VERSION` | yes | `22.12.0`. `mzazibaileys` is ESM-only and `case.js` loads it with `require()`, which Node 20 refuses — with Node 20 every command throws "require() of ES Module not supported". |
| `XMD_BOT_API_KEY`, `TELEGRAM_BOT_TOKEN`, `PAYSTACK_*`, `MZAZI_API_KEY` | no | Only used by features inherited from the original bot (website-hosted commands, payments, Telegram). The bot runs without them. |

## Deploy

1. Push this repo.
2. Render → **New → Web Service** → public Git repository → this repo.
3. Runtime **Node**, region of your choice, plan **Free**.
4. Build command: `npm install --no-audit --no-fund && npx prisma generate`
   Start command: `node web.js`
   Health check path: `/health`
5. Add the env vars above, then deploy.

## Pairing

1. Open `https://<service>.onrender.com/` and enter the panel password.
2. Type the number in full international format, digits only (`254712345678`) and
   press **Get pairing code**.
3. On that phone: **WhatsApp → Settings → Linked devices → Link with phone number**,
   then enter the code shown on the page (the fork's code is `MZAZ-IBOT` by default).
4. The page flips to **Connected** on its own.

The socket that issues the code only exists to obtain it; once the phone accepts,
it is closed and the normal session is opened from the saved credentials, so
anti-delete, anti-call, group events and the whole command set are active.

## Behaviour worth knowing

- **One number at a time.** A second pairing attempt is refused until the current
  number is unlinked from the panel.
- **Sessions survive restarts.** Credentials live in Postgres, so a redeploy or a
  free-plan restart does not need the phone again. `auth:<number>:creds` and
  `auth:<number>:keys` are the rows; `/api/unpair` deletes them.
- **Free plan sleeps after 15 minutes of no traffic.** `web.js` pings its own
  `/health` every 10 minutes when `RENDER_EXTERNAL_URL` (or `SELF_URL`) is present,
  which keeps it awake inside the monthly free hours.
- **A watchdog** re-opens a socket every 45 s if a paired number is not connected.
- Per-session JSON files (`groups.json`, `autoread.json`, group settings…) still
  live on disk and therefore reset on redeploy — that is deliberate: the pairing is
  what must persist, feature toggles are re-set with their commands.
