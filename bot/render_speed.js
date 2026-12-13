const crypto = require("crypto");
const http = require("http");
const https = require("https");

const MAX_VERDICT_CACHE = 512;
const VERDICT_TTL_MS = 90 * 1000;
const MEMORY_CEILING_MB = 360;

const verdictCache = new Map();
const trackedMaps = new Set();
const actionQueue = [];

const isRender = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL);
const maxConcurrent = isRender ? 4 : 8;
let activeActions = 0;
let eventLoopLagMs = 0;

const metrics = {
  verdictHits: 0,
  verdictMisses: 0,
  actionsQueued: 0,
  evictions: 0,
  healthPings: 0,
};

function makeSignature(keyParts) {
  return crypto
    .createHash("sha1")
    .update(Array.isArray(keyParts) ? keyParts.join("|") : String(keyParts || ""))
    .digest("hex");
}

function getCachedVerdict(sig) {
  const key = makeSignature(sig);
  const entry = verdictCache.get(key);
  if (!entry) {
    metrics.verdictMisses += 1;
    return null;
  }
  if (Date.now() > entry.exp) {
    verdictCache.delete(key);
    metrics.verdictMisses += 1;
    return null;
  }
  verdictCache.delete(key);
  verdictCache.set(key, entry);
  metrics.verdictHits += 1;
  return entry.verdict;
}

function setCachedVerdict(sig, verdict, ttlMs = VERDICT_TTL_MS) {
  if (!verdict || typeof verdict !== "object") return;
  const key = makeSignature(sig);
  if (verdictCache.has(key)) {
    verdictCache.delete(key);
  }
  while (verdictCache.size >= MAX_VERDICT_CACHE) {
    const oldest = verdictCache.keys().next().value;
    if (!oldest) break;
    verdictCache.delete(oldest);
    metrics.evictions += 1;
  }
  verdictCache.set(key, { verdict, exp: Date.now() + ttlMs });
}

function pruneWindow(arr, cutoffMs) {
  while (arr.length > 0 && arr[0].ts < cutoffMs) {
    arr.shift();
  }
}

function registerTracker(map, windowMs) {
  trackedMaps.add({ map, windowMs });
}

function pumpQueue() {
  while (activeActions < maxConcurrent && actionQueue.length > 0) {
    actionQueue.sort((a, b) => a.priority - b.priority);
    const job = actionQueue.shift();
    activeActions += 1;
    Promise.resolve()
      .then(() => job.fn())
      .then(job.resolve, job.reject)
      .finally(() => {
        activeActions -= 1;
        pumpQueue();
      });
  }
}

function runAction(fn, priority = 1) {
  metrics.actionsQueued += 1;
  return new Promise((resolve, reject) => {
    actionQueue.push({ fn, priority, resolve, reject });
    pumpQueue();
  });
}

function sweepMemory() {
  const now = Date.now();
  for (const [k, v] of verdictCache) {
    if (now > v.exp) {
      verdictCache.delete(k);
    }
  }
  for (const item of trackedMaps) {
    const cutoff = now - item.windowMs;
    for (const [k, arr] of item.map) {
      if (Array.isArray(arr)) {
        pruneWindow(arr, cutoff);
        if (arr.length === 0) item.map.delete(k);
      }
    }
  }
  const rssMb = process.memoryUsage().rss / (1024 * 1024);
  if (rssMb > MEMORY_CEILING_MB) {
    verdictCache.clear();
    metrics.evictions += 1;
  }
}

function startAntiRaidRenderSpeed(opts = {}) {
  const port = Number(opts.port || process.env.PORT || 0);
  const externalUrl = String(process.env.RENDER_EXTERNAL_URL || "").trim();
  const getExtraStats = typeof opts.getStats === "function" ? opts.getStats : () => ({});

  if (port > 0) {
    const server = http.createServer((req, res) => {
      if (req.url === "/health" || req.url === "/api/health" || req.url === "/") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            service: "oxygen-antiraid",
            speed: getAntiRaidSpeedStats(),
            bot: getExtraStats(),
          })
        );
        return;
      }
      if (req.url === "/antiraid/stats") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, speed: getAntiRaidSpeedStats(), bot: getExtraStats() }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(port, "0.0.0.0", () => {
      console.log("[Anti-Raid Render Speed] Health server listening on port " + port);
    });
  }

  if (externalUrl) {
    const healthUrl = externalUrl.replace(/\/+$/, "") + "/health";
    const pingTimer = setInterval(() => {
      try {
        const proto = healthUrl.startsWith("https") ? https : http;
        const r = proto.get(healthUrl, { timeout: 5000 }, (res) => {
          metrics.healthPings += 1;
          res.resume();
        });
        r.on("error", () => {});
        r.on("timeout", () => r.destroy());
      } catch (_) {}
    }, 12 * 60 * 1000);
    if (pingTimer.unref) pingTimer.unref();
  }

  let lastCheck = Date.now();
  const lagTimer = setInterval(() => {
    const now = Date.now();
    eventLoopLagMs = Math.max(0, now - lastCheck - 5000);
    lastCheck = now;
  }, 5000);
  if (lagTimer.unref) lagTimer.unref();

  const gcTimer = setInterval(sweepMemory, 45 * 1000);
  if (gcTimer.unref) gcTimer.unref();
}

function getAntiRaidSpeedStats() {
  return {
    isRender,
    maxConcurrent,
    activeActions,
    queueDepth: actionQueue.length,
    verdictCacheSize: verdictCache.size,
    eventLoopLagMs,
    rssMB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100,
    metrics: Object.assign({}, metrics),
  };
}

module.exports = {
  getCachedVerdict,
  setCachedVerdict,
  pruneWindow,
  registerTracker,
  runAction,
  sweepMemory,
  startAntiRaidRenderSpeed,
  getAntiRaidSpeedStats,
};
