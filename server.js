"use strict";

const express = require("express");
const { WebSocketServer, WebSocket } = require("ws");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "auction-state.json");
const AUTH_FILE = path.join(DATA_DIR, "auth.json");
const HTML_FILE = path.join(__dirname, "STPL Auction (4).html");
const ENV_ADMIN_PASSWORD = (process.env.ADMIN_PASSWORD || "").trim();
const DEFAULT_ADMIN_PASSWORD = "1234";

const LOT_COUNT = 200;
const MAX_AMOUNT = 100000;
const TEAM_CODES = ["CSK", "MI", "RCB", "KKR", "SRH", "DC", "PBKS", "RR", "GT", "LSG"];
const TEAM_SET = new Set(TEAM_CODES);
const SESSION_COOKIE = "stpl_sid";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;

const pinOk = (v) => typeof v === "string" && /^[A-Za-z0-9]{2,12}$/.test(v);
const isLotKey = (k) => /^\d+$/.test(k) && Number(k) < LOT_COUNT;
const isMoney = (n) => Number.isInteger(n) && n > 0 && n <= MAX_AMOUNT;

function freshState() {
  return { i: 0, r: {}, bids: {}, pick: {}, budget: {}, cards: {}, old: {}, hist: {}, recent: [], t: 0 };
}

function cleanState(o) {
  const s = freshState();
  if (!o || typeof o !== "object") return null;
  s.i = isLotKey(String(o.i)) ? Number(o.i) : 0;
  s.t = typeof o.t === "number" && Number.isFinite(o.t) && o.t >= 0 ? o.t : 0;

  if (o.r && typeof o.r === "object") {
    for (const [k, v] of Object.entries(o.r)) {
      if (!isLotKey(k) || !v || typeof v !== "object") continue;
      if (v.s === "unsold") {
        s.r[k] = { s: "unsold" };
      } else if (v.s === "sold" && TEAM_SET.has(v.team) && isMoney(v.price)) {
        s.r[k] = { s: "sold", team: v.team, price: v.price };
        if (v.rtm === true) s.r[k].rtm = true;
      }
    }
  }
  if (o.bids && typeof o.bids === "object") {
    for (const [k, v] of Object.entries(o.bids)) {
      if (isLotKey(k) && isMoney(v)) s.bids[k] = v;
    }
  }
  if (o.pick && typeof o.pick === "object") {
    for (const [k, v] of Object.entries(o.pick)) {
      if (isLotKey(k) && TEAM_SET.has(v)) s.pick[k] = v;
    }
  }
  if (o.budget && typeof o.budget === "object") {
    for (const [k, v] of Object.entries(o.budget)) {
      if (TEAM_SET.has(k) && (v === 0 || isMoney(v))) s.budget[k] = v;
    }
  }
  if (o.cards && typeof o.cards === "object") {
    for (const [k, v] of Object.entries(o.cards)) {
      if (TEAM_SET.has(k) && Number.isInteger(v) && v >= 0 && v <= 6) s.cards[k] = v;
    }
  }
  if (o.old && typeof o.old === "object") {
    for (const [k, v] of Object.entries(o.old)) {
      if (isLotKey(k) && (v === "" || TEAM_SET.has(v))) s.old[k] = v;
    }
  }
  if (o.hist && typeof o.hist === "object") {
    for (const [k, arr] of Object.entries(o.hist)) {
      if (!isLotKey(k) || !Array.isArray(arr)) continue;
      const cleaned = [];
      for (const item of arr.slice(-25)) {
        if (!item || typeof item !== "object") continue;
        const team = item.team === "" || TEAM_SET.has(item.team) ? item.team : "";
        const price = isMoney(item.price) ? item.price : 0;
        const ts = typeof item.ts === "number" && Number.isFinite(item.ts) && item.ts >= 0 ? item.ts : 0;
        if (price > 0) cleaned.push({ team, price, ts });
      }
      if (cleaned.length) s.hist[k] = cleaned;
    }
  }
  if (Array.isArray(o.recent)) {
    const seen = new Set();
    for (const item of o.recent) {
      if (!item || typeof item !== "object") continue;
      const k = Number(item.k);
      const ts = typeof item.ts === "number" && Number.isFinite(item.ts) && item.ts >= 0 ? item.ts : 0;
      if (Number.isInteger(k) && k >= 0 && k < LOT_COUNT && !seen.has(k)) {
        seen.add(k);
        s.recent.push({ k, ts });
        if (s.recent.length >= 15) break;
      }
    }
  }
  return s;
}

