const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  SlashCommandBuilder,
  PermissionFlagsBits,
  AuditLogEvent,
  ChannelType,
  REST,
  Routes,
} = require("discord.js");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const renderSpeed = require("./render_speed");
const { createAntiRaidEngine } = require("./ai_antiraid");

const TOKEN = String(process.env.ANTIRAID_TOKEN || process.env.DISCORD_TOKEN || "").trim();
const BOT_OWNER_ID = String(process.env.OWNER_ID || process.env.OXYGEN_OWNER_ID || "").trim();
const DATA_DIR = path.join(process.cwd(), "data");
const CONFIG_FILE = path.join(DATA_DIR, "antiraid_config.json");

const COLOR_PRIMARY = 0x1e1f22;
const COLOR_ACCENT = 0xef4444;
const COLOR_OK = 0x22c55e;
const COLOR_WARN = 0xf59e0b;

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function defaultGuildConfig() {
  return {
    enabled: true,
    logChannelId: null,
    quarantineRoleId: null,
    whitelistUsers: [],
    whitelistRoles: [],
    joinThreshold: 6,
    joinWindowSec: 10,
    minAccountAgeHours: 24,
    spamThreshold: 5,
    spamWindowSec: 5,
    mentionLimit: 5,
    antiNukeEnabled: true,
    nukeThreshold: 3,
    nukeWindowSec: 15,
    raidAction: "kick",
    autoLockdown: true,
    lockdownActive: false,
    savedOverwrites: {},
  };
}

let allConfigs = {};
try {
  if (fs.existsSync(CONFIG_FILE)) {
    allConfigs = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) || {};
  }
} catch (_) {
  allConfigs = {};
}

function saveConfigs() {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(allConfigs, null, 2), "utf8");
  } catch (_) {}
}

function getGuildConfig(guildId) {
  if (!allConfigs[guildId]) {
    allConfigs[guildId] = defaultGuildConfig();
    saveConfigs();
  }
  allConfigs[guildId] = Object.assign(defaultGuildConfig(), allConfigs[guildId]);
  return allConfigs[guildId];
}

const joinTracker = new Map();
const recentRaiders = new Map();
const msgTracker = new Map();
const strikeTracker = new Map();
const nukeTracker = new Map();
const raidAlertCooldown = new Map();

renderSpeed.registerTracker(joinTracker, 120000);
renderSpeed.registerTracker(msgTracker, 30000);
renderSpeed.registerTracker(nukeTracker, 60000);

const stats = {
  joinsChecked: 0,
  raidsBlocked: 0,
  punishments: 0,
  spamDeleted: 0,
  nukesStopped: 0,
  lockdowns: 0,
};

const SUSPICIOUS_PATTERNS = [
  /discord\.gg\/[a-z0-9-]+/i,
  /discordapp\.com\/invite\/[a-z0-9-]+/i,
  /discord\.com\/invite\/[a-z0-9-]+/i,
  /free\s*nitro/i,
  /steamcommun[il]ty/i,
  /discorcl/i,
  /dlscord/i,
  /airdrop.*nitro/i,
  /claim.*nitro/i,
  /gift.*nitro/i,
];

const SUSPICIOUS_NAME_PATTERNS = [
  /discord\.gg/i,
  /free\s*nitro/i,
  /hype\s*squad/i,
  /system\s*admin/i,
  /discord\s*staff/i,
  /modmail\s*support/i,
];

function sha1Short(text) {
  return crypto.createHash("sha1").update(String(text || "").toLowerCase().trim()).digest("hex").slice(0, 12);
}

function isWhitelisted(member, cfg) {
  if (!member) return true;
  if (member.id === member.client.user.id) return true;
  if (BOT_OWNER_ID && member.id === BOT_OWNER_ID) return true;
  if (member.guild && member.id === member.guild.ownerId) return true;
  if (cfg.whitelistUsers.includes(member.id)) return true;
  if (member.roles && member.roles.cache) {
    for (const rId of cfg.whitelistRoles) {
      if (member.roles.cache.has(rId)) return true;
    }
  }
  return false;
}

function isStaffMember(member, cfg) {
  if (isWhitelisted(member, cfg)) return true;
  if (!member.permissions) return false;
  return (
    member.permissions.has(PermissionFlagsBits.Administrator) ||
    member.permissions.has(PermissionFlagsBits.ManageGuild)
  );
}

async function sendLog(guild, cfg, embed, components = []) {
  if (!cfg.logChannelId) return null;
  const ch = guild.channels.cache.get(cfg.logChannelId) || await guild.channels.fetch(cfg.logChannelId).catch(() => null);
  if (!ch || !ch.isTextBased()) return null;
  return ch.send({ embeds: [embed], components }).catch(() => null);
}

function buildRaidControls(guildId) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("ar_unlock:" + guildId)
      .setLabel("Unlock Server")
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId("ar_lock:" + guildId)
      .setLabel("Lockdown")
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId("ar_ban_recent:" + guildId)
      .setLabel("Ban Flagged Raiders")
      .setStyle(ButtonStyle.Secondary)
  );
}

