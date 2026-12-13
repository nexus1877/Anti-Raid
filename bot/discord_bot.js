const { createAntiRaidEngine } = require("./ai_antiraid");
const renderSpeed = require("./render_speed");
const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ButtonBuilder,
  ButtonStyle,
  AttachmentBuilder,
  SlashCommandBuilder,
  PermissionFlagsBits,
  REST,
  Routes,
} = require("discord.js");
const { spawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");

const TOKEN = process.env.DISCORD_TOKEN;
const ADMIN_KEY = process.env.OXYGEN_ADMIN_KEY || "";
const OWNER_ID = process.env.OXYGEN_OWNER_ID || "";
const BOT_NAME = "Oxygen Obfuscator";
const COLOR_MAIN = 0x141414;
const COLOR_GOLD = 0x8b5cf6;
const AUTO_DELETE_DELAY = 60 * 1000;
const MAX_FILE_SIZE = 1024 * 1024;
const MAX_BODY_SIZE = 2 * 1024 * 1024;
const TEMP_DIR = path.join(process.cwd(), "tmp");
const DATA_DIR = path.join(process.cwd(), "data");
const KEYS_FILE = path.join(DATA_DIR, "api_keys.json");

if (!fs.existsSync(TEMP_DIR)) {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
}
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function findWebFile(targetNames) {
  const wanted = targetNames.map((n) => n.toLowerCase());
  const roots = Array.from(new Set([
    __dirname,
    path.resolve(__dirname, ".."),
    path.resolve(__dirname, "..", ".."),
    process.cwd(),
    path.resolve(process.cwd(), ".."),
  ]));
  const hits = [];
  function walk(dir, depth) {
    if (depth > 3) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      const name = ent.name;
      if (name === "node_modules" || name === ".git" || name === "temp" || name === "data") continue;
      const full = path.join(dir, name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile() && wanted.includes(name.toLowerCase())) {
        hits.push(full);
      }
    }
  }
  for (const r of roots) walk(r, 0);
  if (hits.length === 0) return null;
  hits.sort((a, b) => {
    const aW = a.toLowerCase().includes("website") ? 0 : 1;
    const bW = b.toLowerCase().includes("website") ? 0 : 1;
    if (aW !== bW) return aW - bW;
    return a.length - b.length;
  });
  try { return fs.readFileSync(hits[0], "utf8"); } catch (e) { return null; }
}

function loadWebHtml() {
  return renderSpeed.getCachedAsset("index.html", () => {
    const found = findWebFile(["index.html", "oxygen-web.html", "website.html"]);
    if (found) return found;
    return "&lt;!DOCTYPE html&gt;&lt;html&gt;&lt;body style=&#39;background:#07060b;color:#fff;font-family:sans-serif;padding:40px&#39;&gt;&lt;h2&gt;Website file not found&lt;/h2&gt;&lt;p&gt;Place index.html inside src/WebSite/index.html&lt;/p&gt;&lt;/body&gt;&lt;/html&gt;";
  });
}

function loadWebAsset(fileName) {
  return renderSpeed.getCachedAsset("asset:" + fileName, () => findWebFile([fileName]));
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

const antiRaid = createAntiRaidEngine({ client, ownerId: OWNER_ID });

client.on("guildMemberAdd", (member) => {
  antiRaid.onMemberJoin(member).catch(() => {});
});

const LEVELS = {
  light: "LIGHT - Fast / Minimal protection",
  medium: "MEDIUM - Balanced / Recommended",
  max: "MAX - Maximum / Heavy protection",
};

const PRESET_MAP = {
  light: "Light",
  medium: "Medium",
  max: "Strong",
};

const MODES = {
  offline: "OFFLINE - Local processing",
  online: "ONLINE - NovaKey",
};

const DELIVERY = {
  here: "Channel - Send in this channel",
  dm: "DM - Send via direct message",
};

const sessions = new Map();
const requestLogs = [];
const requestMap = new Map();
const rateBuckets = new Map();
const apiKeys = new Map();

function sha256(str) {
  return crypto.createHash("sha256").update(String(str)).digest("hex");
}

function loadApiKeys() {
  try {
    if (fs.existsSync(KEYS_FILE)) {
      const arr = JSON.parse(fs.readFileSync(KEYS_FILE, "utf8"));
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (item && item.hash && item.active !== false) {
            apiKeys.set(item.hash, item);
          }
        }
      }
    }
  } catch (e) {}
  const envKeys = (process.env.OXYGEN_API_KEYS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  envKeys.forEach((rawKey, idx) => {
    const h = sha256(rawKey);
    if (!apiKeys.has(h)) {
      apiKeys.set(h, {
        id: "env_" + (idx + 1),
        hash: h,
        label: "Env Key #" + (idx + 1),
        discordUserId: "",
        email: "",
        createdAt: new Date().toISOString(),
        uses: 0,
        active: true,
      });
    }
  });
}

