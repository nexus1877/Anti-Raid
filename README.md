# Oxygen Anti-Raid

Discord Anti-Raid engine and HTTP API server powered by Node.js, `discord.js`, and `lua5.4`.

## Features
- **AI + Heuristic Anti-Raid (`bot/ai_antiraid.js`)**: Detects coordinated join bursts, fresh accounts, raid username patterns, message floods, duplicate spam, mass mentions, and phishing/invite links with optional Gemini or OpenAI verification and automatic lockdown escalation.
- **Discord Bot & HTTP API (`bot/discord_bot.js`)**: Slash commands (`/obfuscator`, `/obf`, `/apikey`, `/help`), prefix commands (`!obf`, `!antiraid`), REST endpoints (`/api/obfuscate`, `/api/keys`, `/api/requests`, `/api/health`), and web asset serving.
- **Render & Memory Optimizer (`bot/render_speed.js`)**: LRU build cache, asset TTL cache, concurrency job queue, gzip compression, and memory ceiling trimming.

## Environment Variables
| Variable | Required | Description |
| --- | --- | --- |
| `DISCORD_TOKEN` | Recommended | Discord bot token (HTTP server still runs if omitted) |
| `OXYGEN_OWNER_ID` | Optional | Discord user ID exempt from anti-raid & granted admin access |
| `OXYGEN_ADMIN_KEY` | Optional | Admin key for `/api/keys` and `/api/requests` |
| `OXYGEN_API_KEYS` | Optional | Comma-separated initial API keys |
| `ANTIRAID_ENABLED` | Optional | `true` (default) or `false` |
| `ANTIRAID_LOG_CHANNEL_ID` | Optional | Channel ID for anti-raid action embeds |
| `GEMINI_API_KEY` | Optional | Gemini API key for AI threat evaluation |
| `OPENAI_API_KEY` | Optional | OpenAI API key fallback |
| `ALLOWED_CHANNEL_ID` | Optional | Restrict bot commands to a specific channel ID |
| `PORT` | Optional | HTTP server port (default `3000`) |

## Run with Docker
```bash
docker build -t oxygen-antiraid .
docker run -d \
  -p 3000:3000 \
  -e DISCORD_TOKEN="your_discord_bot_token" \
  -e GEMINI_API_KEY="your_gemini_api_key" \
  -e OXYGEN_ADMIN_KEY="your_admin_key" \
  --name oxygen-antiraid \
  oxygen-antiraid
# Run Locally
npm install discord.js
node bot/discord_bot.js