async function setServerLockdown(guild, cfg, enable, reason) {
  const everyone = guild.roles.everyone;
  if (!everyone) return { changed: 0 };
  let changed = 0;

  if (enable) {
    if (!cfg.savedOverwrites) cfg.savedOverwrites = {};
    for (const [, ch] of guild.channels.cache) {
      if (
        ch.type === ChannelType.GuildText ||
        ch.type === ChannelType.GuildAnnouncement ||
        ch.type === ChannelType.GuildForum
      ) {
        const existing = ch.permissionOverwrites.cache.get(everyone.id);
        if (cfg.savedOverwrites[ch.id] === undefined) {
          if (existing) {
            cfg.savedOverwrites[ch.id] = {
              send: existing.allow.has(PermissionFlagsBits.SendMessages) ? true : existing.deny.has(PermissionFlagsBits.SendMessages) ? false : null,
              react: existing.allow.has(PermissionFlagsBits.AddReactions) ? true : existing.deny.has(PermissionFlagsBits.AddReactions) ? false : null,
            };
          } else {
            cfg.savedOverwrites[ch.id] = null;
          }
        }
        const ok = await ch.permissionOverwrites
          .edit(everyone, { SendMessages: false, AddReactions: false }, { reason: reason || "Anti-Raid Lockdown" })
          .then(() => true)
          .catch(() => false);
        if (ok) changed++;
      }
    }
    cfg.lockdownActive = true;
    stats.lockdowns++;
    saveConfigs();
  } else {
    const saved = cfg.savedOverwrites || {};
    for (const [, ch] of guild.channels.cache) {
      if (
        ch.type === ChannelType.GuildText ||
        ch.type === ChannelType.GuildAnnouncement ||
        ch.type === ChannelType.GuildForum
      ) {
        const prev = saved[ch.id];
        const targetPerms = prev && typeof prev === "object"
          ? { SendMessages: prev.send ?? null, AddReactions: prev.react ?? null }
          : { SendMessages: null, AddReactions: null };
        const ok = await ch.permissionOverwrites
          .edit(everyone, targetPerms, { reason: reason || "Anti-Raid Unlock" })
          .then(() => true)
          .catch(() => false);
        if (ok) changed++;
      }
    }
    cfg.savedOverwrites = {};
    cfg.lockdownActive = false;
    saveConfigs();
  }
  return { changed };
}

async function punishMember(member, action, cfg, reason) {
  if (!member || !member.guild) return "skipped";
  const me = member.guild.members.me;
  if (me && member.roles && member.roles.highest && me.roles.highest.position <= member.roles.highest.position) {
    return "hierarchy_blocked";
  }
  try {
    if (action === "ban" && member.bannable) {
      await member.ban({ deleteMessageSeconds: 3600, reason });
      stats.punishments++;
      return "banned";
    }
    if (action === "kick" && member.kickable) {
      await member.kick(reason);
      stats.punishments++;
      return "kicked";
    }
    if (action === "quarantine" && cfg.quarantineRoleId) {
      const role = member.guild.roles.cache.get(cfg.quarantineRoleId);
      if (role && member.manageable) {
        await member.roles.add(role, reason);
        stats.punishments++;
        return "quarantined";
      }
    }
    if (member.moderatable) {
      await member.timeout(15 * 60 * 1000, reason);
      stats.punishments++;
      return "timed_out";
    }
    if (member.kickable) {
      await member.kick(reason);
      stats.punishments++;
      return "kicked";
    }
  } catch (_) {
    return "failed";
  }
  return "failed";
}

function recordRaider(guildId, userId) {
  let list = recentRaiders.get(guildId);
  if (!list) {
    list = [];
    recentRaiders.set(guildId, list);
  }
  list.push({ id: userId, ts: Date.now() });
  if (list.length > 100) list.shift();
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.GuildMember, Partials.Message, Partials.Channel],
});

const aiAntiRaid = createAntiRaidEngine({
  ownerId: BOT_OWNER_ID,
});