function saveApiKeys() {
  try {
    const list = Array.from(apiKeys.values());
    fs.writeFileSync(KEYS_FILE, JSON.stringify(list, null, 2), "utf8");
  } catch (e) {}
}

loadApiKeys();

function createApiKeyRecord({ label = "Workspace", discordUserId = "", email = "" }) {
  const rawKey = "oxy_live_" + crypto.randomBytes(18).toString("hex");
  const hash = sha256(rawKey);
  const rec = {
    id: "key_" + crypto.randomBytes(4).toString("hex"),
    hash,
    label: String(label).slice(0, 64),
    discordUserId: String(discordUserId || "").trim(),
    email: String(email || "").trim(),
    createdAt: new Date().toISOString(),
    uses: 0,
    active: true,
  };
  apiKeys.set(hash, rec);
  saveApiKeys();
  return { rawKey, rec };
}

function verifyApiKey(rawKey) {
  if (!rawKey || typeof rawKey !== "string") return null;
  const h = sha256(rawKey.trim());
  const rec = apiKeys.get(h);
  if (!rec || rec.active === false) return null;
  return rec;
}

function recordRequestLog(entry) {
  requestLogs.unshift(entry);
  requestMap.set(entry.requestId, entry);
  if (requestLogs.length > 500) {
    const removed = requestLogs.pop();
    if (removed) requestMap.delete(removed.requestId);
  }
}

function checkRateLimit(ip, limit = 15, windowMs = 60000) {
  const now = Date.now();
  let bucket = rateBuckets.get(ip);
  if (!bucket || now - bucket.start > windowMs) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count <= limit;
}

const ALLOWED_CHANNEL_ID = process.env.ALLOWED_CHANNEL_ID || "";
const ALLOWED_CHANNEL_NAME = "oxygen-obf";
function normChannelName(n) {
  return (n || "").toLowerCase().replace(/[^a-z0-9-]/g, "");
}
function isAllowedChannel(channel) {
  if (!channel || !channel.guild) return true;
  if (ALLOWED_CHANNEL_ID) return channel.id === ALLOWED_CHANNEL_ID;
  return normChannelName(channel.name) === ALLOWED_CHANNEL_NAME;
}

function divider() {
  return "━━━━━━━━━━━━━━━━━━━━━━";
}

function getBotAvatar() {
  return client.user ? client.user.displayAvatarURL() : null;
}

function cleanTemp(files) {
  for (const f of files) {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    } catch (e) {}
  }
}

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith("https") ? https : http;
    const req = proto.get(url, { timeout: 10000 }, (res) => {
      if (res.statusCode !== 200) {
        reject(new Error("Failed to fetch URL: " + res.statusCode));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_FILE_SIZE) {
          req.destroy();
          reject(new Error("File too large (max 1MB)"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timed out"));
    });
  });
}

function isAllowedRawUrl(url) {
  return (
    url.includes("raw.githubusercontent.com") ||
    url.includes("pastebin.com/raw") ||
    url.includes("hastebin.com")
  );
}

async function resolveCodeFromText(text) {
  const trimmed = (text || "").trim();
  if (/^https?:\/\//i.test(trimmed)) {
    if (!isAllowedRawUrl(trimmed)) {
      throw new Error("Only raw GitHub, Pastebin, or Hastebin URLs are supported.");
    }
    return await fetchUrl(trimmed);
  }
  return trimmed;
}

async function getCodeFromAttachment(attachment) {
  if (!attachment.name || !attachment.name.endsWith(".lua")) {
    throw new Error("Only .lua files are supported.");
  }
  if (attachment.size > MAX_FILE_SIZE) {
    throw new Error("File too large (max 1MB).");
  }
  const code = await fetchUrl(attachment.url);
  return { code, fileName: attachment.name };
}

function obfuscateCode(code, preset, tmpIn, tmpOut, mode) {
  if (mode !== "online") {
    const cached = renderSpeed.getCachedBuild(code, preset, mode);
    if (cached) return Promise.resolve(cached);
  }
  const runTask = () => {
    fs.writeFileSync(tmpIn, code, "utf8");
    return new Promise((resolve, reject) => {
      const proc = spawn("lua5.4", [
        mode === "online" ? "src/NovaKey.lua" : "main.lua",
        "--preset", preset,
        "--out", tmpOut,
        tmpIn,
      ], { cwd: process.cwd() });
      let stderr = "";
      let stdout = "";
      const timer = setTimeout(() => {
        proc.kill("SIGKILL");
        reject(new Error("Obfuscation timed out after 2 minutes. Try a smaller script or LIGHT preset."));
      }, 120000);
    proc.stderr.on("data", (d) => { stderr += d; });
    proc.stdout.on("data", (d) => { stdout += d; });
    proc.on("error", (e) => { clearTimeout(timer); reject(e); });
    proc.on("close", (status, signal) => {
      clearTimeout(timer);
      if (status !== 0) {
        const lines = (stderr + "\n" + stdout)
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
        const errLine = lines.find((line) => /^lua[^:]*:/i.test(line)) || lines.filter((line) => /^error/i.test(line)).pop();
        const detail = errLine
          || lines.find((line) => !/^stack traceback:/i.test(line) && !/^\[C\]:/i.test(line))
          || (signal
            ? `Obfuscation failed: lua5.4 was killed (${signal}). The machine ran out of memory.`
            : "Obfuscation failed");
        reject(new Error(detail.length > 1800 ? detail.slice(0, 1800) + "..." : detail));
        return;
      }
      try {
        const outCode = fs.readFileSync(tmpOut, "utf8");
        if (mode !== "online") {
          renderSpeed.setCachedBuild(code, preset, mode, outCode);
        }
        resolve(outCode);
      } catch (e) {
        reject(e);
      }
    });
  });
  };
  return renderSpeed.runQueued(runTask, code.length);
}

