const crypto = require("crypto");
const { EmbedBuilder, PermissionFlagsBits } = require("discord.js");
const renderSpeed = require("./render_speed");

function createAntiRaidEngine(opts = {}) {
  const ownerId = String(opts.ownerId || process.env.OXYGEN_OWNER_ID || process.env.OWNER_ID || "").trim();
  const logChannelId = String(opts.logChannelId || process.env.ANTIRAID_LOG_CHANNEL_ID || "").trim();
  const geminiKey = String(opts.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
  const openaiKey = String(opts.openaiApiKey || process.env.OPENAI_API_KEY || "").trim();

  let enabled = String(process.env.ANTIRAID_ENABLED || "true").toLowerCase() !== "false";

  const guildJoins = new Map();
  const userMsgs = new Map();
  const userStrikes = new Map();
  const guildLockdown = new Map();

  renderSpeed.registerTracker(guildJoins, 30000);
  renderSpeed.registerTracker(userMsgs, 20000);

  const stats = {
    evaluated: 0,
    punishments: 0,
    bans: 0,
    kicks: 0,
    timeouts: 0,
    warns: 0,
    lockdowns: 0,
    aiCalls: 0,
  };

  const SUSPICIOUS_LINKS = [
    /discord\.gg\/[a-z0-9-]+/i,
    /discordapp\.com\/invite\/[a-z0-9-]+/i,
    /discord\.com\/invite\/[a-z0-9-]+/i,
    /free\s*nitro/i,
    /steamcommun[il]ty/i,
    /discorcl/i,
    /dlscord/i,
    /airdrop.*nitro/i,
    /claim.*nitro/i,
    /@everyone|@here/i,
  ];

  function hashText(s) {
    return crypto.createHash("sha1").update(String(s || "").toLowerCase().trim()).digest("hex").slice(0, 12);
  }

  function isImmune(member) {
    if (!member) return true;
    if (ownerId && member.id === ownerId) return true;
    if (member.guild && member.id === member.guild.ownerId) return true;
    if (member.user && member.user.bot) return true;
    if (member.permissions) {
      if (
        member.permissions.has(PermissionFlagsBits.Administrator) ||
        member.permissions.has(PermissionFlagsBits.ManageGuild) ||
        member.permissions.has(PermissionFlagsBits.BanMembers)
      ) {
        return true;
      }
    }
    return false;
  }

  function computeLocalVerdict(ctx) {
    let score = 0;
    const reasons = [];

    if (ctx.type === "join") {
      if (ctx.recentJoinCount >= 8) {
        score += 55;
        reasons.push("coordinated_join_burst(" + ctx.recentJoinCount + ")");
      } else if (ctx.recentJoinCount >= 5) {
        score += 35;
        reasons.push("elevated_join_rate(" + ctx.recentJoinCount + ")");
      }
      if (ctx.accountAgeHours < 6) {
        score += 35;
        reasons.push("fresh_account(<6h)");
      } else if (ctx.accountAgeHours < 72) {
        score += 20;
        reasons.push("new_account(<3d)");
      }
      if (!ctx.hasAvatar) {
        score += 10;
        reasons.push("default_avatar");
      }
      if (ctx.similarNameCount >= 3) {
        score += 25;
        reasons.push("patterned_raid_username");
      }
    } else {
      if (ctx.msgRate10s >= 7) {
        score += 45;
        reasons.push("message_flood(" + ctx.msgRate10s + "/10s)");
      } else if (ctx.msgRate10s >= 5) {
        score += 25;
        reasons.push("rapid_messaging(" + ctx.msgRate10s + "/10s)");
      }
      if (ctx.duplicateCount >= 3) {
        score += 35;
        reasons.push("duplicate_spam(" + ctx.duplicateCount + ")");
      }
      if (ctx.mentionCount >= 5) {
        score += 40;
        reasons.push("mass_mention(" + ctx.mentionCount + ")");
      }
      if (ctx.everyonePing) {
        score += 35;
        reasons.push("everyone_here_ping");
      }
      if (ctx.suspiciousLink) {
        score += 40;
        reasons.push("suspicious_invite_or_phishing");
      }
      if (ctx.accountAgeHours < 24 && score >= 25) {
        score += 15;
        reasons.push("new_account_risk");
      }
    }

    if (ctx.priorStrikes > 0 && score >= 20) {
      score += Math.min(30, ctx.priorStrikes * 15);
      reasons.push("repeat_offender(" + ctx.priorStrikes + ")");
    }

    const confidence = Math.min(99, Math.max(5, Math.round(score)));
    if (score < 40) {
      return {
        violated: false,
        rule: "NONE",
        confidence,
        severity: "LOW",
        punishment: "NONE",
        durationMinutes: 0,
        reason: reasons.join(", ") || "normal_activity",
      };
    }

    let punishment = "WARN";
    let severity = "MEDIUM";
    let durationMinutes = 10;

    if (score >= 85) {
      punishment = "BAN";
      severity = "CRITICAL";
      durationMinutes = 0;
    } else if (score >= 68) {
      punishment = "KICK";
      severity = "HIGH";
      durationMinutes = 0;
    } else if (score >= 50) {
      punishment = "TIMEOUT";
      severity = "HIGH";
      durationMinutes = ctx.priorStrikes > 0 ? 60 : 15;
    }

    return {
      violated: true,
      rule: reasons[0] || "RAID_POLICY_VIOLATION",
      confidence,
      severity,
      punishment,
      durationMinutes,
      reason: reasons.join(", "),
    };
  }

  async function askExternalAI(ctx, localVerdict) {
    if (!geminiKey && !openaiKey) return null;
    if (typeof fetch !== "function") return null;

    const prompt =
      "You are the strictest, smartest Discord Anti-Raid AI Judge. Decide if the user violated anti-raid rules and pick the exact punishment.\n" +
      "Context JSON: " + JSON.stringify(ctx) + "\n" +
      "Heuristic baseline: " + JSON.stringify(localVerdict) + "\n" +
      'Respond ONLY with compact JSON: {"violated":boolean,"rule":string,"confidence":number,"severity":"LOW"|"MEDIUM"|"HIGH"|"CRITICAL","punishment":"NONE"|"WARN"|"TIMEOUT"|"KICK"|"BAN","durationMinutes":number,"reason":string}';

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3500);
    try {
      stats.aiCalls += 1;
      if (geminiKey) {
        const resp = await fetch(
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=" + encodeURIComponent(geminiKey),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: ctrl.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
            }),
          }
        );
        if (!resp.ok) return null;
        const data = await resp.json();
        const txt = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts && data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
        if (!txt) return null;
        return JSON.parse(txt);
      }

      if (openaiKey) {
        const resp = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + openaiKey,
          },
          signal: ctrl.signal,
          body: JSON.stringify({
            model: "gpt-4o-mini",
            temperature: 0.1,
            response_format: { type: "json_object" },
            messages: [{ role: "user", content: prompt }],
          }),
        });
        if (!resp.ok) return null;
        const data = await resp.json();
        const txt = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
        if (!txt) return null;
        return JSON.parse(txt);
      }
    } catch (_) {
      return null;
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  async function evaluateThreat(ctx) {
    stats.evaluated += 1;
    const cacheSig = ctx.type === "message"
      ? ["msg", ctx.msgRate10s, ctx.duplicateCount, ctx.mentionCount, ctx.everyonePing ? 1 : 0, ctx.suspiciousLink ? 1 : 0, ctx.priorStrikes, hashText(ctx.contentPreview || "")]
      : ["join", ctx.recentJoinCount, ctx.hasAvatar ? 1 : 0, ctx.similarNameCount, ctx.priorStrikes, ctx.accountAgeHours < 6 ? "lt6" : ctx.accountAgeHours < 72 ? "lt72" : "old"];

    const cached = renderSpeed.getCachedVerdict(cacheSig);
    if (cached) return cached;

    const localVerdict = computeLocalVerdict(ctx);
    let finalVerdict = Object.assign({}, localVerdict, { engine: "Oxygen-Neural-Heuristic" });

    if (localVerdict.confidence >= 30 && localVerdict.confidence < 90 && (geminiKey || openaiKey)) {
      const aiVerdict = await renderSpeed.runAction(() => askExternalAI(ctx, localVerdict), 2);
      if (aiVerdict && typeof aiVerdict.violated === "boolean" && typeof aiVerdict.punishment === "string") {
        const allowed = new Set(["NONE", "WARN", "TIMEOUT", "KICK", "BAN"]);
        if (allowed.has(aiVerdict.punishment.toUpperCase())) {
          finalVerdict = {
            violated: aiVerdict.violated,
            rule: String(aiVerdict.rule || localVerdict.rule),
            confidence: Number(aiVerdict.confidence) || localVerdict.confidence,
            severity: String(aiVerdict.severity || localVerdict.severity),
            punishment: aiVerdict.punishment.toUpperCase(),
            durationMinutes: Number(aiVerdict.durationMinutes) || localVerdict.durationMinutes,
            reason: String(aiVerdict.reason || localVerdict.reason),
            engine: geminiKey ? "AI-Gemini+Heuristic" : "AI-OpenAI+Heuristic",
          };
        }
      }
    }

    renderSpeed.setCachedVerdict(cacheSig, finalVerdict);
    return finalVerdict;
  }

  async function sendLog(guild, member, verdict, message, overrideLogChannelId) {
    const targetId = overrideLogChannelId || logChannelId;
    let ch = null;
    if (targetId && guild) {
      ch = guild.channels.cache.get(targetId) || (await guild.channels.fetch(targetId).catch(() => null));
    }
    if (!ch && message && message.channel) {
      ch = message.channel;
    }
    if (!ch || typeof ch.send !== "function") return;

    const embed = new EmbedBuilder()
      .setTitle("OXYGEN AI ANTI-RAID — ACTION TAKEN")
      .setColor(verdict.punishment === "BAN" ? 0xef4444 : verdict.punishment === "KICK" ? 0xf97316 : 0x8b5cf6)
      .addFields(
        { name: "User", value: member ? `${member.user.tag} (\`${member.id}\`)` : "Unknown", inline: true },
        { name: "Punishment", value: verdict.punishment + (verdict.durationMinutes ? ` (${verdict.durationMinutes}m)` : ""), inline: true },
        { name: "Confidence", value: `${verdict.confidence}% (${verdict.severity})`, inline: true },
        { name: "Violated Rule", value: verdict.rule, inline: true },
        { name: "Engine", value: verdict.engine || "AI", inline: true },
        { name: "Reason", value: verdict.reason.slice(0, 500), inline: false }
      )
      .setTimestamp();

    await ch.send({ embeds: [embed] }).catch(() => {});
  }

  async function executePunishment(guild, member, verdict, message, overrideLogChannelId) {
    if (!verdict || !verdict.violated || verdict.punishment === "NONE") return false;
    if (!member || isImmune(member)) return false;

    const strikeKey = guild.id + ":" + member.id;
    userStrikes.set(strikeKey, (userStrikes.get(strikeKey) || 0) + 1);
    stats.punishments += 1;

    if (message && message.deletable) {
      await message.delete().catch(() => {});
    }

    const reasonText = `[Oxygen AI Anti-Raid | ${verdict.confidence}%] ${verdict.rule}: ${verdict.reason}`.slice(0, 480);

    if (verdict.punishment === "BAN") {
      if (member.bannable) {
        await member.ban({ deleteMessageSeconds: 3600, reason: reasonText }).catch(() => {});
        stats.bans += 1;
      }
    } else if (verdict.punishment === "KICK") {
      if (member.kickable) {
        await member.kick(reasonText).catch(() => {});
        stats.kicks += 1;
      }
    } else if (verdict.punishment === "TIMEOUT") {
      if (member.moderatable) {
        const mins = Math.max(1, Math.min(1440, verdict.durationMinutes || 15));
        await member.timeout(mins * 60 * 1000, reasonText).catch(() => {});
        stats.timeouts += 1;
      }
    } else if (verdict.punishment === "WARN") {
      stats.warns += 1;
      if (member.user) {
        await member.user.send(`Anti-Raid Warning in **${guild.name}**: ${verdict.reason}`).catch(() => {});
      }
    }

    await sendLog(guild, member, verdict, message, overrideLogChannelId);
    return true;
  }

  async function onMemberJoin(member, guildLogChannelId) {
    if (!enabled || !member || !member.guild || isImmune(member)) return false;
    const now = Date.now();
    const gid = member.guild.id;
    let list = guildJoins.get(gid);
    if (!list) {
      list = [];
      guildJoins.set(gid, list);
    }
    const prefix = (member.user.username || "").slice(0, 4).toLowerCase();
    list.push({ ts: now, id: member.id, prefix });
    renderSpeed.pruneWindow(list, now - 20000);

    const similarNameCount = list.filter((x) => x.prefix === prefix).length;
    const accountAgeHours = (now - member.user.createdTimestamp) / 3600000;
    const strikeKey = gid + ":" + member.id;

    if (list.length >= 8 && !guildLockdown.get(gid)) {
      guildLockdown.set(gid, now);
      stats.lockdowns += 1;
    }

    const ctx = {
      type: "join",
      recentJoinCount: list.length,
      accountAgeHours: Math.round(accountAgeHours * 10) / 10,
      hasAvatar: Boolean(member.user.avatar),
      similarNameCount,
      priorStrikes: userStrikes.get(strikeKey) || 0,
      lockdownActive: Boolean(guildLockdown.get(gid) && now - guildLockdown.get(gid) < 120000),
    };

    const verdict = await evaluateThreat(ctx);
    if (verdict.violated) {
      return await renderSpeed.runAction(() => executePunishment(member.guild, member, verdict, null, guildLogChannelId), 1);
    }
    return false;
  }

  async function onMessage(message, guildLogChannelId) {
    if (!enabled || !message || !message.guild || !message.member) return false;
    if (isImmune(message.member)) return false;

    const now = Date.now();
    const key = message.guild.id + ":" + message.author.id;
    let rec = userMsgs.get(key);
    if (!rec) {
      rec = [];
      userMsgs.set(key, rec);
    }
    const h = hashText(message.content || "");
    rec.push({ ts: now, hash: h });
    renderSpeed.pruneWindow(rec, now - 15000);

    const msgRate10s = rec.filter((x) => now - x.ts <= 10000).length;
    const duplicateCount = rec.filter((x) => x.hash === h && h !== "").length;
    const mentionCount =
      (message.mentions && message.mentions.users ? message.mentions.users.size : 0) +
      (message.mentions && message.mentions.roles ? message.mentions.roles.size : 0);
    const everyonePing = Boolean(message.mentions && message.mentions.everyone);
    const content = String(message.content || "");
    const suspiciousLink = SUSPICIOUS_LINKS.some((rx) => rx.test(content));

    if (msgRate10s < 4 && duplicateCount < 2 && mentionCount < 4 && !everyonePing && !suspiciousLink) {
      return false;
    }

    const accountAgeHours = (now - message.author.createdTimestamp) / 3600000;
    const ctx = {
      type: "message",
      msgRate10s,
      duplicateCount,
      mentionCount,
      everyonePing,
      suspiciousLink,
      accountAgeHours: Math.round(accountAgeHours * 10) / 10,
      priorStrikes: userStrikes.get(key) || 0,
      contentPreview: content.slice(0, 120),
    };

    const verdict = await evaluateThreat(ctx);
    if (verdict.violated) {
      return await renderSpeed.runAction(() => executePunishment(message.guild, message.member, verdict, message, guildLogChannelId), 1);
    }
    return false;
  }

  function getStatus() {
    return {
      enabled,
      aiMode: geminiKey ? "Gemini + Neural Heuristic" : openaiKey ? "OpenAI + Neural Heuristic" : "Oxygen Neural Heuristic",
      stats: Object.assign({}, stats),
    };
  }

  function setEnabled(v) {
    enabled = Boolean(v);
    return enabled;
  }

  return {
    onMemberJoin,
    onMessage,
    evaluateThreat,
    getStatus,
    setEnabled,
  };
}

module.exports = { createAntiRaidEngine };
