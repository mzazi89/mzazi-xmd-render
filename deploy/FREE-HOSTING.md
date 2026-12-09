# Running MZAZI XMD for free

The Render services are suspended. Not a code fault and not something a redeploy
can fix — Render suspended the **whole workspace** for billing:

```
GET /v1/services/srv-dca6dfbrjlhs738uss5g
  suspended  : "suspended"
  suspenders : ["billing"]
POST /v1/services/.../resume
  {"message":"only services suspended by a user can be resumed"}
```

Render's own free-tier documentation explains the trap we fell into:

> If you consume all of your outbound bandwidth during a given month, Render
> bills you for a supplementary amount. **If you haven't added a payment method,
> Render instead suspends all of your Free services for the remainder of the
> month.**
>
> Render grants **750 Free instance hours** to each workspace per calendar
> month. If you consume all of them, Render **suspends** all of your Free web
> services until the start of the next month.
>
> Render may suspend a Free web service that **initiates an uncommonly high
> volume of traffic** over the public internet.

A WhatsApp bot is the worst possible tenant for that model. It never idles (so
the 15-minute spin-down never saves you a thing), it holds a socket 24/7, and
every `.play`, sticker and saved status is media in both directions. Today is
**9 December**, so a usage-based suspension would not lift until **1 January**.

Free PaaS is the wrong shape for this workload. A free **VM** is the right one:
no bandwidth accounting, no spin-down, no sleeping socket.

Two honest paths. Both cost nothing.

---

## Path A — Oracle Cloud Always Free (recommended)

A real always-on VM, not a sleeping container. **2 OCPU / 12 GB RAM** on Ampere
ARM since Oracle halved the allowance in 2026 (it was 4/24), plus 200 GB of
block storage. That is roughly 20× what the bot needs.

**Cost: $0, indefinitely.** Oracle does require a card **for identity
verification** — a ~$1 authorisation that is released, not a charge. The
Always Free resources never bill. If you have any Visa/Mastercard, this is the
answer.

1. Sign up at <https://www.oracle.com/cloud/free/>. Choose the **Always Free**
   resources, home region closest to Kenya (Johannesburg or Frankfurt).
2. **Compute → Instances → Create instance**
   - Image: **Ubuntu 24.04**
   - Shape: **VM.Standard.A1.Flex** — 2 OCPU, 12 GB (Ampere)
   - Add your SSH public key (`ssh-keygen -t ed25519` on your laptop if you
     don't have one).
3. Open the panel port: **VCN → Security List → Add Ingress Rule** —
   source `0.0.0.0/0`, TCP, destination port **3000**. The box's own iptables
   ruleset is handled by the installer, but the cloud firewall is not.
4. SSH in and run the installer — the repo is public, so no token is needed:

   ```bash
   ssh ubuntu@<public-ip>
   sudo bash -c "$(curl -fsSL https://raw.githubusercontent.com/mzazi89/mzazi-xmd-render/main/deploy/install.sh)"
   ```

   If `curl` is missing: `sudo apt-get update && sudo apt-get install -y curl`.

   *Out of capacity* on Ampere is normal in busy regions: try the other
   availability domain, or a different home region (Johannesburg and Frankfurt
   are usually healthier than Ashburn). Capacity frees up; it is worth retrying
   rather than paying.

5. Fill `/etc/mzazi-xmd.env` (template at `deploy/env.example`), then:

   ```bash
   sudo systemctl restart mzazi-xmd
   journalctl -u mzazi-xmd -f
   ```

6. Open `http://<public-ip>:3000`, log in, and the paired number reconnects on
   its own — the Baileys auth state lives in Neon, not on the box.

Then delete the suspended Render services so they stop counting against that
workspace.

---

## Path B — a spare Android phone (no card, no signup)

Baileys only makes **outbound** connections, so the bot does not need a public
IP, port forwarding, or a SIM with a static address. A phone on ordinary Wi-Fi
works. This is the genuinely card-free option.

1. Install **Termux** (from F-Droid, not the Play Store version).
2. Inside Termux:

   ```bash
   pkg update -y && pkg install -y proot-distro
   proot-distro install ubuntu
   proot-distro login ubuntu
   ```

3. Inside that Ubuntu shell, the same path as above:

   ```bash
   apt-get update && apt-get install -y git sudo
   git clone https://github.com/mzazi89/mzazi-xmd-render.git /opt/src
   bash /opt/src/deploy/install.sh
   ```

   (`systemd` does not run inside proot — start the bot by hand instead:
   `cd /opt/mzazi-xmd && set -a && . /etc/mzazi-xmd.env && set +a && node web.js`.)

4. In Termux: `termux-wake-lock`, then disable battery optimisation for Termux
   in Android settings. Keep the phone on the charger.

**Honest limits:** it dies when the power goes out or the Wi-Fi drops, and the
panel is only reachable on your own network (`http://<phone-ip>:3000`) unless you
add a tunnel. Fine as an interim so the bot is not offline for three weeks; not
fine long-term.

---

## What moves, and what doesn't

| Piece | Where it lives now | Action |
|---|---|---|
| WhatsApp pairing / auth state | Neon `bot_kv` | nothing — reconnects automatically |
| 1258 commands | Neon `bot_commands` | nothing |
| Panel accounts, devices | Neon | nothing |
| Code | GitHub `mzazi-xmd-render` | nothing |
| Compute | was Render (suspended) | move to a VM |
| Website + admin | Vercel | untouched |