function processingEmbed(user) {
  return new EmbedBuilder()
    .setTitle("OXYGEN  —  PROCESSING")
    .setDescription("Your file is being processed...\nPlease wait.")
    .setColor(COLOR_GOLD)
    .setAuthor({ name: BOT_NAME, iconURL: getBotAvatar() })
    .setThumbnail(user.displayAvatarURL())
    .addFields(
      { name: "User", value: `${user}`, inline: true },
      { name: "Status", value: "Processing", inline: true },
      { name: "Note", value: `Server messages will be deleted after ${AUTO_DELETE_DELAY / 1000} seconds.`, inline: false }
    )
    .setFooter({ text: "Oxygen Obfuscator" });
}

function setupEmbed(user, session) {
  const e = new EmbedBuilder()
    .setTitle("OXYGEN  —  OBFUSCATOR")
    .setDescription(`${divider()}\nConfigure your obfuscation below.`)
    .setColor(COLOR_MAIN)
    .setAuthor({ name: BOT_NAME, iconURL: getBotAvatar() })
    .setThumbnail(user.displayAvatarURL())
    .addFields(
      { name: "Protection Level", value: session.chosen.level ? LEVELS[session.level] : "Not selected", inline: false },
      { name: "Execution Mode", value: session.chosen.mode ? MODES[session.mode] : "Not selected", inline: false },
      { name: "Delivery Method", value: session.chosen.delivery ? DELIVERY[session.delivery] : "Not selected", inline: false }
    )
    .setFooter({ text: "Oxygen Obfuscator" });
  if (session.mode === "online") {
    e.addFields({ name: "NovaKey", value: "Enabled - runs from the secure server", inline: false });
  }
  return e;
}

function errorEmbed(user, message) {
  return new EmbedBuilder()
    .setTitle("OXYGEN  —  ERROR")
    .setDescription(message)
    .setColor(COLOR_MAIN)
    .setAuthor({ name: BOT_NAME, iconURL: getBotAvatar() })
    .setThumbnail(user.displayAvatarURL())
    .setFooter({ text: "Oxygen Obfuscator" });
}

function helpEmbed() {
  return new EmbedBuilder()
    .setTitle("OXYGEN  —  OBFUSCATOR")
    .setDescription(`${divider()}\nObfuscate your scripts with full control over level, mode and delivery.`)
    .setColor(COLOR_MAIN)
    .setAuthor({ name: BOT_NAME, iconURL: getBotAvatar() })
    .setThumbnail(getBotAvatar())
    .addFields(
      { name: "Slash Commands", value: "/obfuscator - Open obfuscator panel\n/obf - Shortcut\n/apikey - Manage API keys (Admin)\n/help - This menu", inline: false },
      { name: "Prefix Commands", value: "!obf / .obf / !obfuscator / .obfuscator\n!help / .help\n\nExample:\n!obf + attach file\n!obf print(\"hello\")\n!obf https://raw.githubusercontent.com/...", inline: false },
      { name: "Protection Levels", value: "LIGHT - Fast\nMEDIUM - Balanced\nMAX - Maximum", inline: true },
      { name: "Execution Modes", value: "OFFLINE - Without NovaKey\nONLINE - NovaKey", inline: true },
      { name: "Delivery", value: "Channel / DM", inline: true },
      { name: "Privacy", value: `Server messages are deleted after ${AUTO_DELETE_DELAY / 1000} seconds. DM results are never deleted.`, inline: false }
    )
    .setFooter({ text: "Oxygen Obfuscator" });
}

function doneEmbed(user, level, mode, filename, delivery = "here") {
  const note = delivery === "dm"
    ? `Server messages will be deleted after ${AUTO_DELETE_DELAY / 1000} seconds. Your DM will NOT be deleted.`
    : `Messages will be deleted after ${AUTO_DELETE_DELAY / 1000} seconds.`;
  return new EmbedBuilder()
    .setTitle("OXYGEN  —  READY")
    .setDescription("Your file is ready.")
    .setColor(COLOR_GOLD)
    .setAuthor({ name: BOT_NAME, iconURL: getBotAvatar() })
    .setThumbnail(user.displayAvatarURL())
    .addFields(
      { name: "Level", value: level.toUpperCase(), inline: true },
      { name: "Mode", value: mode.toUpperCase(), inline: true },
      { name: "File", value: filename, inline: false },
      { name: "Note", value: note, inline: false }
    )
    .setFooter({ text: "Oxygen Obfuscator" });
}