function defaultPins() {
  const pins = {};
  for (const code of TEAM_CODES) pins[code] = code;
  return pins;
}

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function atomicWriteJson(filePath, data) {
  ensureDataDir();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, filePath);
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPasswordHash(password, stored) {
  if (typeof stored !== "string" || !stored.includes(":")) return false;
  const [salt, keyHex] = stored.split(":");
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(keyHex, "hex");
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function safeStringEqual(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function loadState() {
  return cleanState(readJson(STATE_FILE)) || freshState();
}

function loadAuth() {
  const raw = readJson(AUTH_FILE);
  const pins = defaultPins();
  if (raw && raw.pins && typeof raw.pins === "object") {
    for (const [k, v] of Object.entries(raw.pins)) {
      if (TEAM_SET.has(k) && pinOk(v)) pins[k] = v;
    }
  }
  const adminHash =
    raw && typeof raw.adminHash === "string" && raw.adminHash.includes(":")
      ? raw.adminHash
      : hashPassword(DEFAULT_ADMIN_PASSWORD);
  return { adminHash, pins };
}

let state = loadState();
const auth = loadAuth();
const sessions = new Map();
const loginAttempts = new Map();
const sseClients = new Set();

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function getBearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    const token = header.slice(7).trim();
    if (token) return token;
  }
  return null;
}

function getSession(req) {
  const sid = getBearerToken(req) || parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!sid) return null;
  const session = sessions.get(sid);
  if (!session) return null;
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    sessions.delete(sid);
    return null;
  }
  return { sid, ...session };
}

function useBearerOnly(req) {
  return req.headers["x-auth-mode"] === "bearer";
}

function setSessionCookie(req, res, sid) {
  if (useBearerOnly(req)) return;
  res.cookie(SESSION_COOKIE, sid, {
    httpOnly: true,
    sameSite: "lax",
    secure: Boolean(req.secure),
    maxAge: SESSION_TTL_MS,
    path: "/",
  });
}

function createSession(role, team = null) {
  if (sessions.size >= MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey) sessions.delete(oldestKey);
  }
  const sid = crypto.randomBytes(32).toString("hex");
  sessions.set(sid, { role, team, createdAt: Date.now() });
  return sid;
}

function checkRateLimit(req) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  const windowMs = 5 * 60 * 1000;
  const entries = (loginAttempts.get(ip) || []).filter((ts) => now - ts < windowMs);
  if (entries.length >= 25) return false;
  entries.push(now);
  loginAttempts.set(ip, entries);
  return true;
}

function clearRateLimit(req) {
  const ip = req.ip || req.socket.remoteAddress || "unknown";
  loginAttempts.delete(ip);
}

function publicPins() {
  return { ...auth.pins };
}

let wss = null;

