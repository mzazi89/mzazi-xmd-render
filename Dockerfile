# MZAZI XMD — always-on container image
#
# Runs the same web pairing panel (`node web.js`) as the Render deployment.
# WhatsApp credentials live in Postgres (bot_kv), so the container itself is
# stateless: restarts, redeploys and host migrations do not unlink a number.

FROM node:22-bookworm-slim

# ffmpeg is needed by the audio/video commands; openssl by Prisma's engine.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    NODE_OPTIONS=--max-old-space-size=460

WORKDIR /app

# Install dependencies first so a code change does not reinstall node_modules.
COPY package*.json .npmrc ./
COPY prisma ./prisma
COPY scripts/patch-pairing.js ./scripts/patch-pairing.js
RUN npm ci --no-audit --no-fund

COPY . .
RUN mkdir -p database/sessions

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/health',r=>process.exit(r.statusCode<400?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "web.js"]