function buildComponents(sessionId, session, disabled = false) {
  const ready = session.chosen.level && session.chosen.mode && session.chosen.delivery;
  const levelRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`level_${sessionId}`)
      .setPlaceholder("Protection Level")
      .setDisabled(disabled)
      .addOptions([
        { label: "LIGHT", description: "Fast / Minimal protection", value: "light", default: session.level === "light" },
        { label: "MEDIUM", description: "Balanced / Recommended", value: "medium", default: session.level === "medium" },
        { label: "MAX", description: "Maximum / Heavy protection", value: "max", default: session.level === "max" },
      ])
  );
  const modeRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`mode_${sessionId}`)
      .setPlaceholder("Execution Mode")
      .setDisabled(disabled)
      .addOptions([
        { label: "OFFLINE", description: "Without NovaKey", value: "offline", default: session.mode === "offline" },
        { label: "ONLINE", description: "NovaKey", value: "online", default: session.mode === "online" },
      ])
  );
  const deliveryRow = new ActionRowBuilder().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(`delivery_${sessionId}`)
      .setPlaceholder("Delivery Method")
      .setDisabled(disabled)
      .addOptions([
        { label: "Channel", description: "Send in this channel", value: "here", default: session.delivery === "here" },
        { label: "DM", description: "Send via direct message", value: "dm", default: session.delivery === "dm" },
      ])
  );
  const buttonRow = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`obfuscate_${sessionId}`)
      .setLabel("Obfuscate")
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled || !ready),
    new ButtonBuilder()
      .setCustomId(`cancel_${sessionId}`)
      .setLabel("Cancel")
      .setStyle(ButtonStyle.Danger)
      .setDisabled(disabled)
  );
  return [levelRow, modeRow, deliveryRow, buttonRow];
}

function deleteAfter(messages) {
  setTimeout(() => {
    for (const m of messages) {
      if (!m) continue;
      m.delete().catch(() => {});
    }
  }, AUTO_DELETE_DELAY);
}

function makeSessionId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

