FROM node:20-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends lua5.4 ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; \
    elif [ -f package.json ]; then npm install --omit=dev; \
    else npm init -y && npm install --omit=dev discord.js; fi

COPY . .

RUN mkdir -p /app/tmp /app/data

ENV NODE_ENV=production
ENV PORT=3000

EXPOSE 3000

CMD ["node", "bot/discord_bot.js"]