const commands = [
  new SlashCommandBuilder()
    .setName("antiraid")
    .setDescription("Manage Anti-Raid & Anti-Nuke protection")
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addSubcommand((sub) =>
      sub.setName("status").setDescription("Show Anti-Raid status, thresholds, and live statistics")
    )
    .addSubcommand((sub) =>
      sub
        .setName("toggle")
        .setDescription("Enable or disable Anti-Raid protection")
        .addBooleanOption((o) => o.setName("enabled").setDescription("Turn protection on or off").setRequired(true))
    )
    .addSubcommand((sub) =>
      sub
        .setName("setup")
        .setDescription("Configure log channel, quarantine role, punishment, and auto-lockdown")
        .addChannelOption((o) =>
          o
            .setName("log_channel")
            .setDescription("Channel for raid & nuke alerts")
            .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
            .setRequired(false)
        )
        .addRoleOption((o) => o.setName("quarantine_role").setDescription("Role assigned when action is quarantine").setRequired(false))
        .addStringOption((o) =>
          o
            .setName("raid_action")
            .setDescription("Action to take against detected raiders")
            .addChoices(
              { name: "Kick", value: "kick" },
              { name: "Ban", value: "ban" },
              { name: "Quarantine Role", value: "quarantine" },
              { name: "Timeout (15m)", value: "timeout" }
            )
            .setRequired(false)
        )
        .addBooleanOption((o) => o.setName("auto_lockdown").setDescription("Lock channels automatically during a raid").setRequired(false))
    )
    .addSubcommand((sub) =>
      sub
        .setName("thresholds")
        .setDescription("Customize raid, spam, and anti-nuke thresholds")
        .addIntegerOption((o) => o.setName("join_count").setDescription("Max joins in window (2-50)").setMinValue(2).setMaxValue(50))
        .addIntegerOption((o) => o.setName("join_seconds").setDescription("Join window in seconds (3-60)").setMinValue(3).setMaxValue(60))
        .addIntegerOption((o) => o.setName("min_age_hours").setDescription("Minimum account age in hours (0-720)").setMinValue(0).setMaxValue(720))
        .addIntegerOption((o) => o.setName("spam_count").setDescription("Max messages per 5s (3-20)").setMinValue(3).setMaxValue(20))
        .addIntegerOption((o) => o.setName("mention_limit").setDescription("Max mentions per message (2-25)").setMinValue(2).setMaxValue(25))
        .addIntegerOption((o) => o.setName("nuke_limit").setDescription("Max destructive actions per 15s (2-15)").setMinValue(2).setMaxValue(15))
    )
    .addSubcommand((sub) =>
      sub
        .setName("lockdown")
        .setDescription("Manually lock or unlock all text channels")
        .addBooleanOption((o) => o.setName("active").setDescription("true = lock, false = unlock").setRequired(true))
        .addStringOption((o) => o.setName("reason").setDescription("Reason for lockdown/unlock").setRequired(false))
    )
    .addSubcommand((sub) =>
      sub
        .setName("whitelist")
        .setDescription("Add, remove, or list whitelisted users and roles")
        .addStringOption((o) =>
          o
            .setName("mode")
            .setDescription("Operation")
            .addChoices({ name: "Add", value: "add" }, { name: "Remove", value: "remove" }, { name: "List", value: "list" })
            .setRequired(true)
        )
        .addUserOption((o) => o.setName("user").setDescription("Target user").setRequired(false))
        .addRoleOption((o) => o.setName("role").setDescription("Target role").setRequired(false))
    )
    .addSubcommand((sub) =>
      sub
        .setName("purge-raiders")
        .setDescription("Ban flagged raiders from the current session")
        .addIntegerOption((o) => o.setName("minutes").setDescription("Lookback window in minutes (1-60)").setMinValue(1).setMaxValue(60))
    )
    .addSubcommand((sub) =>
      sub.setName("speed").setDescription("Show Anti-Raid Render Speed cache and latency metrics")
    ),
];

async function registerSlashCommands() {
  if (!client.user) return;
  const rest = new REST({ version: "10" }).setToken(TOKEN);
  const body = commands.map((c) => c.toJSON());
  await rest.put(Routes.applicationCommands(client.user.id), { body });
}

client.once("ready", async () => {
  try {
    await registerSlashCommands();
  } catch (_) {}
  console.log("[Anti-Raid] Online as " + client.user.tag + " | Guilds: " + client.guilds.cache.size);
});

