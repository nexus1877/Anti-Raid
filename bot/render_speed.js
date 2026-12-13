const crypto = require("crypto");
const zlib = require("zlib");
const http = require("http");
const https = require("https");

const MAX_CACHE_ENTRIES = 64;
const MAX_CACHE_BYTES = 12 * 1024 * 1024;
const ASSET_TTL_MS = 60 * 1000;
const MEMORY_CEILING_MB = 400;

const buildCache = new Map();
const assetCache = new Map();
let cacheBytes = 0;

const metrics = {
  cacheHits: 0,
  cacheMisses: 0,
  gzipResponses: 0,
  queuedJobs: 0,
  evictions: 0,
};

function makeBuildKey(code, preset, mode) {
  return crypto
    .createHash("sha256")
    .update(String(preset) + "|" + String(mode) + "|" + String(code))
    .digest("hex");
}

function getCachedBuild(code, preset, mode) {
  const key = makeBuildKey(code, preset, mode);
  const entry = buildCache.get(key);
  if (!entry) {
    metrics.cacheMisses += 1;
    return null;
  }
  buildCache.delete(key);
  buildCache.set(key, entry);
  metrics.cacheHits += 1;
  return entry.output;
}

function setCachedBuild(code, preset, mode, output) {
  if (typeof output !== "string" || output.length === 0) return;
  const bytes = Buffer.byteLength(output, "utf8");
  if (bytes > 2 * 1024 * 1024) return;
  const key = makeBuildKey(code, preset, mode);
  if (buildCache.has(key)) {
    const old = buildCache.get(key);
    cacheBytes -= old.bytes;
    buildCache.delete(key);
  }
  while (buildCache.size >= MAX_CACHE_ENTRIES || cacheBytes + bytes > MAX_CACHE_BYTES) {
    const oldestKey = buildCache.keys().next().value;
    if (!oldestKey) break;
    const old = buildCache.get(oldestKey);
    cacheBytes -= old.bytes;
    buildCache.delete(oldestKey);
    metrics.evictions += 1;
  }
  buildCache.set(key, { output, bytes, ts: Date.now() });
  cacheBytes += bytes;
}

function getCachedAsset(key, loaderFn) {
  const now = Date.now();
  const hit = assetCache.get(key);
  if (hit && now - hit.ts < ASSET_TTL_MS) {
    return hit.val;
  }
  const val = loaderFn();
  if (val !== null && val !== undefined) {
    assetCache.set(key, { val, ts: now });
  }
  return val;
}

const isRender = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL);
const maxConcurrent = isRender ? 1 : 2;
let activeJobs = 0;
const waitQueue = [];

function pumpQueue() {
  while (activeJobs < maxConcurrent && waitQueue.length > 0) {
    waitQueue.sort((a, b) => a.weight - b.weight);
    const next = waitQueue.shift();
    activeJobs += 1;
    Promise.resolve()
      .then(() => next.fn())
      .then(next.resolve, next.reject)
      .finally(() => {
        activeJobs -= 1;
        pumpQueue();
      });
  }
}

function runQueued(fn, weight = 0) {
  metrics.queuedJobs += 1;
  return new Promise((resolve, reject) => {
    waitQueue.push({ fn, weight, resolve, reject });
    pumpQueue();
  });
}

function sendCompressed(req, res, statusCode, headers, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ""), "utf8");
  const accept = String((req && req.headers && req.headers["accept-encoding"]) || "").toLowerCase();
  if (buf.length > 1024 && accept.includes("gzip")) {
    zlib.gzip(buf, { level: 6 }, (err, gz) => {
      if (err || !gz) {
        res.writeHead(statusCode, headers);
        res.end(buf);
        return;
      }
      metrics.gzipResponses += 1;
      const outHeaders = Object.assign({}, headers, {
        "Content-Encoding": "gzip",
        Vary: "Accept-Encoding",
        "Content-Length": gz.length,
      });
      res.writeHead(statusCode, outHeaders);
      res.end(gz);
    });
    return;
  }
  res.writeHead(statusCode, Object.assign({}, headers, { "Content-Length": buf.length }));
  res.end(buf);
}

function trimMemoryIfNeeded() {
  const rssMb = process.memoryUsage().rss / (1024 * 1024);
  if (rssMb > MEMORY_CEILING_MB) {
    buildCache.clear();
    assetCache.clear();
    cacheBytes = 0;
    metrics.evictions += 1;
  }
}

function startRenderOptimizer(opts = {}) {
  const externalUrl = String(process.env.RENDER_EXTERNAL_URL || "").trim();
  const port = opts.port || process.env.PORT || 3000;

  const memTimer = setInterval(trimMemoryIfNeeded, 60 * 1000);
  if (memTimer.unref) memTimer.unref();

  if (externalUrl) {
    const healthUrl = externalUrl.replace(/\/+$/, "") + "/api/health";
    const pingTimer = setInterval(() => {
      try {
        const proto = healthUrl.startsWith("https") ? https : http;
        const r = proto.get(healthUrl, { timeout: 5000 }, (res) => res.resume());
        r.on("error", () => {});
        r.on("timeout", () => r.destroy());
      } catch (_) {}
    }, 12 * 60 * 1000);
    if (pingTimer.unref) pingTimer.unref();
  } else {
    const localUrl = "http://127.0.0.1:" + port + "/api/health";
    const localTimer = setInterval(() => {
      try {
        const r = http.get(localUrl, { timeout: 3000 }, (res) => res.resume());
        r.on("error", () => {});
        r.on("timeout", () => r.destroy());
      } catch (_) {}
    }, 12 * 60 * 1000);
    if (localTimer.unref) localTimer.unref();
  }
}

function getSpeedStats() {
  return {
    isRender,
    maxConcurrent,
    activeJobs,
    queueDepth: waitQueue.length,
    cacheEntries: buildCache.size,
    cacheMB: Math.round((cacheBytes / (1024 * 1024)) * 100) / 100,
    rssMB: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100,
    metrics: Object.assign({}, metrics),
  };
}

module.exports = {
  getCachedBuild,
  setCachedBuild,
  getCachedAsset,
  runQueued,
  sendCompressed,
  startRenderOptimizer,
  getSpeedStats,
};