function broadcastState() {
  const jsonState = JSON.stringify(state);
  const sseData = `event: state\ndata: ${jsonState}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(sseData);
    } catch {
      sseClients.delete(res);
    }
  }
  if (wss) {
    const wsData = JSON.stringify({ type: "state", state });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(wsData);
        } catch {}
      }
    }
  }
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(express.json({ limit: "512kb" }));

app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  if (req.path === "/" || req.path === "/index.html" || req.path.startsWith("/api/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

app.get(["/", "/index.html"], (req, res) => {
  res.sendFile(HTML_FILE);
});

app.get("/api/health", (req, res) => {
  res.json({ ok: true });
});

app.get("/api/state", (req, res) => {
  const sinceRaw = req.query.since;
  const since = typeof sinceRaw === "string" ? Number(sinceRaw) : NaN;
  if (Number.isFinite(since) && state.t <= since) {
    return res.status(204).end();
  }
  res.json({ state });
});

app.get("/api/status", (req, res) => {
  const session = getSession(req);
  const hasAdmin = Boolean(ENV_ADMIN_PASSWORD || auth.adminHash);
  const payload = {
    mode: "live",
    hasAdmin,
    user: session ? { role: session.role, team: session.team } : null,
    state,
  };
  if (session && session.role === "admin") {
    payload.pins = publicPins();
  }
  res.json(payload);
});

app.get("/api/events", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  if (res.socket && typeof res.socket.setNoDelay === "function") {
    res.socket.setNoDelay(true);
  }
  if (typeof res.flushHeaders === "function") res.flushHeaders();

  /* Initial padding forces reverse proxies to flush SSE chunks immediately */
  res.write(`retry: 1500\n:${" ".repeat(2048)}\n\n`);
  res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
  sseClients.add(res);

  const heartbeat = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(heartbeat);
      sseClients.delete(res);
    }
  }, 15000);

  const cleanup = () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  };
  res.on("close", cleanup);
  res.on("error", cleanup);
});

app.post("/api/login/team", (req, res) => {
  if (!checkRateLimit(req)) {
    return res.status(429).json({ error: "Too many login attempts. Wait a few minutes." });
  }
  const team = typeof req.body?.team === "string" ? req.body.team.trim().toUpperCase() : "";
  const pin = typeof req.body?.pin === "string" ? req.body.pin.trim() : "";
  if (!TEAM_SET.has(team)) {
    return res.status(400).json({ error: "Invalid team" });
  }
  const expected = auth.pins[team] || team;
  if (!safeStringEqual(pin.toLowerCase(), expected.toLowerCase())) {
    return res.status(401).json({ error: `Wrong PIN for ${team}` });
  }
  clearRateLimit(req);
  const sid = createSession("team", team);
  setSessionCookie(req, res, sid);
  return res.json({ user: { role: "team", team }, token: sid, state });
});

app.post("/api/login/admin", (req, res) => {
  if (!checkRateLimit(req)) {
    return res.status(429).json({ error: "Too many login attempts. Wait a few minutes." });
  }
  const password = typeof req.body?.password === "string" ? req.body.password.trim() : "";

  if (ENV_ADMIN_PASSWORD) {
    if (!safeStringEqual(password, ENV_ADMIN_PASSWORD)) {
      return res.status(401).json({ error: "Wrong admin password" });
    }
  } else if (!auth.adminHash) {
    if (!pinOk(password)) {
      return res.status(400).json({ error: "Use 2 to 12 letters or numbers" });
    }
    auth.adminHash = hashPassword(password);
    atomicWriteJson(AUTH_FILE, auth);
  } else if (!verifyPasswordHash(password, auth.adminHash)) {
    return res.status(401).json({ error: "Wrong admin password" });
  }

  clearRateLimit(req);
  const sid = createSession("admin");
  setSessionCookie(req, res, sid);
  return res.json({ user: { role: "admin", team: null }, token: sid, state, pins: publicPins() });
});

app.post("/api/logout", (req, res) => {
  const session = getSession(req);
  if (session) sessions.delete(session.sid);
  if (!useBearerOnly(req)) {
    res.clearCookie(SESSION_COOKIE, { path: "/" });
  }
  res.json({ ok: true });
});

function requireAdmin(req, res, next) {
  const session = getSession(req);
  if (!session || session.role !== "admin") {
    return res.status(401).json({ error: "Admin login required" });
  }
  next();
}

app.put("/api/state", requireAdmin, (req, res) => {
  const cleaned = cleanState(req.body);
  if (!cleaned) {
    return res.status(400).json({ error: "Invalid auction state" });
  }
  cleaned.t = Math.max(Date.now(), state.t + 1);
  state = cleaned;
  atomicWriteJson(STATE_FILE, state);
  broadcastState();
  res.json({ state });
});

app.put("/api/admin/pins/:team", requireAdmin, (req, res) => {
  const team = String(req.params.team || "").toUpperCase();
  const pin = typeof req.body?.pin === "string" ? req.body.pin.trim() : "";
  if (!TEAM_SET.has(team)) {
    return res.status(400).json({ error: "Invalid team" });
  }
  if (!pinOk(pin)) {
    return res.status(400).json({ error: "A PIN is 2 to 12 letters or numbers" });
  }
  auth.pins[team] = pin;
  atomicWriteJson(AUTH_FILE, auth);
  res.json({ pins: publicPins() });
});

app.put("/api/admin/pins", requireAdmin, (req, res) => {
  const incoming = req.body?.pins;
  if (!incoming || typeof incoming !== "object") {
    return res.status(400).json({ error: "Invalid pins object" });
  }
  let changed = false;
  for (const [k, v] of Object.entries(incoming)) {
    if (TEAM_SET.has(k) && pinOk(v)) {
      auth.pins[k] = v;
      changed = true;
    }
  }
  if (changed) atomicWriteJson(AUTH_FILE, auth);
  res.json({ pins: publicPins() });
});

app.use((req, res) => {
  res.status(404).send("Not found");
});

function getLanUrls(port) {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    if (!list) continue;
    for (const info of list) {
      if (info.family === "IPv4" && !info.internal) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

const server = app.listen(PORT, HOST, () => {
  console.log("");
  console.log("STPL Mega Auction server is live!");
  console.log(`  This computer:   http://localhost:${PORT}`);
  for (const url of getLanUrls(PORT)) {
    console.log(`  Same Wi-Fi/LAN:  ${url}`);
  }
  console.log(`  Data directory:  ${DATA_DIR}`);
  if (ENV_ADMIN_PASSWORD) {
    console.log("  Admin password:  configured via ADMIN_PASSWORD env var");
  } else if (readJson(AUTH_FILE)?.adminHash) {
    console.log("  Admin password:  loaded from data/auth.json");
  } else {
    console.log("  Admin password:  default password active (override via ADMIN_PASSWORD env var)");
  }
  console.log("");
});

wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => {
    ws.isAlive = true;
  });
  ws.on("error", () => {});
  try {
    ws.send(JSON.stringify({ type: "state", state }));
  } catch {}
});

const wsPingInterval = setInterval(() => {
  if (!wss) return;
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      try {
        ws.terminate();
      } catch {}
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {}
  }
}, 20000);
wsPingInterval.unref();

function shutdown() {
  clearInterval(wsPingInterval);
  for (const res of sseClients) {
    try {
      res.end();
    } catch {}
  }
  sseClients.clear();
  if (wss) {
    for (const ws of wss.clients) {
      try {
        ws.close();
      } catch {}
    }
    try {
      wss.close();
    } catch {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