client.on("guildMemberAdd", async (member) => {
  const guild = member.guild;
  const cfg = getGuildConfig(guild.id);
  if (!cfg.enabled) return;

  stats.joinsChecked++;
  const now = Date.now();
  const windowMs = cfg.joinWindowSec * 1000;

  let joins = joinTracker.get(guild.id);
  if (!joins) {
    joins = [];
    joinTracker.set(guild.id, joins);
  }
  const prefix = (member.user.username || "").slice(0, 4).toLowerCase();
  joins.push({ ts: now, id: member.id, prefix, tag: member.user.tag });
  renderSpeed.pruneWindow(joins, now - windowMs);

  const accountAgeHours = (now - member.user.createdTimestamp) / 3600000;
  const isSuspiciousName = SUSPICIOUS_NAME_PATTERNS.some((rx) => rx.test(member.user.username || ""));
  const samePrefixCount = joins.filter((x) => x.prefix === prefix).length;
  const isRaidBurst = joins.length >= cfg.joinThreshold;

  if (!isWhitelisted(member, cfg) && (isRaidBurst || (cfg.minAccountAgeHours > 0 && accountAgeHours < cfg.minAccountAgeHours && joins.length >= 3) || samePrefixCount >= 4 || isSuspiciousName)) {
    const reasons = [];
    if (isRaidBurst) reasons.push("Join burst (" + joins.length + "/" + cfg.joinWindowSec + "s)");
    if (accountAgeHours < cfg.minAccountAgeHours) reasons.push("Fresh account (" + Math.max(0, accountAgeHours).toFixed(1) + "h)");
    if (samePrefixCount >= 4) reasons.push("Patterned raid names (" + samePrefixCount + "x)");
    if (isSuspiciousName) reasons.push("Suspicious username");

    const reasonText = "[Anti-Raid] " + reasons.join(" | ");
    stats.raidsBlocked++;
    recordRaider(guild.id, member.id);

    const outcome = await renderSpeed.runAction(() => punishMember(member, cfg.raidAction, cfg, reasonText), 1);

    if (isRaidBurst && cfg.autoLockdown && !cfg.lockdownActive) {
      await renderSpeed.runAction(() => setServerLockdown(guild, cfg, true, "Auto-Lockdown: Join raid detected"), 0);
    }

    const lastAlert = raidAlertCooldown.get(guild.id) || 0;
    if (now - lastAlert > 15000 || !isRaidBurst) {
      raidAlertCooldown.set(guild.id, now);
      const embed = new EmbedBuilder()
        .setTitle("Anti-Raid Triggered")
        .setColor(COLOR_ACCENT)
        .addFields(
          { name: "Member", value: member.user.tag + " (`" + member.id + "`)", inline: true },
          { name: "Action", value: outcome.toUpperCase(), inline: true },
          { name: "Lockdown", value: cfg.lockdownActive ? "ACTIVE" : "OFF", inline: true },
          { name: "Triggers", value: reasons.join(", "), inline: false }
        )
        .setTimestamp();
      await sendLog(guild, cfg, embed, [buildRaidControls(guild.id)]);
    }

    if (isRaidBurst && joins.length === cfg.joinThreshold) {
      for (const recent of joins) {
        if (recent.id === member.id) continue;
        const m = guild.members.cache.get(recent.id);
        if (m && !isWhitelisted(m, cfg)) {
          recordRaider(guild.id, m.id);
          await renderSpeed.runAction(() => punishMember(m, cfg.raidAction, cfg, "[Anti-Raid] Part of join burst"), 1);
        }
      }
    }
    return;
  }

  await aiAntiRaid.onMemberJoin(member, cfg.logChannelId).catch(() => {});
});

