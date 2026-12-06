# Run MZAZI XMD on Render — accounts, and pairing on the website

This is the MZAZI XMD bot hosted on **Render** instead of a Pterodactyl panel. The
command engine is unchanged (`whatsapp.js` + `case.js` + `lib/*`); what changed is
how the bot is started, how people get in, and how a number is linked.

| | Pterodactyl / original | This deployment |
|---|---|---|
| Process | `node index.js` (Telegram bot + bot) | `node web.js` (HTTP app + bot) |
| Access | Telegram pairing codes | email + password accounts, 30-day session cookie |
| Pairing | code typed into Telegram | code shown on the dashboard |
| Session storage | `database/sessions/<number>/` on disk | Postgres `bot_kv` (Render has no disk) |
| Needs a Telegram bot | yes | no |

## Pages

| Route | What it is |
|---|---|
| `/signup` | create an account (email, password ≥ 8 chars, optional invite code) |
| `/login` | sign in |
| `/` | home: device counts and quick actions |
| `/pair` | pair a device, copy the code, countdown and expiry |
| `/devices` | every linked number: copy it, or unlink it |
| `/how-to-link` | step-by-step linking and the common failures (public) |
| `/about` · `/contact` | what the bot is, how to reach support (public) |

Passwords are hashed with scrypt (`node:crypto`, no native build step). Sessions are
30-day random tokens stored **hashed** in `app_sessions`, sent as an `HttpOnly`,
`SameSite=Lax` cookie (plus `Secure` behind Render's proxy). Sign-in and sign-up are
throttled to 8 attempts per 10 minutes per IP/email.

## Environment variables

| Key | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Neon **pooler** URL. Holds auth credentials, the paired-number registry and the accounts. |
| `DIRECT_URL` | yes | Neon **direct** (non-pooler) URL — Prisma needs it even though this entry point never migrates. |
| `NODE_VERSION` | yes | `22.12.0`. `mzazibaileys` is ESM-only and `case.js` loads it with `require()`, which Node 20 refuses — on Node 20 every command throws "require() of ES Module not supported". |
| `ALLOW_SIGNUP` | no | `1` (default, open signup — no invite code) or `0` to close registrations. |
| `MAX_SESSIONS` | no | Total WhatsApp sockets this instance will hold. The free plan has 512 MB of RAM, so keep it low (2–3) until you move to a larger instance. |
| `NUMBERS_PER_USER` | no | Default `10`. Devices one account may link. |
| `MZAZI_PAIRING_CODE` | no | Default `MZAZIBOT` (the fork's branded code). |
| `XMD_BOT_API_KEY`, `TELEGRAM_BOT_TOKEN`, `PAYSTACK_*`, `MZAZI_API_KEY` | no | Only used by features inherited from the original bot (website-hosted commands, payments, Telegram). The bot runs without them. |

## Deploy

1. Push this repo.
2. Render → **New → Web Service** → public Git repository → this repo.
3. Runtime **Node**, plan **Free**, health check path `/health`.
4. Build command: `npm install --no-audit --no-fund && npx prisma generate`
   Start command: `node web.js`
5. Add the env vars above, then deploy.

## Pairing

1. Open `https://<service>.onrender.com/signup` and create an account (invite code
   if `SIGNUP_CODE` is set).
2. On the dashboard, type the number in full international format, digits only
   (`254712345678`) and press **Get pairing code**.
3. On that phone: **WhatsApp → Settings → Linked devices → Link with phone number**,
   then enter the code shown on the page (the fork's code is `MZAZ-IBOT` by default).
4. The page flips to **Connected** on its own. Reloading keeps the code on screen.

The socket that issues the code only exists to obtain it; once the phone accepts, it
is closed and the normal session is opened from the saved credentials, so
anti-delete, anti-call, group events and the whole command set are active.

## Behaviour worth knowing

- **Sessions survive restarts.** Credentials live in Postgres, so a redeploy or a
  free-plan restart does not need the phone again. `auth:<number>:creds` and
  `auth:<number>:keys` are the rows; unlink deletes them.
- **Unfinished pairings are cleaned automatically.** Before a code is requested, any
  unregistered credentials left by an abandoned attempt are wiped — WhatsApp closes
  the socket immediately for those, which is what produced "Connection Closed".
- **No reconnect storms.** A socket that was never registered is not reconnected at
  all, and a registered one backs off up to 60 s. Previously an abandoned pairing
  reconnected every ~2 seconds until WhatsApp started refusing the number.
- **Free plan sleeps after 15 minutes of no traffic.** `web.js` pings its own
  `/health` every 10 minutes when `RENDER_EXTERNAL_URL` (or `SELF_URL`) is present.
- **A watchdog** re-opens a socket every 45 s if a paired number is not connected.
- Per-session JSON files (`groups.json`, `autoread.json`, group settings…) still live
  on disk and therefore reset on redeploy — the pairing is what must persist.