const commands = [
  new SlashCommandBuilder()
    .setName("obfuscator")
    .setDescription("Open Oxygen Obfuscator panel")
    .addAttachmentOption(o => o.setName("file").setDescription("File to obfuscate").setRequired(false))
    .addStringOption(o => o.setName("code").setDescription("Paste code or a raw URL").setRequired(false)),
  new SlashCommandBuilder()
    .setName("obf")
    .setDescription("Shortcut for /obfuscator")
    .addAttachmentOption(o => o.setName("file").setDescription("File to obfuscate").setRequired(false))
    .addStringOption(o => o.setName("code").setDescription("Paste code or a raw URL").setRequired(false)),
  new SlashCommandBuilder()
    .setName("apikey")
    .setDescription("Manage Oxygen API keys")
    .addSubcommand(s =>
      s.setName("create")
        .setDescription("Generate a new Pro API key")
        .addStringOption(o => o.setName("label").setDescription("Workspace label").setRequired(false))
        .addUserOption(o => o.setName("user").setDescription("Link Discord user for DM").setRequired(false))
    )
    .addSubcommand(s => s.setName("list").setDescription("List provisioned API keys"))
    .addSubcommand(s =>
      s.setName("revoke")
        .setDescription("Revoke an API key by ID or raw key")
        .addStringOption(o => o.setName("target").setDescription("Key ID or oxy_live_...").setRequired(true))
    ),
  new SlashCommandBuilder()
    .setName("help")
    .setDescription("Show Oxygen Obfuscator commands"),
].map(c => c.toJSON());

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag} - ${BOT_NAME}`);
  try {
    const rest = new REST({ version: "10" }).setToken(TOKEN);
    const data = await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
    console.log(`Synced ${data.length} commands`);
  } catch (e) {
    console.log("Sync error:", e);
  }
});

client.on("interactionCreate", async (interaction) => {
  if (interaction.isChatInputCommand() && interaction.commandName === "apikey") {
    const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ||
      (OWNER_ID && interaction.user.id === OWNER_ID);
    if (!isAdmin) {
      await interaction.reply({ content: "You do not have permission to manage API keys.", ephemeral: true });
      return;
    }
    const sub = interaction.options.getSubcommand();
    if (sub === "create") {
      const label = interaction.options.getString("label") || "Discord Key";
      const targetUser = interaction.options.getUser("user");
      const { rawKey, rec } = createApiKeyRecord({
        label,
        discordUserId: targetUser ? targetUser.id : "",
      });
      await interaction.reply({
        content: `API Key Created\nID: \`${rec.id}\`\nLabel: **${rec.label}**\nKey: \`${rawKey}\`\nKeep this key secret.`,
        ephemeral: true,
      });
      return;
    }
    if (sub === "list") {
      const rows = Array.from(apiKeys.values()).map((k) =>
        `• \`${k.id}\` | **${k.label}** | uses: ${k.uses} | active: ${k.active !== false}`
      );
      await interaction.reply({
        content: rows.length ? rows.join("\n").slice(0, 1900) : "No API keys provisioned.",
        ephemeral: true,
      });
      return;
    }
    if (sub === "revoke") {
      const target = interaction.options.getString("target").trim();
      let found = null;
      const byHash = apiKeys.get(sha256(target));
      if (byHash) {
        found = byHash;
      } else {
        for (const rec of apiKeys.values()) {
          if (rec.id === target) {
            found = rec;
            break;
          }
        }
      }
      if (!found) {
        await interaction.reply({ content: "API key not found.", ephemeral: true });
        return;
      }
      found.active = false;
      saveApiKeys();
      await interaction.reply({ content: `Revoked API key \`${found.id}\` (${found.label}).`, ephemeral: true });
      return;
    }
  }

  if (!isAllowedChannel(interaction.channel)) return;
  if (interaction.isChatInputCommand()) {
    if (interaction.commandName === "help") {
      await interaction.reply({ embeds: [helpEmbed()] });
      return;
    }
    if (interaction.commandName === "obfuscator" || interaction.commandName === "obf") {
      let codeText = interaction.options.getString("code") || "";
      let fileName = "script.lua";
      const file = interaction.options.getAttachment("file");
      if (file) {
        try {
          const r = await getCodeFromAttachment(file);
          codeText = r.code;
          fileName = r.fileName;
        } catch (e) {
          await interaction.reply({ embeds: [errorEmbed(interaction.user, e.message)], ephemeral: true });
          return;
        }
      } else if (codeText) {
        try {
          codeText = await resolveCodeFromText(codeText);
        } catch (e) {
          await interaction.reply({ embeds: [errorEmbed(interaction.user, e.message)], ephemeral: true });
          return;
        }
      }
      if (!codeText) codeText = "print('hello')";
      if (codeText.length > MAX_FILE_SIZE) {
        await interaction.reply({ embeds: [errorEmbed(interaction.user, "Code too large (max 1MB).")], ephemeral: true });
        return;
      }
      const sessionId = makeSessionId();
      const session = { authorId: interaction.user.id, codeText, fileName, level: "medium", mode: "offline", delivery: "here", chosen: { level: true, mode: true, delivery: true }, originalMessage: null };
      sessions.set(sessionId, session);
      await interaction.reply({
        embeds: [setupEmbed(interaction.user, session)],
        components: buildComponents(sessionId, session),
      });
      return;
    }
    return;
  }

  if (interaction.isStringSelectMenu()) {
    const [type, sessionId] = interaction.customId.split("_");
    const session = sessions.get(sessionId);
    if (!session) {
      await interaction.reply({ content: "This panel expired. Run /obf again.", ephemeral: true });
      return;
    }
    if (interaction.user.id !== session.authorId) {
      await interaction.reply({ content: "This panel belongs to another user.", ephemeral: true });
      return;
    }
    const value = interaction.values[0];
    if (type === "level") { session.level = value; session.chosen.level = true; }
    if (type === "mode") { session.mode = value; session.chosen.mode = true; }
    if (type === "delivery") { session.delivery = value; session.chosen.delivery = true; }
    await interaction.update({
      embeds: [setupEmbed(interaction.user, session)],
      components: buildComponents(sessionId, session),
    });
    return;
  }

  if (interaction.isButton()) {
    let [type, sessionId] = interaction.customId.split("_");
    const session = sessions.get(sessionId);
    if (!session) {
      await interaction.reply({ content: "This panel expired. Run /obf again.", ephemeral: true });
      return;
    }
    if (interaction.user.id !== session.authorId) {
      await interaction.reply({ content: "This panel belongs to another user.", ephemeral: true });
      return;
    }
    if (type === "nkdecline") {
      const e = new EmbedBuilder()
        .setTitle("OXYGEN  —  CANCELLED")
        .setDescription("The obfuscation process has been cancelled")
        .setColor(COLOR_MAIN)
        .setThumbnail(interaction.user.displayAvatarURL());
      await interaction.update({ embeds: [e], components: buildComponents(sessionId, session, true) });
      sessions.delete(sessionId);
      return;
    }
    if (type === "nkaccept") {
      session.nkConfirmed = true;
      type = "obfuscate";
    }
    if (type === "cancel") {
      const e = new EmbedBuilder()
        .setTitle("OXYGEN  —  CANCELLED")
        .setDescription("Operation cancelled.")
        .setColor(COLOR_MAIN)
        .setThumbnail(interaction.user.displayAvatarURL());
      await interaction.update({ embeds: [e], components: buildComponents(sessionId, session, true) });
      sessions.delete(sessionId);
      return;
    }
    if (type === "obfuscate") {
      if (!(session.chosen.level && session.chosen.mode && session.chosen.delivery)) {
        await interaction.reply({ content: "Choose a protection level, a mode and a delivery method first.", ephemeral: true });
        return;
      }
      if (session.mode === "online" && !session.nkConfirmed) {
        const e = new EmbedBuilder()
          .setTitle("OXYGEN  —  NOVAKEY WARNING")
          .setDescription("Online mode runs your script through the Nova Key server. If anything happens to the server, your script will stop working in Roblox.\n\nBy continuing you confirm you take responsibility and Oxygen is not liable for any downtime.")
          .setColor(COLOR_GOLD)
          .setThumbnail(interaction.user.displayAvatarURL());
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`nkaccept_${sessionId}`).setLabel("Yes, I understand").setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`nkdecline_${sessionId}`).setLabel("No, cancel").setStyle(ButtonStyle.Danger),
        );
        await interaction.update({ embeds: [e], components: [row] });
        return;
      }
      await interaction.update({
        embeds: [processingEmbed(interaction.user)],
        components: buildComponents(sessionId, session, true),
      });
      const procMsg = interaction.message;
      const tmpId = Date.now() + "_" + Math.random().toString(36).slice(2);
      const tmpIn = path.join(TEMP_DIR, tmpId + ".lua");
      const tmpOut = path.join(TEMP_DIR, tmpId + ".obfuscated.lua");
      let result;
      try {
        const preset = PRESET_MAP[session.level] || "Medium";
        result = await obfuscateCode(session.codeText, preset, tmpIn, tmpOut, session.mode);
      } catch (e) {
        await interaction.followUp({ embeds: [errorEmbed(interaction.user, e.message)], ephemeral: true });
        sessions.delete(sessionId);
        cleanTemp([tmpIn, tmpOut]);
        return;
      }
      cleanTemp([tmpIn, tmpOut]);
      const outName = `oxygen_${session.level}_${session.fileName}`;
      const file = new AttachmentBuilder(Buffer.from(result, "utf8"), { name: outName });
      const done = doneEmbed(interaction.user, session.level, session.mode, outName, session.delivery);
      const toDelete = [];
      if (session.originalMessage) toDelete.push(session.originalMessage);
      if (procMsg) toDelete.push(procMsg);
      if (session.delivery === "dm") {
        try {
          await interaction.user.send({ embeds: [done], files: [file] });
          await interaction.followUp({ content: `Result sent to your DM, ${interaction.user}.`, ephemeral: true });
        } catch {
          await interaction.followUp({ content: "Could not send DM. Please open your DMs and try again.", ephemeral: true });
          sessions.delete(sessionId);
          return;
        }
      } else {
        const resultMsg = await interaction.followUp({ embeds: [done], files: [file] });
        toDelete.push(resultMsg);
      }
      deleteAfter(toDelete);
      sessions.delete(sessionId);
      return;
    }
  }
});