client.on("messageCreate", async (message) => {
  if (!message || !message.guild || !message.author || message.author.bot) return;

  const contentRaw = String(message.content || "").trim();
  const contentLower = contentRaw.toLowerCase();
  if (contentLower.startsWith("!antiraid") || contentLower.startsWith(".antiraid")) {
    const cfg = getGuildConfig(message.guild.id);
    if (!isStaffMember(message.member, cfg)) return;
    const args = contentRaw.split(/\s+/).slice(1);
    const sub = (args[0] || "status").toLowerCase();

    if (sub === "on" || sub === "enable") {
      cfg.enabled = true;
      aiAntiRaid.setEnabled(true);
      saveConfigs();
      return void message.reply("Anti-Raid protection is now **ENABLED**.");
    }
    if (sub === "off" || sub === "disable") {
      cfg.enabled = false;
      aiAntiRaid.setEnabled(false);
      saveConfigs();
      return void message.reply("Anti-Raid protection is now **DISABLED**.");
    }
    if (sub === "lock" || sub === "lockdown") {
      const res = await setServerLockdown(message.guild, cfg, true, "Manual lockdown by " + message.author.tag);
      return void message.reply("Server locked down (`" + res.changed + "` channels updated).");
    }
    if (sub === "unlock") {
      const res = await setServerLockdown(message.guild, cfg, false, "Manual unlock by " + message.author.tag);
      return void message.reply("Server unlocked (`" + res.changed + "` channels restored).");
    }
    if (sub === "speed") {
      const sp = renderSpeed.getAntiRaidSpeedStats();
      const embed = new EmbedBuilder()
        .setTitle("Anti-Raid Render Speed")
        .setColor(COLOR_PRIMARY)
        .addFields(
          { name: "Environment", value: sp.isRender ? "Render" : "Standard", inline: true },
          { name: "Event Loop Lag", value: sp.eventLoopLagMs + " ms", inline: true },
          { name: "Memory RSS", value: sp.rssMB + " MB", inline: true },
          { name: "Verdict Cache", value: sp.verdictCacheSize + " entries (" + sp.metrics.verdictHits + " hits)", inline: true },
          { name: "Queue", value: sp.activeActions + "/" + sp.maxConcurrent + " active (" + sp.queueDepth + " waiting)", inline: true }
        )
        .setTimestamp();
      return void message.reply({ embeds: [embed] });
    }
    if (sub === "purge") {
      const mins = Math.max(1, Math.min(60, Number(args[1]) || 15));
      const cutoff = Date.now() - mins * 60 * 1000;
      const list = (recentRaiders.get(message.guild.id) || []).filter((x) => x.ts >= cutoff);
      if (list.length === 0) {
        return void message.reply("No flagged raiders recorded in the last " + mins + " minutes.");
      }
      let count = 0;
      for (const item of list) {
        const ok = await message.guild.members
          .ban(item.id, { deleteMessageSeconds: 3600, reason: "Purged raider by " + message.author.tag })
          .then(() => true)
          .catch(() => false);
        if (ok) count++;
      }
      recentRaiders.set(message.guild.id, []);
      return void message.reply("Purged (banned) `" + count + "` flagged raiders from the last " + mins + " minutes.");
    }
    if (sub === "help") {
      return void message.reply(
        "**Anti-Raid Commands**\n" +
        "`!antiraid status` | `!antiraid on` | `!antiraid off`\n" +
        "`!antiraid lock` | `!antiraid unlock` | `!antiraid purge [mins]` | `!antiraid speed`\n" +
        "Slash commands: `/antiraid ...`"
      );
    }

    const aiSt = aiAntiRaid.getStatus();
    const embed = new EmbedBuilder()
      .setTitle("Anti-Raid Status")
      .setColor(cfg.enabled ? COLOR_OK : COLOR_WARN)
      .addFields(
        { name: "Protection", value: cfg.enabled ? "ENABLED" : "DISABLED", inline: true },
        { name: "Lockdown", value: cfg.lockdownActive ? "ACTIVE" : "OFF", inline: true },
        { name: "AI Engine", value: aiSt.aiMode, inline: true },
        { name: "Blocked Raids", value: String(stats.raidsBlocked), inline: true },
        { name: "Spam Deleted", value: String(stats.spamDeleted), inline: true },
        { name: "Nukes Stopped", value: String(stats.nukesStopped), inline: true }
      )
      .setTimestamp();
    return void message.reply({ embeds: [embed] });
  }

  if (!message.member) return;
  const cfg = getGuildConfig(message.guild.id);
  if (!cfg.enabled) return;
  if (isStaffMember(message.member, cfg)) return;

  const now = Date.now();
  const key = message.guild.id + ":" + message.author.id;
  let list = msgTracker.get(key);
  if (!list) {
    list = [];
    msgTracker.set(key, list);
  }
  const hash = sha1Short(message.content || "");
  list.push({ ts: now, hash });
  renderSpeed.pruneWindow(list, now - cfg.spamWindowSec * 1000);

  const dupCount = hash ? list.filter((x) => x.hash === hash).length : 0;
  const mentionCount =
    (message.mentions.users ? message.mentions.users.size : 0) +
    (message.mentions.roles ? message.mentions.roles.size : 0);
  const everyonePing = Boolean(message.mentions.everyone);
  const content = String(message.content || "");
  const hasSuspiciousLink = SUSPICIOUS_PATTERNS.some((rx) => rx.test(content));

  const triggers = [];
  if (list.length >= cfg.spamThreshold) triggers.push("Flood (" + list.length + "/" + cfg.spamWindowSec + "s)");
  if (dupCount >= 3) triggers.push("Duplicate spam (" + dupCount + "x)");
  if (mentionCount >= cfg.mentionLimit) triggers.push("Mass mentions (" + mentionCount + ")");
  if (everyonePing) triggers.push("Unauthorized @everyone/@here");
  if (hasSuspiciousLink) triggers.push("Suspicious invite or phishing link");

  if (triggers.length === 0) {
    await aiAntiRaid.onMessage(message, cfg.logChannelId).catch(() => {});
    return;
  }

  if (message.deletable) {
    await message.delete().catch(() => {});
    stats.spamDeleted++;
  }

  const strikes = (strikeTracker.get(key) || 0) + 1;
  strikeTracker.set(key, strikes);

  let actionTaken = "warned";
  if (strikes >= 3 || everyonePing || hasSuspiciousLink || mentionCount >= cfg.mentionLimit + 3) {
    recordRaider(message.guild.id, message.author.id);
    const punish = strikes >= 4 ? "ban" : strikes >= 3 ? cfg.raidAction : "timeout";
    actionTaken = await renderSpeed.runAction(() => punishMember(message.member, punish, cfg, "[Anti-Spam] " + triggers.join(" | ")), 1);
  } else if (message.member.moderatable) {
    await message.member.timeout(5 * 60 * 1000, "[Anti-Spam] " + triggers.join(" | ")).catch(() => {});
    actionTaken = "timed_out (5m)";
    stats.punishments++;
  }

  const embed = new EmbedBuilder()
    .setTitle("Anti-Spam / Raid Message Blocked")
    .setColor(COLOR_WARN)
    .addFields(
      { name: "User", value: message.author.tag + " (`" + message.author.id + "`)", inline: true },
      { name: "Channel", value: "<#" + message.channel.id + ">", inline: true },
      { name: "Action", value: actionTaken.toUpperCase() + " (Strike " + strikes + ")", inline: true },
      { name: "Triggers", value: triggers.join(", "), inline: false }
    )
    .setTimestamp();
  await sendLog(message.guild, cfg, embed);
});