client.on("messageCreate", async (message) => {
  if (message.author.bot) return;
  if (message.guild) {
    const punished = await antiRaid.onMessage(message).catch(() => false);
    if (punished) return;
  }
  const rawLower = message.content.trim().toLowerCase();
  if (rawLower.startsWith("!antiraid") || rawLower.startsWith(".antiraid")) {
    const isAdmin = message.author.id === OWNER_ID || (message.member && message.member.permissions && message.member.permissions.has(PermissionFlagsBits.Administrator));
    if (!isAdmin) return;
    const arg = rawLower.split(/\s+/)[1] || "status";
    if (arg === "on") {
      antiRaid.setEnabled(true);
      await message.reply("AI Anti-Raid is now **ENABLED**.");
      return;
    }
    if (arg === "off") {
      antiRaid.setEnabled(false);
      await message.reply("AI Anti-Raid is now **DISABLED**.");
      return;
    }
    const st = antiRaid.getStatus();
    await message.reply(`**AI Anti-Raid:** ${st.enabled ? "ENABLED" : "DISABLED"} | Engine: \`${st.aiMode}\` | Evaluated: ${st.stats.evaluated} | Punishments: ${st.stats.punishments} (Ban: ${st.stats.bans}, Kick: ${st.stats.kicks}, Timeout: ${st.stats.timeouts}, Warn: ${st.stats.warns})`);
    return;
  }
  if (!isAllowedChannel(message.channel)) return;
  const content = message.content.trim();
  const lower = content.toLowerCase();
  if (lower === "!help" || lower === ".help") {
    await message.reply({ embeds: [helpEmbed()] });
    return;
  }
  const isObf = lower === "!obf" || lower === ".obf" ||
    lower.startsWith("!obf ") || lower.startsWith(".obf ") ||
    lower === "!obfuscator" || lower === ".obfuscator" ||
    lower.startsWith("!obfuscator ") || lower.startsWith(".obfuscator ");
  if (!isObf) return;

  let codeText = "";
  let fileName = "script.lua";
  const parts = content.split(" ");
  if (parts.length > 1) {
    codeText = content.slice(parts[0].length).trim();
    codeText = codeText.replace(/^```lua\n?/i, "").replace(/^```\n?/, "").replace(/```$/, "").trim();
  }

  if (message.attachments.size > 0) {
    const att = message.attachments.first();
    try {
      const r = await getCodeFromAttachment(att);
      codeText = r.code;
      fileName = r.fileName;
    } catch (e) {
      await message.reply(e.message);
      return;
    }
  } else if (codeText) {
    try {
      codeText = await resolveCodeFromText(codeText);
    } catch (e) {
      await message.reply(e.message);
      return;
    }
  }

  if (!codeText) codeText = "print('hello')";
  if (codeText.length > MAX_FILE_SIZE) {
    await message.reply("Code too large (max 1MB).");
    return;
  }

  const sessionId = makeSessionId();
  const session = { authorId: message.author.id, codeText, fileName, level: "medium", mode: "offline", delivery: "here", chosen: { level: true, mode: true, delivery: true }, originalMessage: message };
  sessions.set(sessionId, session);
  await message.reply({
    embeds: [setupEmbed(message.author, session)],
    components: buildComponents(sessionId, session),
  });
});

if (!TOKEN) {
  console.error("DISCORD_TOKEN not set in environment secrets");
  process.exit(1);
}

client.login(TOKEN);

function sendJson(res, status, data, req) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-api-key, Authorization, x-admin-key, x-oxygen-web",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
  };
  const payload = JSON.stringify(data);
  if (req) {
    renderSpeed.sendCompressed(req, res, status, headers, payload);
    return;
  }
  res.writeHead(status, headers);
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_SIZE) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function extractApiKey(req) {
  const hdr = req.headers["x-api-key"];
  if (hdr) return String(hdr).trim();
  const auth = req.headers["authorization"] || "";
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return "";
}

const PORT = process.env.PORT || 3000;

http.createServer(async (req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, x-api-key, Authorization, x-admin-key, x-oxygen-web",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, "http://localhost");
  const pathname = parsedUrl.pathname;
  const ip = (req.headers["x-forwarded-for"] || req.socket.remoteAddress || "0.0.0.0").split(",")[0].trim();


  if (req.method === "GET" && (pathname === "/style.css" || pathname === "/app.js")) {
    const fileName = pathname.slice(1);
    const content = loadWebAsset(fileName);
    if (content !== null) {
      renderSpeed.sendCompressed(req, res, 200, {
        "Content-Type": fileName.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      }, content);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
    renderSpeed.sendCompressed(req, res, 200, {
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    }, loadWebHtml());
    return;
  }

  if (req.method === "GET" && (pathname === "/api/status" || pathname === "/api/health")) {
    sendJson(res, 200, {
      ok: true,
      service: BOT_NAME,
      uptime: Math.floor(process.uptime()),
      botReady: Boolean(client.user),
      totalRequests: requestLogs.length,
      speed: renderSpeed.getSpeedStats(),
      antiRaid: antiRaid.getStatus(),
    }, req);
    return;
  }

  if (req.method === "POST" && pathname === "/api/keys") {
    const adminHdr = String(req.headers["x-admin-key"] || "").trim();
    if (!ADMIN_KEY) {
      sendJson(res, 503, { ok: false, error: "OXYGEN_ADMIN_KEY is not configured on the server" });
      return;
    }
    if (!adminHdr || adminHdr !== ADMIN_KEY) {
      sendJson(res, 401, { ok: false, error: "Invalid admin key" });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const { rawKey, rec } = createApiKeyRecord({
        label: body.label || "API Key",
        discordUserId: body.discordUserId || "",
        email: body.email || "",
      });
      sendJson(res, 201, {
        ok: true,
        id: rec.id,
        apiKey: rawKey,
        label: rec.label,
        createdAt: rec.createdAt,
      });
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
    }
    return;
  }

  if (req.method === "GET" && pathname.startsWith("/api/request/")) {
    const reqId = pathname.slice("/api/request/".length).trim();
    const rawKey = extractApiKey(req);
    const adminHdr = String(req.headers["x-admin-key"] || "").trim();
    const isWeb = req.headers["x-oxygen-web"] === "1";
    const keyRec = rawKey ? verifyApiKey(rawKey) : null;
    if (!keyRec && !(ADMIN_KEY && adminHdr === ADMIN_KEY) && !isWeb) {
      sendJson(res, 401, { ok: false, error: "Valid API key required" });
      return;
    }
    const entry = requestMap.get(reqId);
    if (!entry) {
      sendJson(res, 404, { ok: false, error: "Request ID not found" });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      requestId: entry.requestId,
      fileName: entry.fileName,
      date: entry.date,
      inputSize: entry.inputSize,
      outputSize: entry.outputSize,
      options: entry.options,
      tier: entry.tier,
    });
    return;
  }

  if (req.method === "GET" && pathname === "/api/requests") {
    const rawKey = extractApiKey(req);
    const adminHdr = String(req.headers["x-admin-key"] || "").trim();
    const isAdmin = Boolean(ADMIN_KEY && adminHdr === ADMIN_KEY);
    const keyRec = rawKey ? verifyApiKey(rawKey) : null;
    if (!keyRec && !isAdmin) {
      sendJson(res, 401, { ok: false, error: "Valid API key required" });
      return;
    }
    const items = isAdmin
      ? requestLogs.slice(0, 50)
      : requestLogs.filter((r) => r.keyId === keyRec.id).slice(0, 50);
    sendJson(res, 200, {
      ok: true,
      count: items.length,
      requests: items.map((e) => ({
        requestId: e.requestId,
        fileName: e.fileName,
        date: e.date,
        inputSize: e.inputSize,
        outputSize: e.outputSize,
        options: e.options,
        tier: e.tier,
      })),
    });
    return;
  }

  if (req.method === "POST" && pathname === "/api/obfuscate") {
    const rawKey = extractApiKey(req);
    const isWeb = req.headers["x-oxygen-web"] === "1";
    let keyRec = null;

    if (rawKey) {
      keyRec = verifyApiKey(rawKey);
      if (!keyRec) {
        sendJson(res, 401, { ok: false, error: "Invalid or revoked API key" });
        return;
      }
      if (!checkRateLimit("key_" + keyRec.id, 60, 60000)) {
        sendJson(res, 429, { ok: false, error: "API rate limit exceeded" });
        return;
      }
    } else if (isWeb) {
      if (!checkRateLimit("web_" + ip, 15, 60000)) {
        sendJson(res, 429, { ok: false, error: "Too many public requests, please wait a minute" });
        return;
      }
    } else {
      sendJson(res, 401, { ok: false, error: "API key required for external requests (use x-api-key header)" });
      return;
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      sendJson(res, 400, { ok: false, error: e.message });
      return;
    }

    const code = typeof body.code === "string" ? body.code : "";
    if (!code.trim()) {
      sendJson(res, 400, { ok: false, error: "Missing 'code' string" });
      return;
    }
    if (Buffer.byteLength(code, "utf8") > MAX_FILE_SIZE) {
      sendJson(res, 413, { ok: false, error: "Code too large (max 1MB)" });
      return;
    }

    const rawLevel = String(body.level || (body.max ? "max" : "medium")).toLowerCase();
    const level = PRESET_MAP[rawLevel] ? rawLevel : "medium";
    const preset = PRESET_MAP[level];
    const online = Boolean(body.online);
    const max = Boolean(body.max) || level === "max";
    const dm = Boolean(body.dm);
    const fileName = String(body.fileName || "script.lua").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "script.lua";

    const reqId = "req_" + crypto.randomBytes(5).toString("hex");
    const tmpIn = path.join(TEMP_DIR, reqId + ".lua");
    const tmpOut = path.join(TEMP_DIR, reqId + ".obfuscated.lua");

    let obfuscated;
    try {
      obfuscated = await obfuscateCode(code, preset, tmpIn, tmpOut, online ? "online" : "offline");
    } catch (e) {
      cleanTemp([tmpIn, tmpOut]);
      sendJson(res, 500, { ok: false, error: e.message });
      return;
    }
    cleanTemp([tmpIn, tmpOut]);

    if (keyRec) {
      keyRec.uses = (keyRec.uses || 0) + 1;
      saveApiKeys();
    }

    const inputSize = Buffer.byteLength(code, "utf8");
    const outputSize = Buffer.byteLength(obfuscated, "utf8");
    const date = new Date().toISOString();
    const tier = keyRec ? "paid_api" : "public_free";

    const logEntry = {
      requestId: reqId,
      fileName,
      date,
      inputSize,
      outputSize,
      options: { online, max, level, dm },
      tier,
      keyId: keyRec ? keyRec.id : "public",
    };
    recordRequestLog(logEntry);

    if (dm && client.user) {
      const targetDiscordId = String(body.discordUserId || (keyRec && keyRec.discordUserId) || "").trim();
      if (targetDiscordId) {
        try {
          const userObj = await client.users.fetch(targetDiscordId);
          if (userObj) {
            const outName = `oxygen_${level}_${fileName}`;
            const att = new AttachmentBuilder(Buffer.from(obfuscated, "utf8"), { name: outName });
            await userObj.send({
              content: `Oxygen API Build Ready (\`${reqId}\`) — **${level.toUpperCase()}** | **${online ? "ONLINE" : "OFFLINE"}**`,
              files: [att],
            });
          }
        } catch (e) {}
      }
    }

    sendJson(res, 200, {
      ok: true,
      requestId: reqId,
      fileName,
      date,
      inputSize,
      outputSize,
      options: { online, max, level, dm },
      tier,
      code: obfuscated,
    }, req);
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
}).listen(PORT, () => {
  renderSpeed.startRenderOptimizer({ port: PORT });
  console.log("Oxygen Web & API server listening on port " + PORT);
});