async function handleNukeEvent(guild, auditType, actionLabel) {
  if (!guild) return;
  const cfg = getGuildConfig(guild.id);
  if (!cfg.enabled || !cfg.antiNukeEnabled) return;

  const logs = await guild.fetchAuditLogs({ type: auditType, limit: 1 }).catch(() => null);
  const entry = logs && logs.entries ? logs.entries.first() : null;
  if (!entry || !entry.executor) return;
  if (Date.now() - entry.createdTimestamp > 10000) return;

  const executorId = entry.executor.id;
  if (executorId === client.user.id || executorId === guild.ownerId || executorId === BOT_OWNER_ID) return;
  if (cfg.whitelistUsers.includes(executorId)) return;

  const member = guild.members.cache.get(executorId) || await guild.members.fetch(executorId).catch(() => null);
  if (member && isWhitelisted(member, cfg)) return;

  const now = Date.now();
  const key = guild.id + ":" + executorId;
  let arr = nukeTracker.get(key);
  if (!arr) {
    arr = [];
    nukeTracker.set(key, arr);
  }
  arr.push({ ts: now, action: actionLabel });
  renderSpeed.pruneWindow(arr, now - cfg.nukeWindowSec * 1000);

  if (arr.length >= cfg.nukeThreshold) {
    stats.nukesStopped++;
    let stripped = false;
    if (member && member.manageable) {
      const dangerous = member.roles.cache.filter(
        (r) =>
          r.id !== guild.id &&
          !r.managed &&
          (r.permissions.has(PermissionFlagsBits.Administrator) ||
            r.permissions.has(PermissionFlagsBits.ManageGuild) ||
            r.permissions.has(PermissionFlagsBits.ManageChannels) ||
            r.permissions.has(PermissionFlagsBits.ManageRoles) ||
            r.permissions.has(PermissionFlagsBits.BanMembers) ||
            r.permissions.has(PermissionFlagsBits.KickMembers))
      );
      if (dangerous.size > 0) {
        await member.roles.remove(dangerous, "[Anti-Nuke] Rapid destructive actions").catch(() => {});
        stripped = true;
      }
    }
    const banned = await guild.members
      .ban(executorId, { reason: "[Anti-Nuke] Exceeded " + cfg.nukeThreshold + " destructive actions (" + actionLabel + ")" })
      .then(() => true)
      .catch(() => false);

    const embed = new EmbedBuilder()
      .setTitle("Anti-Nuke Triggered")
      .setColor(COLOR_ACCENT)
      .addFields(
        { name: "Executor", value: entry.executor.tag + " (`" + executorId + "`)", inline: true },
        { name: "Action", value: actionLabel + " (" + arr.length + "/" + cfg.nukeWindowSec + "s)", inline: true },
        { name: "Mitigation", value: banned ? "BANNED" : stripped ? "ROLES STRIPPED" : "ALERT ONLY", inline: true }
      )
      .setTimestamp();
    await sendLog(guild, cfg, embed, [buildRaidControls(guild.id)]);
  }
}

client.on("channelDelete", (ch) => renderSpeed.runAction(() => handleNukeEvent(ch.guild, AuditLogEvent.ChannelDelete, "Channel Delete"), 0));
client.on("channelCreate", (ch) => renderSpeed.runAction(() => handleNukeEvent(ch.guild, AuditLogEvent.ChannelCreate, "Channel Create"), 0));
client.on("roleDelete", (role) => renderSpeed.runAction(() => handleNukeEvent(role.guild, AuditLogEvent.RoleDelete, "Role Delete"), 0));
client.on("roleCreate", (role) => renderSpeed.runAction(() => handleNukeEvent(role.guild, AuditLogEvent.RoleCreate, "Role Create"), 0));
client.on("guildBanAdd", (ban) => renderSpeed.runAction(() => handleNukeEvent(ban.guild, AuditLogEvent.MemberBanAdd, "Mass Ban"), 0));
client.on("guildMemberRemove", (m) => renderSpeed.runAction(() => handleNukeEvent(m.guild, AuditLogEvent.MemberKick, "Mass Kick"), 0));
client.on("webhookUpdate", (ch) => renderSpeed.runAction(() => handleNukeEvent(ch.guild, AuditLogEvent.WebhookCreate, "Webhook Abuse"), 0));
client.on("guildUpdate", (oldG, newG) => renderSpeed.runAction(() => handleNukeEvent(newG, AuditLogEvent.GuildUpdate, "Server Update"), 0));

client.on("interactionCreate", async (interaction) => {
  if (interaction.isButton()) {
    const cid = String(interaction.customId || "");
    if (!cid.startsWith("ar_")) return;
    const [act, guildId] = cid.split(":");
    const guild = interaction.guild;
    if (!guild || guild.id !== guildId) return;
    const cfg = getGuildConfig(guild.id);
    if (!isStaffMember(interaction.member, cfg)) {
      return interaction.reply({ content: "Only server staff can use Anti-Raid controls.", ephemeral: true });
    }

    if (act === "ar_unlock") {
      await interaction.deferReply({ ephemeral: true });
      const res = await setServerLockdown(guild, cfg, false, "Unlocked by " + interaction.user.tag);
      return interaction.editReply("Server unlocked (`" + res.changed + "` channels restored).");
    }
    if (act === "ar_lock") {
      await interaction.deferReply({ ephemeral: true });
      const res = await setServerLockdown(guild, cfg, true, "Locked by " + interaction.user.tag);
      return interaction.editReply("Server locked down (`" + res.changed + "` channels locked).");
    }
    if (act === "ar_ban_recent") {
      await interaction.deferReply({ ephemeral: true });
      const list = recentRaiders.get(guild.id) || [];
      let banned = 0;
      for (const item of list) {
        if (Date.now() - item.ts <= 30 * 60 * 1000) {
          const ok = await guild.members
            .ban(item.id, { deleteMessageSeconds: 3600, reason: "Mass ban flagged raiders by " + interaction.user.tag })
            .then(() => true)
            .catch(() => false);
          if (ok) banned++;
        }
      }
      recentRaiders.set(guild.id, []);
      return interaction.editReply("Banned `" + banned + "` flagged raiders from the last 30 minutes.");
    }
    return;
  }

  if (!interaction.isChatInputCommand() || interaction.commandName !== "antiraid") return;
  const guild = interaction.guild;
  if (!guild) {
    return interaction.reply({ content: "This command can only be used inside a server.", ephemeral: true });
  }
  const cfg = getGuildConfig(guild.id);
  if (!isStaffMember(interaction.member, cfg)) {
    return interaction.reply({ content: "You need Manage Server permission to use Anti-Raid commands.", ephemeral: true });
  }

  const sub = interaction.options.getSubcommand();

  if (sub === "status") {
    const aiSt = aiAntiRaid.getStatus();
    const sp = renderSpeed.getAntiRaidSpeedStats();
    const embed = new EmbedBuilder()
      .setTitle("Anti-Raid & Anti-Nuke Status")
      .setColor(cfg.enabled ? COLOR_OK : COLOR_WARN)
      .addFields(
        { name: "Protection", value: cfg.enabled ? "ENABLED" : "DISABLED", inline: true },
        { name: "Lockdown", value: cfg.lockdownActive ? "ACTIVE" : "OFF", inline: true },
        { name: "Raid Action", value: cfg.raidAction.toUpperCase(), inline: true },
        { name: "Join Threshold", value: cfg.joinThreshold + " joins / " + cfg.joinWindowSec + "s", inline: true },
        { name: "Min Account Age", value: cfg.minAccountAgeHours + " hours", inline: true },
        { name: "Spam Threshold", value: cfg.spamThreshold + " msgs / " + cfg.spamWindowSec + "s", inline: true },
        { name: "Anti-Nuke", value: (cfg.antiNukeEnabled ? "ON" : "OFF") + " (" + cfg.nukeThreshold + "/" + cfg.nukeWindowSec + "s)", inline: true },
        { name: "AI Engine", value: aiSt.aiMode, inline: true },
        { name: "Render Speed", value: sp.eventLoopLagMs + "ms lag | " + sp.verdictCacheSize + " cached", inline: true },
        { name: "Session Stats", value: "Blocked: " + stats.raidsBlocked + " | Spam: " + stats.spamDeleted + " | Nukes: " + stats.nukesStopped, inline: false }
      )
      .setTimestamp();
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (sub === "speed") {
    const sp = renderSpeed.getAntiRaidSpeedStats();
    const embed = new EmbedBuilder()
      .setTitle("Anti-Raid Render Speed Metrics")
      .setColor(COLOR_PRIMARY)
      .addFields(
        { name: "Render Mode", value: sp.isRender ? "Active" : "Local", inline: true },
        { name: "Event Loop Lag", value: sp.eventLoopLagMs + " ms", inline: true },
        { name: "Memory RSS", value: sp.rssMB + " MB", inline: true },
        { name: "Verdict Cache", value: sp.verdictCacheSize + " entries (Hits: " + sp.metrics.verdictHits + ")", inline: true },
        { name: "Action Queue", value: sp.activeActions + "/" + sp.maxConcurrent + " active (" + sp.queueDepth + " queued)", inline: true },
        { name: "Health Pings", value: String(sp.metrics.healthPings), inline: true }
      )
      .setTimestamp();
    return interaction.reply({ embeds: [embed], ephemeral: true });
  }

  if (sub === "toggle") {
    cfg.enabled = interaction.options.getBoolean("enabled", true);
    aiAntiRaid.setEnabled(cfg.enabled);
    saveConfigs();
    return interaction.reply({
      content: "Anti-Raid protection is now **" + (cfg.enabled ? "ENABLED" : "DISABLED") + "**.",
      ephemeral: true,
    });
  }

  if (sub === "setup") {
    const logCh = interaction.options.getChannel("log_channel");
    const qRole = interaction.options.getRole("quarantine_role");
    const action = interaction.options.getString("raid_action");
    const autoLock = interaction.options.getBoolean("auto_lockdown");

    if (logCh) cfg.logChannelId = logCh.id;
    if (qRole) cfg.quarantineRoleId = qRole.id;
    if (action) cfg.raidAction = action;
    if (autoLock !== null) cfg.autoLockdown = autoLock;
    saveConfigs();

    return interaction.reply({
      content:
        "Configuration updated:\n" +
        "- Log Channel: " + (cfg.logChannelId ? "<#" + cfg.logChannelId + ">" : "None") + "\n" +
        "- Quarantine Role: " + (cfg.quarantineRoleId ? "<@&" + cfg.quarantineRoleId + ">" : "None") + "\n" +
        "- Raid Action: `" + cfg.raidAction + "`\n" +
        "- Auto-Lockdown: `" + cfg.autoLockdown + "`",
      ephemeral: true,
    });
  }

  if (sub === "thresholds") {
    const jc = interaction.options.getInteger("join_count");
    const js = interaction.options.getInteger("join_seconds");
    const ma = interaction.options.getInteger("min_age_hours");
    const sc = interaction.options.getInteger("spam_count");
    const ml = interaction.options.getInteger("mention_limit");
    const nl = interaction.options.getInteger("nuke_limit");

    if (jc !== null) cfg.joinThreshold = jc;
    if (js !== null) cfg.joinWindowSec = js;
    if (ma !== null) cfg.minAccountAgeHours = ma;
    if (sc !== null) cfg.spamThreshold = sc;
    if (ml !== null) cfg.mentionLimit = ml;
    if (nl !== null) cfg.nukeThreshold = nl;
    saveConfigs();

    return interaction.reply({
      content:
        "Thresholds updated: joins `" + cfg.joinThreshold + "/" + cfg.joinWindowSec + "s`, minAge `" + cfg.minAccountAgeHours + "h`, spam `" + cfg.spamThreshold + "/" + cfg.spamWindowSec + "s`, mentions `" + cfg.mentionLimit + "`, nuke `" + cfg.nukeThreshold + "/" + cfg.nukeWindowSec + "s`.",
      ephemeral: true,
    });
  }

  if (sub === "lockdown") {
    const active = interaction.options.getBoolean("active", true);
    const reason = interaction.options.getString("reason") || ("Manual by " + interaction.user.tag);
    await interaction.deferReply({ ephemeral: true });
    const res = await setServerLockdown(guild, cfg, active, reason);
    return interaction.editReply((active ? "Locked down `" : "Unlocked `") + res.changed + "` channels.");
  }

  if (sub === "whitelist") {
    const mode = interaction.options.getString("mode", true);
    const user = interaction.options.getUser("user");
    const role = interaction.options.getRole("role");

    if (mode === "list") {
      const uStr = cfg.whitelistUsers.length > 0 ? cfg.whitelistUsers.map((id) => "<@" + id + ">").join(", ") : "None";
      const rStr = cfg.whitelistRoles.length > 0 ? cfg.whitelistRoles.map((id) => "<@&" + id + ">").join(", ") : "None";
      return interaction.reply({ content: "**Whitelisted Users:** " + uStr + "\n**Whitelisted Roles:** " + rStr, ephemeral: true });
    }

    if (!user && !role) {
      return interaction.reply({ content: "Provide a user or role to " + mode + ".", ephemeral: true });
    }

    if (user) {
      if (mode === "add" && !cfg.whitelistUsers.includes(user.id)) cfg.whitelistUsers.push(user.id);
      if (mode === "remove") cfg.whitelistUsers = cfg.whitelistUsers.filter((id) => id !== user.id);
    }
    if (role) {
      if (mode === "add" && !cfg.whitelistRoles.includes(role.id)) cfg.whitelistRoles.push(role.id);
      if (mode === "remove") cfg.whitelistRoles = cfg.whitelistRoles.filter((id) => id !== role.id);
    }
    saveConfigs();
    return interaction.reply({ content: "Whitelist updated (" + mode + ").", ephemeral: true });
  }

  if (sub === "purge-raiders") {
    const mins = interaction.options.getInteger("minutes") || 15;
    const cutoff = Date.now() - mins * 60 * 1000;
    const list = (recentRaiders.get(guild.id) || []).filter((x) => x.ts >= cutoff);
    if (list.length === 0) {
      return interaction.reply({ content: "No flagged raiders recorded in the last " + mins + " minutes.", ephemeral: true });
    }
    await interaction.deferReply({ ephemeral: true });
    let count = 0;
    for (const item of list) {
      const ok = await guild.members
        .ban(item.id, { deleteMessageSeconds: 3600, reason: "Purged raider by " + interaction.user.tag })
        .then(() => true)
        .catch(() => false);
      if (ok) count++;
    }
    recentRaiders.set(guild.id, []);
    return interaction.editReply("Purged (banned) `" + count + "` flagged raiders from the last " + mins + " minutes.");
  }
});

process.on("unhandledRejection", () => {});
process.on("uncaughtException", () => {});

if (!TOKEN) {
  console.error("Missing ANTIRAID_TOKEN or DISCORD_TOKEN environment variable.");
  process.exit(1);
}

renderSpeed.startAntiRaidRenderSpeed({
  getStats: () => ({
    guilds: client.guilds.cache.size,
    stats,
    ai: aiAntiRaid.getStatus(),
  }),
});

client.login(TOKEN);
