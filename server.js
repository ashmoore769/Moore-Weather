require("dotenv").config();

const express = require("express");
const cors = require("cors");
const path = require("path");
const net = require("net");
const http = require("http");
const https = require("https");
const crypto = require("crypto");
const winston = require("winston");

const WEATHER_STATION_HOST =
  process.env.WEATHER_STATION_HOST || "myweather.ddns.net";

const WEATHER_STATION_PORT =
  Number(process.env.WEATHER_STATION_PORT) || 8899;

const PORT = process.env.PORT || 10000;

const SKYCAM_ORIGIN_BASE_URL =
  process.env.SKYCAM_ORIGIN_BASE_URL || "http://149.28.187.169";
const SKYCAM_ORIGIN_TOKEN = process.env.SKYCAM_ORIGIN_TOKEN || "";
const SKYCAM_ORIGIN_CA_CERT_B64 =
  process.env.SKYCAM_ORIGIN_CA_CERT_B64 || "";
const SKYCAM_HISTORY_CACHE_TTL_MS = Math.max(5000,
  Number(process.env.SKYCAM_HISTORY_CACHE_TTL_MS) || 10000
);
const SKYCAM_ORIGIN_TIMEOUT_MS = Math.max(3000,
  Number(process.env.SKYCAM_ORIGIN_TIMEOUT_MS) || 10000
);
const SKYCAM_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const SKYCAM_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const SKYCAM_MAX_HISTORY_IMAGES = 1000;

let SKYCAM_ORIGIN_URL;
try {
  SKYCAM_ORIGIN_URL = new URL(SKYCAM_ORIGIN_BASE_URL);
} catch (error) {
  throw new Error("SKYCAM_ORIGIN_BASE_URL is not a valid URL.");
}

if (!["http:", "https:"].includes(SKYCAM_ORIGIN_URL.protocol)) {
  throw new Error("SKYCAM_ORIGIN_BASE_URL must use http:// or https://.");
}

const IS_RENDER = process.env.RENDER === "true";
if (IS_RENDER && SKYCAM_ORIGIN_URL.protocol !== "https:") {
  throw new Error(
    "Render must use an HTTPS SkyCam origin. Set SKYCAM_ORIGIN_BASE_URL to the protected Vultr HTTPS endpoint."
  );
}
if (IS_RENDER && SKYCAM_ORIGIN_TOKEN.length < 32) {
  throw new Error(
    "SKYCAM_ORIGIN_TOKEN is missing or too short. Run the Vultr origin installer first and save its generated token in Render."
  );
}

let skycamOriginCa = null;
if (SKYCAM_ORIGIN_CA_CERT_B64) {
  try {
    skycamOriginCa = Buffer.from(SKYCAM_ORIGIN_CA_CERT_B64, "base64").toString("utf8");
  } catch (error) {
    throw new Error("SKYCAM_ORIGIN_CA_CERT_B64 could not be decoded.");
  }

  if (!skycamOriginCa.includes("BEGIN CERTIFICATE")) {
    throw new Error("SKYCAM_ORIGIN_CA_CERT_B64 did not decode to a PEM certificate.");
  }
}

if (SKYCAM_ORIGIN_URL.protocol === "https:" && !skycamOriginCa) {
  throw new Error(
    "SKYCAM_ORIGIN_CA_CERT_B64 is required for the self-signed HTTPS SkyCam origin."
  );
}

const skycamHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
const skycamHttpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 8,
  ca: skycamOriginCa || undefined,
  rejectUnauthorized: true,
});

// Queensland / Brisbane is UTC+10 year-round (no daylight saving).
const BRISBANE_OFFSET_MS = 10 * 60 * 60 * 1000;
const DAILY_FETCH_HOUR = 9;
const DAILY_FETCH_MINUTE = 10;

// Logger setup
const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(
      ({ timestamp, level, message }) =>
        `${timestamp} [${level}]: ${message}`
    )
  ),
  transports: [
    new winston.transports.Console(),
    new winston.transports.File({
      filename: "weather.log",
      maxsize: 5 * 1024 * 1024,
      maxFiles: 3,
    }),
  ],
});

const app = express();
let stationTerminal = null;
app.set("trust proxy", 1);
app.use(cors());
app.use(express.urlencoded({ extended: false, limit: "2kb", inflate: false }));

/* =========================================================
   SHARED-PASSWORD AUTHENTICATION

   The password hash and cookie signing secret live ONLY in Render
   environment variables. No password is embedded in HTML or source.
   ========================================================= */

const AUTH_COOKIE_NAME = "moore_auth";
const AUTH_VERSION = process.env.MOORE_AUTH_VERSION || "1";
const configuredAuthMaxAgeDays = Number(process.env.MOORE_AUTH_MAX_AGE_DAYS);
// This portal deliberately uses a remembered-device login. Treat an old
// one-day environment value as stale configuration rather than unexpectedly
// signing every user out overnight. Explicit lifetimes of 30–3650 days remain
// configurable; otherwise the secure default is two years.
const AUTH_MAX_AGE_DAYS =
  Number.isFinite(configuredAuthMaxAgeDays) && configuredAuthMaxAgeDays >= 30
    ? Math.min(3650, configuredAuthMaxAgeDays)
    : 730;
if (Number.isFinite(configuredAuthMaxAgeDays) && configuredAuthMaxAgeDays < 30) {
  logger.warn(
    `[AUTH] Ignoring short MOORE_AUTH_MAX_AGE_DAYS=${configuredAuthMaxAgeDays}; using ${AUTH_MAX_AGE_DAYS} days`
  );
}
const AUTH_MAX_AGE_MS = AUTH_MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
const AUTH_REFRESH_AFTER_MS = Math.min(
  AUTH_MAX_AGE_MS / 4,
  30 * 24 * 60 * 60 * 1000
);
const AUTH_PASSWORD_HASH = process.env.MOORE_AUTH_PASSWORD_HASH || "";
const AUTH_COOKIE_SECRET = process.env.MOORE_AUTH_COOKIE_SECRET || "";
const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const AUTH_LOCKOUT_MS = 30 * 60 * 1000;
const AUTH_MAX_FAILURES = 8;

function parsePasswordHash(value) {
  const parts = String(value).split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return null;

  try {
    const salt = Buffer.from(parts[1], "base64url");
    const hash = Buffer.from(parts[2], "base64url");

    if (salt.length < 16 || hash.length < 32) return null;
    return { salt, hash };
  } catch (error) {
    return null;
  }
}

const AUTH_PASSWORD_CONFIG = parsePasswordHash(AUTH_PASSWORD_HASH);

if (!AUTH_PASSWORD_CONFIG) {
  throw new Error(
    "MOORE_AUTH_PASSWORD_HASH is missing or invalid. Run tools/generate-auth-env.js and save the generated value in Render before deploying."
  );
}

if (AUTH_COOKIE_SECRET.length < 32) {
  throw new Error(
    "MOORE_AUTH_COOKIE_SECRET is missing or too short. Run tools/generate-auth-env.js and save the generated value in Render before deploying."
  );
}

function verifySharedPassword(password) {
  if (typeof password !== "string" || password.length === 0 || password.length > 256) {
    return false;
  }

  try {
    const derived = crypto.scryptSync(
      password,
      AUTH_PASSWORD_CONFIG.salt,
      AUTH_PASSWORD_CONFIG.hash.length
    );

    return crypto.timingSafeEqual(derived, AUTH_PASSWORD_CONFIG.hash);
  } catch (error) {
    return false;
  }
}

function signAuthBody(body) {
  return crypto
    .createHmac("sha256", AUTH_COOKIE_SECRET)
    .update(body)
    .digest("base64url");
}

function createAuthToken(now = Date.now()) {
  const payload = {
    v: AUTH_VERSION,
    iat: now,
    exp: now + AUTH_MAX_AGE_MS,
  };

  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${body}.${signAuthBody(body)}`;
}

function verifyAuthToken(token) {
  if (typeof token !== "string" || token.length > 2048) return null;

  const separator = token.lastIndexOf(".");
  if (separator <= 0 || separator === token.length - 1) return null;

  const body = token.slice(0, separator);
  const suppliedSignature = token.slice(separator + 1);
  const expectedSignature = signAuthBody(body);

  let supplied;
  let expected;

  try {
    supplied = Buffer.from(suppliedSignature, "base64url");
    expected = Buffer.from(expectedSignature, "base64url");
  } catch (error) {
    return null;
  }

  if (supplied.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(supplied, expected)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));

    if (!payload || payload.v !== AUTH_VERSION) return null;
    if (!Number.isFinite(payload.iat) || !Number.isFinite(payload.exp)) return null;
    if (payload.iat > Date.now() + 5 * 60 * 1000) return null;
    if (payload.exp <= Date.now()) return null;
    if (payload.exp - payload.iat > AUTH_MAX_AGE_MS + 60 * 1000) return null;

    return payload;
  } catch (error) {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const cookies = Object.create(null);

  for (const pair of header.split(";")) {
    const index = pair.indexOf("=");
    if (index <= 0) continue;

    const name = pair.slice(0, index).trim();
    const value = pair.slice(index + 1).trim();
    if (name) cookies[name] = value;
  }

  return cookies;
}

function authCookieOptions(maxAge = AUTH_MAX_AGE_MS, now = Date.now()) {
  return {
    httpOnly: true,
    secure: process.env.RENDER === "true" || process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge,
    expires: new Date(now + maxAge),
  };
}

function setAuthCookie(res) {
  const now = Date.now();
  res.cookie(
    AUTH_COOKIE_NAME,
    createAuthToken(now),
    authCookieOptions(AUTH_MAX_AGE_MS, now)
  );
}

function clearAuthCookie(res) {
  const options = authCookieOptions();
  delete options.maxAge;
  delete options.expires;
  res.clearCookie(AUTH_COOKIE_NAME, options);
}

function authenticatedPayload(req) {
  const cookies = parseCookies(req);
  return verifyAuthToken(cookies[AUTH_COOKIE_NAME]);
}

function safeReturnPath(value) {
  if (typeof value !== "string") return "/";
  if (!value.startsWith("/") || value.startsWith("//")) return "/";
  if (value.startsWith("/login") || value.startsWith("/logout")) return "/";
  if (value.includes("\\") || /[\r\n]/.test(value)) return "/";
  return value;
}

function isHtmlNavigation(req) {
  if (req.method !== "GET") return false;
  const accept = req.get("accept") || "";
  return accept.includes("text/html");
}

const authFailures = new Map();

function clientKey(req) {
  return String(req.ip || req.socket.remoteAddress || "unknown");
}

function sweepAuthFailures(now = Date.now()) {
  if (authFailures.size < 100) return;

  for (const [key, state] of authFailures) {
    const staleAfter = Math.max(state.windowStartedAt + AUTH_FAILURE_WINDOW_MS, state.lockedUntil || 0);
    if (staleAfter < now) authFailures.delete(key);
  }
}

function loginIsLocked(req, now = Date.now()) {
  const state = authFailures.get(clientKey(req));
  return Boolean(state && state.lockedUntil && state.lockedUntil > now);
}

function recordLoginFailure(req, now = Date.now()) {
  const key = clientKey(req);
  let state = authFailures.get(key);

  if (!state || now - state.windowStartedAt > AUTH_FAILURE_WINDOW_MS) {
    state = { count: 0, windowStartedAt: now, lockedUntil: 0 };
  }

  state.count += 1;

  if (state.count >= AUTH_MAX_FAILURES) {
    state.lockedUntil = now + AUTH_LOCKOUT_MS;
  }

  authFailures.set(key, state);
  sweepAuthFailures(now);
  return state;
}

function clearLoginFailures(req) {
  authFailures.delete(clientKey(req));
}

// Search engines should not index this private portal, even if they discover it.
app.use((req, res, next) => {
  res.set("X-Robots-Tag", "noindex, nofollow, noarchive");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Frame-Options", "DENY");
  res.set("X-Content-Type-Options", "nosniff");
  next();
});

app.get("/robots.txt", (req, res) => {
  res.type("text/plain");
  res.set("Cache-Control", "public, max-age=86400");
  res.send("User-agent: *\nDisallow: /\n");
});

// Public branding metadata lets browsers install the portal before/after the
// authenticated application shell without exposing readings or SkyCam data.
const PUBLIC_APP_ASSETS = new Map([
  ["/Weather_Station_App.png", "Weather_Station_App.png"],
  ["/moore-weather-touch-icon.png", "moore-weather-touch-icon.png"],
  ["/apple-touch-icon.png", "apple-touch-icon.png"],
  ["/icon-192.png", "icon-192.png"],
  ["/icon-512.png", "icon-512.png"],
  ["/favicon.png", "favicon.png"],
  ["/favicon.ico", "favicon.png"],
  ["/site.webmanifest", "site.webmanifest"],
  ["/moore-weather-logo-v2.png", "moore-weather-logo-v2.png"],
  ["/moore-weather-icon-192-v2.png", "moore-weather-icon-192-v2.png"],
  ["/moore-weather-icon-512-v2.png", "moore-weather-icon-512-v2.png"],
  ["/moore-weather-touch-v2.png", "moore-weather-touch-v2.png"],
  ["/moore-weather-favicon-v2.png", "moore-weather-favicon-v2.png"],
  ["/moore-weather-favicon-v3.svg", "moore-weather-favicon-v3.svg"],
  ["/theme.js", "theme.js"],
  ["/theme-palette.css", "theme-palette.css"],
  ["/analytics.js", "analytics.js"],
  ["/station-shell.css", "station-shell.css"],
  ["/dashboard.css", "dashboard.css"],
  ["/login.css", "login.css"],
  ["/login.js", "login.js"],
  ["/help.html", "help.html"],
  ["/install-help.css", "install-help.css"],
  ["/install-help.js", "install-help.js"],
  ["/sw.js", "sw.js"],
]);

for (const [route, filename] of PUBLIC_APP_ASSETS) {
  app.get(route, (req, res) => {
    res.set("Cache-Control", ["sw.js", "site.webmanifest", "help.html"].includes(filename) ? "no-cache" : "public, max-age=86400");
    res.sendFile(path.join(__dirname, "public", filename));
  });
}

const accessRequests = require('./lib/access-requests').createAccessRequests({ env: process.env, logger });
accessRequests.mount(app);
accessRequests.start();

app.get("/login", (req, res) => {
  const nextPath = safeReturnPath(req.query.next);

  if (authenticatedPayload(req)) {
    return res.redirect(302, nextPath);
  }

  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "public", "login.html"));
});

app.post("/login", (req, res) => {
  const nextPath = safeReturnPath(req.body.next);

  if (loginIsLocked(req)) {
    return res.redirect(
      303,
      `/login?error=locked&next=${encodeURIComponent(nextPath)}`
    );
  }

  if (!verifySharedPassword(req.body.password)) {
    const state = recordLoginFailure(req);
    const errorCode = state.lockedUntil > Date.now() ? "locked" : "invalid";

    return res.redirect(
      303,
      `/login?error=${errorCode}&next=${encodeURIComponent(nextPath)}`
    );
  }

  clearLoginFailures(req);
  setAuthCookie(res);
  logger.info("[AUTH] Device authorised");
  res.redirect(303, nextPath);
});

function handleLogout(req, res) {
  stationTerminal?.revoke(req, res);
  clearAuthCookie(res);
  res.set("Cache-Control", "no-store");
  res.redirect(req.method === "POST" ? 303 : 302, "/login?loggedOut=1");
}

app.get("/logout", handleLogout);
app.post("/logout", handleLogout);

// Public operational endpoints contain no weather readings or private state.
// The backup endpoints have their own strict GitHub workflow identity check;
// they can export authenticated ciphertext only, never database plaintext.
app.get('/healthz', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ status: 'ok', version: require('./package.json').version, commit: process.env.RENDER_GIT_COMMIT || null });
});
app.get('/health/monitor', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const status = systemHealth.snapshot().status;
  res.status(status === 'degraded' ? 503 : 200).json({ status: status === 'starting' ? 'ok' : status });
});
require('./lib/backup-auth').mountBackupRoutes(app, { getScheduler: () => databaseBackups, logger });
// The Pi can submit only solar measurements using its separate machine token.
// Browser reads below still require the existing private portal login.
require('./lib/solar-service').mountSolarIngest(app, { env: process.env, getService: () => solarService });
require('./lib/yard-power').mountYardPowerIngest(app, { env: process.env, getService: () => yardPowerService });

app.use((req, res, next) => {
  const payload = authenticatedPayload(req);

  if (!payload) {
    clearAuthCookie(res);
    res.set("Cache-Control", "no-store");

    if (isHtmlNavigation(req)) {
      const nextPath = safeReturnPath(req.originalUrl || req.url || "/");
      return res.redirect(302, `/login?next=${encodeURIComponent(nextPath)}`);
    }

    return res.status(401).send("Authentication required.");
  }

  // Long-lived cookie with sliding renewal. Also upgrade any still-valid token
  // issued under the former one-day configuration as soon as that device next
  // uses the portal, so active users do not have to wait for it to expire.
  const issuedLifetime = payload.exp - payload.iat;
  const hasLegacyShortLifetime = issuedLifetime < AUTH_MAX_AGE_MS - 60 * 1000;
  if (hasLegacyShortLifetime || Date.now() - payload.iat >= AUTH_REFRESH_AFTER_MS) {
    setAuthCookie(res);
  }

  req.mooreAuth = payload;
  next();
});

// Static application files are intentionally mounted AFTER authentication.
// This protects index.html, daily.html, station branding and every other asset.
app.use(express.static(path.join(__dirname, "public")));

// Free public forecasts and radar remain inside the existing password wall.
require('./lib/forecast-service').createForecastService({ logger }).mount(app);

let cachedWeatherData = null;
let cachedDailyData = null;
let lastPollTime = null;
let lastDailyPollTime = null;
let dailyRefreshInFlight = null;
let dailyStationRequestInFlight = null;

// Optional SQL persistence shares the existing polling owner and adds no logger
// connections. Blank WEATHER_DB_PATH leaves production behaviour unchanged.
const persistence = require('./lib/weather-persistence').createPersistence(process.env, logger);
const solarService = require('./lib/solar-service').createSolarService({ env: process.env,
  isReady: () => persistence.status().ready, logger });
require('./lib/solar-service').mountSolarRead(app, { getService: () => solarService });
const yardPowerService = require('./lib/yard-power').createYardPowerService({ env: process.env,
  isReady: () => persistence.status().ready, logger });
require('./lib/yard-power').mountYardPowerRead(app, { getService: () => yardPowerService });
const historyApi = require('./lib/weather-history-api').createHistoryApi({
  filename: process.env.WEATHER_DB_PATH,
  isReady: () => persistence.status().ready,
  logger
});
app.get('/api/trends', historyApi.handler(true));
app.get('/api/history', historyApi.handler());
const waterService = require('./lib/water-service').createWaterService({ env: process.env,
  isReady: () => persistence.status().ready, logger });
app.get('/api/water', async (_req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try { res.json({ ...await historyApi.query({ waterStatus: true, minute: Math.floor(Date.now() / 60000) }), collector: waterService.status() }); }
  catch (error) { logger.warn('[WATER] ' + error.message); res.status(503).json({ error: 'Water readings are temporarily unavailable.' }); }
});
const restoredCurrent = persistence.latest('r3');
const restoredDaily = persistence.latest('mem1');
if (restoredCurrent) {
  cachedWeatherData = restoredCurrent.raw_line.trim();
  lastPollTime = new Date(restoredCurrent.observed_at);
}
if (restoredDaily) {
  cachedDailyData = restoredDaily.raw_line.trim();
  lastDailyPollTime = new Date(restoredDaily.observed_at);
}

const { observationTime, mountAlerts } = require('./lib/station-alerts');
const stationAlerts = mountAlerts(app, {
  env:process.env,logger,getObservation:()=>observationTime(cachedWeatherData),
  getSolarObservation:()=>solarService.alertSnapshot(),
  getHistoryObservation:()=>persistence.historyStatus(),
  getBridgeObservation:()=>{
    const water=waterService.status();
    return water.enabled && water.ready ?
      historyApi.query({bridgeStatus:true,minute:Math.floor(Date.now()/60000)}) : null;
  }
});

// All commands share one physical UART/RS232 path through the EW10.
// Serialize CURRENT and DAILY transactions so replies can never cross between
// separate TCP clients.
let stationTransactionTail = Promise.resolve();
let stationTransactionActive = null;
let stationQueueClosing = false;

function runStationTransaction(label, task) {
  if (stationQueueClosing) return Promise.reject(new Error('Station service is shutting down'));
  const run = stationTransactionTail.then(async () => {
    if (stationQueueClosing) throw new Error('Station service is shutting down');
    stationTransactionActive = label;
    logger.info(`[STATION] Starting ${label}`);

    try {
      return await task();
    } finally {
      logger.info(`[STATION] Finished ${label}`);
      stationTransactionActive = null;
    }
  });

  // Keep the queue usable even if a transaction throws. The caller still gets
  // the original rejection from `run`; only the queue tail is recovered.
  stationTransactionTail = run.catch((err) => {
    logger.error(`[STATION] ${label} failed: ${err.message}`);
  });

  return run;
}

const historyCollector = require('./lib/weather-history-collector').createHistoryCollector({
  enabled: process.env.WEATHER_HISTORY_ENABLED === 'true', persistence,
  runTransaction: runStationTransaction, host: WEATHER_STATION_HOST, port: WEATHER_STATION_PORT, logger
});
// Enabled by default only on the deployed service. Local runs must opt in to
// hardware clock writes explicitly; TIME/SETTIME share the same UART queue.
const stationClock = require('./lib/station-clock').createStationClock({
  enabled: process.env.WEATHER_CLOCK_SYNC_ENABLED === 'true' ||
    (IS_RENDER && process.env.WEATHER_CLOCK_SYNC_ENABLED !== 'false'),
  host: WEATHER_STATION_HOST, port: WEATHER_STATION_PORT, runTransaction: runStationTransaction, logger,
  recordCorrection: correction => persistence.recordClockCorrection(correction),
  verifyCorrection: (id, at) => persistence.verifyClockCorrection(id, at),
  pendingCorrections: () => persistence.pendingClockCorrections()
});
stationTerminal = require('./lib/station-terminal').createStationTerminal({
  env: process.env, host: WEATHER_STATION_HOST, port: WEATHER_STATION_PORT,
  runTransaction: runStationTransaction, logger
});
stationTerminal.mount(app);
logger.info('[TERMINAL] ' + (stationTerminal.status().enabled ? 'Separate password protection enabled' : 'Disabled; no valid password hash configured'));
const databaseBackups = require('./lib/database-backups').createBackupScheduler(process.env, persistence, logger);
const weatherRetention = require('./lib/weather-retention').createWeatherRetention(process.env, {
  isReady: () => persistence.status().ready,
  canPrune: () => databaseBackups.status().retentionCheckpointVerified,
  logger
});
const systemHealth = require('./lib/system-health').createSystemHealth({ env: process.env, persistence,
  backups: databaseBackups, retention: weatherRetention, clock: stationClock, getObservation: () => observationTime(cachedWeatherData) });
app.get('/api/system-health', (_req, res) => {
  res.set('Cache-Control', 'private, no-store');
  res.json(systemHealth.snapshot());
});

let skycamManifestCache = null;
let skycamManifestFetchedAt = 0;
let skycamManifestInFlight = null;

/* =========================================================
   BRISBANE DATE HELPERS
   ========================================================= */

function getBrisbaneDateParts(date = new Date()) {
  const shifted = new Date(date.getTime() + BRISBANE_OFFSET_MS);

  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
  };
}

function formatYmdSlash(year, month, day) {
  return `${String(year).padStart(4, "0")}/${String(month).padStart(2, "0")}/${String(day).padStart(2, "0")}`;
}

function getExpectedSummaryDate(date = new Date()) {
  // The page displays the daily summary as the PREVIOUS Brisbane calendar day.
  const now = getBrisbaneDateParts(date);
  const todayAtMidnightUtc = Date.UTC(now.year, now.month - 1, now.day);
  const yesterday = new Date(todayAtMidnightUtc - 24 * 60 * 60 * 1000);

  return formatYmdSlash(
    yesterday.getUTCFullYear(),
    yesterday.getUTCMonth() + 1,
    yesterday.getUTCDate()
  );
}

function getDisplayedSummaryDateFromDailyData(data) {
  if (!data) return null;

  const rawDate = String(data).split(",", 1)[0].trim();
  const match = rawDate.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);

  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // IMPORTANT:
  // daily.html subtracts one day from the first CSV date field before
  // displaying "Daily Summary for". Mirror that exact convention here.
  const displayed = new Date(Date.UTC(year, month - 1, day) - 24 * 60 * 60 * 1000);

  return formatYmdSlash(
    displayed.getUTCFullYear(),
    displayed.getUTCMonth() + 1,
    displayed.getUTCDate()
  );
}

function isDailyDataCurrent(data, date = new Date()) {
  const displayedDate = getDisplayedSummaryDateFromDailyData(data);
  const expectedDate = getExpectedSummaryDate(date);

  return Boolean(displayedDate && displayedDate === expectedDate);
}

function isPastDailyCutoff(date = new Date()) {
  const now = getBrisbaneDateParts(date);
  const currentMinutes = now.hour * 60 + now.minute;
  const cutoffMinutes = DAILY_FETCH_HOUR * 60 + DAILY_FETCH_MINUTE;

  return currentMinutes >= cutoffMinutes;
}

function getDelayUntilNextDailyFetch(date = new Date()) {
  const nowUtcMs = date.getTime();
  const brisbaneNow = getBrisbaneDateParts(date);

  let targetUtcMs =
    Date.UTC(
      brisbaneNow.year,
      brisbaneNow.month - 1,
      brisbaneNow.day,
      DAILY_FETCH_HOUR,
      DAILY_FETCH_MINUTE,
      0,
      0
    ) - BRISBANE_OFFSET_MS;

  if (targetUtcMs <= nowUtcMs) {
    targetUtcMs += 24 * 60 * 60 * 1000;
  }

  return targetUtcMs - nowUtcMs;
}

function dailyCacheStatus() {
  return {
    available: Boolean(cachedDailyData),
    current: isDailyDataCurrent(cachedDailyData),
    displayedDate: getDisplayedSummaryDateFromDailyData(cachedDailyData),
    expectedDate: getExpectedSummaryDate(),
  };
}

/* =========================================================
   CURRENT WEATHER (r3)
   ========================================================= */

const STATION_SOCKET_DEADLINE_MS = 15000;
const STATION_SOCKET_MAX_BYTES = 16 * 1024;
let currentWeatherRequestInFlight = null;

function runCurrentWeatherAttempt(attempt = 1, maxAttempts = 3) {
  return new Promise((resolve) => {
    const client = new net.Socket();
    let receivedData = "";
    let receivedBytes = 0;
    let finished = false;
    let deadline;

    const complete = (success) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      client.setTimeout(0);
      client.destroy();
      resolve(success);
    };

    // The EW10 can leave TCP open after a complete logger reply. Preserve the
    // raw observation before validating its timestamp, so invalid/future rows
    // are still quarantined when persistence is enabled.
    const cacheReceivedDataIfValid = () => {
      if (finished || !receivedData) return false;

      const lines = receivedData.split(/[\r\n]+/)
        .map(line => line.trim().replace(/^>\s*/, ''))
        .filter(line => line && !/^r3$/i.test(line) && !/^\\?END(?: OF DATA)?$/i.test(line));
      if (lines.length !== 1) return false;
      const cleaned = lines[0].replace(/,?\s*\\?END(?: OF DATA)?$/i, '').trim();

      const fields = cleaned.split(",");
      // Preserve the known legacy/current shapes, but reject a concatenated
      // reply or another memory bank. A delayed terminal or retry response
      // must not be displayed as a plausible set of current sensor values.
      if (![31, 32].includes(fields.length) || /[\r\n]/.test(cleaned)) return false;

      persistence.record('r3', cleaned);
      const observedAt = observationTime(cleaned);
      if (!Number.isFinite(observedAt) || observedAt > Date.now() + 90000) {
        logger.warn(`[CURRENT] Invalid or future observation timestamp; cache preserved (attempt ${attempt}/${maxAttempts})`);
        complete(false);
        return false;
      }

      cachedWeatherData = cleaned;
      lastPollTime = new Date();
      logger.info(`[CURRENT] Weather data cached (${fields.length} fields); observed ${new Date(observedAt).toISOString()}`);
      complete(true);
      return true;
    };

    // Inactivity alone is insufficient: a trickling peer can otherwise keep
    // the shared station queue occupied indefinitely.
    deadline = setTimeout(() => {
      if (finished || cacheReceivedDataIfValid() || finished) return;
      logger.warn(`[CURRENT] Transaction deadline exceeded (attempt ${attempt}/${maxAttempts})`);
      complete(false);
    }, STATION_SOCKET_DEADLINE_MS);
    client.setTimeout(5000);

    client.on("data", (data) => {
      if (finished) return;
      receivedBytes += Buffer.byteLength(data);
      if (receivedBytes > STATION_SOCKET_MAX_BYTES) {
        logger.warn(`[CURRENT] Response exceeded ${STATION_SOCKET_MAX_BYTES} bytes; cache preserved`);
        complete(false);
        return;
      }
      receivedData += data.toString();
      if (/\\?END\b/i.test(receivedData) && !cacheReceivedDataIfValid() && !finished) {
        logger.warn(`[CURRENT] Invalid r3 response (attempt ${attempt}/${maxAttempts}); response rejected`);
        complete(false);
      }
    });

    client.on("close", () => {
      if (finished || cacheReceivedDataIfValid() || finished) return;
      logger.warn(`[CURRENT] Invalid r3 response (attempt ${attempt}/${maxAttempts}); response rejected`);
      complete(false);
    });

    client.on("error", (err) => {
      if (finished || cacheReceivedDataIfValid() || finished) return;
      logger.warn(`[CURRENT] Socket error: ${err.message} (attempt ${attempt}/${maxAttempts})`);
      complete(false);
    });

    client.on("timeout", () => {
      if (finished || cacheReceivedDataIfValid() || finished) return;
      logger.warn(`[CURRENT] Socket timeout (attempt ${attempt}/${maxAttempts})`);
      complete(false);
    });

    try {
      client.connect(WEATHER_STATION_PORT, WEATHER_STATION_HOST, () => {
        if (finished) return;
        logger.info(`[CURRENT] Connected for r3 (attempt ${attempt}/${maxAttempts})`);
        client.write("r3\r\n");
      });
    } catch (err) {
      logger.warn(`[CURRENT] Connection failed: ${err.message} (attempt ${attempt}/${maxAttempts})`);
      complete(false);
    }
  });
}

function updateWeatherData(attempt = 1, maxAttempts = 3) {
  // Coalesce the entire chain, including queue waits and retry delays. A new
  // minute tick must not add another chain behind a stalled station request.
  if (currentWeatherRequestInFlight) return currentWeatherRequestInFlight;
  const request = (async () => {
    for (let next = attempt; next <= maxAttempts; next++) {
      const success = await runStationTransaction(
        `CURRENT r3 attempt ${next}/${maxAttempts}`,
        () => runCurrentWeatherAttempt(next, maxAttempts)
      );
      if (success || next >= maxAttempts) return success;
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return false;
  })();
  const shared = request.catch(error => {
    // Timer-driven polls have no caller to consume a rejection. In particular,
    // a queued poll cancelled during shutdown must not interrupt terminal drain.
    if (!stationQueueClosing) logger.warn('[CURRENT] Poll could not complete: ' + error.message);
    return false;
  }).finally(() => {
    if (currentWeatherRequestInFlight === shared) currentWeatherRequestInFlight = null;
  });
  currentWeatherRequestInFlight = shared;
  return shared;
}

/* =========================================================
   DAILY SUMMARY - ONE STATION REQUEST

   This function is the ONLY place that sends MEM 1 LAST.
   Callers must perform the cache/date safety check first.
   ========================================================= */

function fetchDailyDataOnce() {
  // A scheduled refresh, page load and Force Update share one queued request.
  if (dailyStationRequestInFlight) {
    logger.info("[DAILY] Joining existing MEM 1 LAST request");
    return dailyStationRequestInFlight;
  }

  const request = runStationTransaction("DAILY MEM 1 LAST", () => new Promise(resolve => {
    const client = new net.Socket();
    let receivedData = "";
    let receivedBytes = 0;
    let finished = false;
    let deadline;

    const finish = (value) => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      client.setTimeout(0);
      client.destroy();
      resolve(value);
    };

    // Every completion path uses this validator, including a socket that
    // closes without END. No fallback may bypass timestamp validation.
    const acceptReceivedDailyDataIfValid = () => {
      if (finished || !receivedData) return false;
      const dataLine = receivedData.split(/\r?\n/).find(line => /^\d{4}\/\d{2}\/\d{2}/.test(line));
      if (!dataLine) return false;
      const cleaned = dataLine.trim().replace(/,?\s*\\?END.*$/i, "");
      const fields = cleaned.split(",");
      if (fields.length !== 43) return false;

      persistence.record('mem1', cleaned);
      const observedAt = observationTime(cleaned);
      if (!Number.isFinite(observedAt) || observedAt > Date.now() + 90000 || fields[1] !== '09:00:00') {
        logger.warn('[DAILY] Invalid or future daily observation timestamp; cache preserved');
        finish("");
        return false;
      }

      cachedDailyData = cleaned;
      lastDailyPollTime = new Date();
      const status = dailyCacheStatus();
      logger.info(`[DAILY] Valid summary cached; displayed=${status.displayedDate}, expected=${status.expectedDate}, current=${status.current}`);
      finish(cleaned);
      return true;
    };

    deadline = setTimeout(() => {
      if (finished || acceptReceivedDailyDataIfValid() || finished) return;
      logger.warn('[DAILY] Transaction deadline exceeded');
      finish("");
    }, STATION_SOCKET_DEADLINE_MS);
    client.setTimeout(5000);

    client.on("data", (data) => {
      if (finished) return;
      receivedBytes += Buffer.byteLength(data);
      if (receivedBytes > STATION_SOCKET_MAX_BYTES) {
        logger.warn(`[DAILY] Response exceeded ${STATION_SOCKET_MAX_BYTES} bytes; cache preserved`);
        finish("");
        return;
      }
      receivedData += data.toString();
      if (/\\?END\b/i.test(receivedData) && !acceptReceivedDailyDataIfValid() && !finished) {
        logger.warn('[DAILY] Invalid summary response; cache preserved');
        finish("");
      }
    });

    client.on("close", () => {
      if (finished || acceptReceivedDailyDataIfValid() || finished) return;
      logger.warn('[DAILY] No valid daily summary received; cache preserved');
      finish("");
    });

    client.on("error", (err) => {
      if (finished || acceptReceivedDailyDataIfValid() || finished) return;
      logger.warn(`[DAILY] Socket error: ${err.message}`);
      finish("");
    });

    client.on("timeout", () => {
      if (finished || acceptReceivedDailyDataIfValid() || finished) return;
      logger.warn('[DAILY] Socket timeout');
      finish("");
    });

    try {
      client.connect(WEATHER_STATION_PORT, WEATHER_STATION_HOST, () => {
        if (finished) return;
        logger.info('[DAILY] Sending MEM 1 LAST to weather station');
        client.write("MEM 1 LAST\r\n");
      });
    } catch (err) {
      logger.warn(`[DAILY] Connection failed: ${err.message}`);
      finish("");
    }
  }));

  const shared = request.catch(error => {
    // Both scheduled work and Express 4 routes use this helper. Preserve the
    // cache and settle cleanly if shutdown cancels their shared queue entry.
    if (!stationQueueClosing) logger.warn('[DAILY] Poll could not complete: ' + error.message);
    return '';
  }).finally(() => {
    if (dailyStationRequestInFlight === shared) dailyStationRequestInFlight = null;
  });
  dailyStationRequestInFlight = shared;
  return shared;
}

/* =========================================================
   DAILY SUMMARY - SAFE REFRESH INTERLOCK

   Rule:
   If the cached DISPLAYED summary date already equals
   Brisbane TODAY - 1 day, do NOT contact the station.
   ========================================================= */

async function refreshDailyDataIfNeeded() {
  const statusBefore = dailyCacheStatus();

  if (statusBefore.current) {
    logger.info(
      `[DAILY] Safety interlock: summary already current for ${statusBefore.expectedDate}; MEM 1 LAST skipped`
    );

    return cachedDailyData;
  }

  logger.info(
    `[DAILY] Refresh required; cached=${statusBefore.displayedDate || "none"}, expected=${statusBefore.expectedDate}`
  );

  return fetchDailyDataOnce();
}

/* =========================================================
   DAILY SUMMARY - BACKGROUND RETRIES

   Browser requests never wait through this retry chain.
   Each retry re-checks the safety interlock FIRST, so once
   the correct date is cached no more station commands are sent.
   ========================================================= */

async function refreshDailyDataWithRetries(
  maxAttempts = 5,
  delaysMs = [0, 10000, 20000, 30000, 60000]
) {
  if (dailyRefreshInFlight) {
    return dailyRefreshInFlight;
  }

  dailyRefreshInFlight = (async () => {
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        // Safety check before waiting and before every possible station call.
        if (isDailyDataCurrent(cachedDailyData)) {
          const status = dailyCacheStatus();
          logger.info(
            `[DAILY] Background refresh stopped: summary is current for ${status.expectedDate}`
          );
          return cachedDailyData;
        }

        const delay = delaysMs[attempt - 1] || 0;

        if (delay > 0) {
          logger.info(
            `[DAILY] Background retry ${attempt}/${maxAttempts} in ${Math.round(delay / 1000)}s`
          );

          await new Promise((resolve) => setTimeout(resolve, delay));

          // Re-check after the wait: another request may have updated the cache.
          if (isDailyDataCurrent(cachedDailyData)) {
            const status = dailyCacheStatus();
            logger.info(
              `[DAILY] Background retry cancelled: summary became current for ${status.expectedDate}`
            );
            return cachedDailyData;
          }
        }

        logger.info(
          `[DAILY] Background refresh attempt ${attempt}/${maxAttempts}`
        );

        const data = await refreshDailyDataIfNeeded();

        if (data && isDailyDataCurrent(data)) {
          logger.info(
            `[DAILY] Background refresh successful on attempt ${attempt}`
          );
          return data;
        }

        if (data) {
          const got = getDisplayedSummaryDateFromDailyData(data);
          logger.warn(
            `[DAILY] Station returned valid but stale summary date ${got}; expected ${getExpectedSummaryDate()}`
          );
        }
      }

      logger.error(
        `[DAILY] Background refresh exhausted ${maxAttempts} attempts; expected summary date ${getExpectedSummaryDate()}`
      );

      return cachedDailyData || "";
    } finally {
      dailyRefreshInFlight = null;
    }
  })();

  return dailyRefreshInFlight;
}

/* =========================================================
   SKYCAM PERSISTENT ORIGIN

   Vultr is the source of truth for SkyCam history. Render keeps only a
   short-lived JSON manifest cache; JPEGs are fetched on demand and never
   accumulated in process RAM. A Render restart therefore does not erase
   history.
   ========================================================= */

function skyCamOriginTarget(relativePath) {
  const pathValue = String(relativePath || "");
  if (!pathValue.startsWith("/")) {
    throw new Error("SkyCam origin paths must begin with '/'.");
  }
  return new URL(pathValue, SKYCAM_ORIGIN_URL.origin);
}

function fetchSkyCamOriginBuffer(relativePath, maxBytes) {
  const target = skyCamOriginTarget(relativePath);
  return require('./lib/skycam-client').fetchOriginBuffer(target, {
    token: SKYCAM_ORIGIN_TOKEN,
    agent: target.protocol === 'https:' ? skycamHttpsAgent : skycamHttpAgent,
    timeoutMs: SKYCAM_ORIGIN_TIMEOUT_MS,
    maxBytes,
  });
}

async function fetchSkyCamOriginImage(relativePath) {
  const result = await fetchSkyCamOriginBuffer(relativePath, SKYCAM_MAX_IMAGE_BYTES);
  require('./lib/skycam-client').assertJpegBuffer(result.buffer);
  return result;
}

function skyCamArchivePathFromId(id) {
  const match = String(id || "").match(/^SkyCam_00_(\d{4})(\d{2})(\d{2})(\d{6})$/);
  if (!match) return null;
  return `/archive/${match[1]}/${match[2]}/${match[3]}/${id}.jpg`;
}

function normalizeSkyCamManifest(payload) {
  if (!payload || !Array.isArray(payload.images)) {
    throw new Error("SkyCam history manifest did not contain an images array");
  }

  const images = [];
  const seen = new Set();

  for (const raw of payload.images) {
    if (!raw || typeof raw !== "object") continue;
    const id = String(raw.id || "");
    if (!skyCamArchivePathFromId(id) || seen.has(id)) continue;

    const captured = new Date(raw.capturedAt);
    if (Number.isNaN(captured.getTime())) continue;

    seen.add(id);
    images.push({
      id,
      capturedAt: captured.toISOString(),
      size: Number.isFinite(Number(raw.size)) ? Number(raw.size) : null,
    });
  }

  images.sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
  if (images.length > SKYCAM_MAX_HISTORY_IMAGES) {
    images.splice(0, images.length - SKYCAM_MAX_HISTORY_IMAGES);
  }

  return {
    generatedAt: payload.generatedAt || null,
    maxImages: Math.min(SKYCAM_MAX_HISTORY_IMAGES, Number(payload.maxImages) || SKYCAM_MAX_HISTORY_IMAGES),
    count: images.length,
    latestId: images.length ? images[images.length - 1].id : null,
    images,
  };
}

async function fetchSkyCamManifestFromOrigin() {
  const { buffer } = await fetchSkyCamOriginBuffer(
    "/history.json",
    SKYCAM_MAX_MANIFEST_BYTES
  );

  let parsed;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch (error) {
    throw new Error("SkyCam origin history.json was not valid JSON");
  }

  const manifest = normalizeSkyCamManifest(parsed);
  skycamManifestCache = manifest;
  skycamManifestFetchedAt = Date.now();
  logger.info(`[SKYCAM] Origin manifest refreshed (${manifest.count} images); latest capture ${manifest.images.at(-1)?.capturedAt || 'none'}`);
  return manifest;
}

async function getSkyCamManifest(force = false) {
  const age = Date.now() - skycamManifestFetchedAt;
  if (!force && skycamManifestCache && age < SKYCAM_HISTORY_CACHE_TTL_MS) {
    return skycamManifestCache;
  }

  if (skycamManifestInFlight) return skycamManifestInFlight;

  skycamManifestInFlight = fetchSkyCamManifestFromOrigin()
    .catch((error) => {
      if (skycamManifestCache) {
        logger.warn(`[SKYCAM] Manifest refresh failed; serving stale manifest: ${error.message}`);
        return skycamManifestCache;
      }
      throw error;
    })
    .finally(() => {
      skycamManifestInFlight = null;
    });

  return skycamManifestInFlight;
}

/* =========================================================
   SCHEDULERS
   ========================================================= */

function scheduleNextDailyFetch() {
  const delay = getDelayUntilNextDailyFetch();

  logger.info(
    `[DAILY] Next automatic check in ${Math.round(delay / 1000)}s (09:10 Australia/Brisbane)`
  );

  setTimeout(async () => {
    // This is a CHECK first, not a blind station poll.
    await refreshDailyDataWithRetries();
    scheduleNextDailyFetch();
  }, delay);
}

function schedulePolling() {
  // Queue the startup clock check before the first current reading. Later
  // checks run at 06:05/18:05 Brisbane time, away from the 09:00 daily rollover.
  stationClock.start();
  waterService.start();
  setTimeout(() => databaseBackups.run(), 90000);
  setInterval(() => databaseBackups.run(), 3600000);
  // Maintenance is bounded and runs off the polling thread. Every short delete
  // batch checks that the pre-retention recovery copy is verified and offsite.
  let lastMaintenanceState = '';
  const maintainWeatherHistory = async () => {
    const result = await weatherRetention.run();
    if (!result || result.error || result.busy) return;
    const phase = result.blocked ? 'waiting for verified offsite checkpoint' : result.hasMore ? 'clearing initial backlog' : 'rolling window current';
    if (phase !== lastMaintenanceState || result.deletedRecords || result.deletedSources) {
      logger.info('[RETENTION] ' + phase + '; removed ' + (result.deletedRecords || 0) + ' R3 records this pass; total ' +
        (result.totals?.deletedRecords || 0) + '; cutoff ' + result.cutoff + '; reusable bytes ' + (result.pages?.reusableBytes || 0));
      lastMaintenanceState = phase;
    }
  };
  setTimeout(maintainWeatherHistory, 45000);
  setInterval(maintainWeatherHistory, 60000);
  // Current readings every minute.
  setInterval(updateWeatherData, 60000);
  updateWeatherData();
  // Stagger history reads between current polls; each tick requests one small
  // tail and shares the same serial transaction queue as the current/daily feed.
  if (process.env.WEATHER_HISTORY_ENABLED === 'true') {
    setTimeout(() => {
      historyCollector.tick();
      setInterval(() => historyCollector.tick(), 60000);
    }, 25000);
  }

  // If Render starts/restarts after 09:10 Brisbane time and there is
  // no current daily cache, recover it in the background.
  if (isPastDailyCutoff() && !isDailyDataCurrent(cachedDailyData)) {
    refreshDailyDataWithRetries().catch((err) => {
      logger.error(
        `[DAILY] Startup background refresh error: ${err.message}`
      );
    });
  }

  scheduleNextDailyFetch();
}

/* =========================================================
   ROUTES
   ========================================================= */

const { currentEstimate } = require('./lib/thermal-readings');
app.get("/weather", (req, res) => {
  res.set("Cache-Control", "no-store");

  if (cachedWeatherData) {
    if (process.env.TWL_PROFILE) res.set('X-TWL-Estimate', currentEstimate(cachedWeatherData));
    return res.status(200).send(cachedWeatherData);
  }

  res.status(503).send("Weather data not available yet.");
});

app.get("/daily", async (req, res) => {
  res.set("Cache-Control", "no-store");

  const force = req.query.force === "1";
  const manualForce = force && req.query.manual === "1";
  const status = dailyCacheStatus();

  // The Weather Maestro label is the deliberately hidden maintenance control.
  // It sends exactly one bounded MEM 1 LAST request, even when today's cache is
  // already current. Concurrent taps still join the same serialized request.
  if (manualForce) {
    logger.info("[DAILY] Manual station-label refresh requested");
    const data = await fetchDailyDataOnce();

    if (data) {
      return res.status(200).send(data);
    }

    if (cachedDailyData) {
      return res.status(200).send(cachedDailyData);
    }

    return res
      .status(503)
      .send("Failed to retrieve valid daily summary.");
  }

  // HARD SAFETY INTERLOCK:
  // If yesterday's summary is already cached, NEVER send MEM 1 LAST,
  // even when the user presses Force Update.
  if (status.current) {
    logger.info(
      `[DAILY] ${force ? "Force update" : "Page load"}: cache already current for ${status.expectedDate}; station not contacted`
    );

    return res.status(200).send(cachedDailyData);
  }

  // Force Update is allowed only when the cached summary is missing/stale.
  // Perform ONE bounded request (~5 seconds maximum), never a long retry chain.
  if (force) {
    const data = await refreshDailyDataIfNeeded();

    if (data) {
      // If the station still returns an older valid record, return it but
      // start recovery attempts in the background.
      if (!isDailyDataCurrent(data)) {
        refreshDailyDataWithRetries().catch((err) => {
          logger.error(
            `[DAILY] Post-force background refresh error: ${err.message}`
          );
        });
      }

      return res.status(200).send(data);
    }

    if (cachedDailyData) {
      return res.status(200).send(cachedDailyData);
    }

    return res
      .status(503)
      .send("Failed to retrieve valid daily summary.");
  }

  // Normal page load with a stale but valid cache:
  // return it instantly; update it in the background after 09:10.
  if (cachedDailyData) {
    if (isPastDailyCutoff()) {
      refreshDailyDataWithRetries().catch((err) => {
        logger.error(
          `[DAILY] Background refresh error: ${err.message}`
        );
      });
    }

    return res.status(200).send(cachedDailyData);
  }

  // No cache at all (typically after a Render restart):
  // one bounded station request is necessary because the server has
  // nothing local to compare against.
  const data = await refreshDailyDataIfNeeded();

  if (data) {
    if (!isDailyDataCurrent(data) && isPastDailyCutoff()) {
      refreshDailyDataWithRetries().catch((err) => {
        logger.error(
          `[DAILY] Recovery background refresh error: ${err.message}`
        );
      });
    }

    return res.status(200).send(data);
  }

  // Do not make the browser wait while further recovery happens.
  if (isPastDailyCutoff()) {
    refreshDailyDataWithRetries().catch((err) => {
      logger.error(
        `[DAILY] Recovery background refresh error: ${err.message}`
      );
    });
  }

  res.status(503).send("Failed to retrieve valid daily summary.");
});

// Lightweight status endpoint used by daily.html to reflect the
// safety interlock and background/station refresh state.
app.get("/skycam/latest.jpg", async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const { buffer } = await fetchSkyCamOriginImage("/latest.jpg");

    res.set("Content-Type", "image/jpeg");
    res.set("Content-Length", String(buffer.length));
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    res.set("X-Content-Type-Options", "nosniff");
    res.send(buffer);
  } catch (error) {
    logger.error(`[SKYCAM] Latest image failed: ${error.message}`);
    res.status(502).send("SkyCam image unavailable.");
  }
});

app.get("/skycam/history", async (req, res) => {
  res.set("Cache-Control", "no-store");

  try {
    const manifest = await getSkyCamManifest(req.query.refresh === "1");
    res.json({
      count: manifest.count,
      maxImages: manifest.maxImages,
      generatedAt: manifest.generatedAt,
      persistent: true,
      images: manifest.images.map((entry) => ({
        id: entry.id,
        capturedAt: entry.capturedAt,
        url: `/skycam/history/${encodeURIComponent(entry.id)}`,
      })),
    });
  } catch (error) {
    logger.error(`[SKYCAM] History manifest failed: ${error.message}`);
    res.status(502).json({ error: "SkyCam history unavailable." });
  }
});

app.get("/skycam/history/:id", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const archivePath = skyCamArchivePathFromId(req.params.id);
  if (!archivePath) {
    return res.status(404).send("SkyCam history image not found.");
  }

  try {
    const manifest = await getSkyCamManifest(false);
    const entry = manifest.images.find((item) => item.id === req.params.id);
    if (!entry) {
      return res.status(404).send("SkyCam history image not found.");
    }

    const { buffer } = await fetchSkyCamOriginImage(archivePath);

    res.set("Content-Type", "image/jpeg");
    res.set("Content-Length", String(buffer.length));
    res.set("Cache-Control", "private, max-age=31536000, immutable");
    res.set("X-Content-Type-Options", "nosniff");
    res.send(buffer);
  } catch (error) {
    logger.error(`[SKYCAM] History image ${req.params.id} failed: ${error.message}`);
    res.status(502).send("SkyCam history image unavailable.");
  }
});

app.get("/skycam/download/:id", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const archivePath = skyCamArchivePathFromId(req.params.id);
  if (!archivePath) {
    return res.status(404).send("SkyCam history image not found.");
  }

  try {
    const manifest = await getSkyCamManifest(false);
    const entry = manifest.images.find((item) => item.id === req.params.id);
    if (!entry) {
      return res.status(404).send("SkyCam history image not found.");
    }

    const { buffer } = await fetchSkyCamOriginImage(archivePath);

    // The strict ID validator above makes this filename header-safe.
    const filename = entry.id.replace(
      /^SkyCam_00_(\d{8})(\d{6})$/,
      "SkyCam_$1_$2"
    ) + ".jpg";

    res.set("Content-Type", "image/jpeg");
    res.set("Content-Length", String(buffer.length));
    res.set("Content-Disposition", `attachment; filename="${filename}"`);
    res.set("Cache-Control", "private, no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.send(buffer);
  } catch (error) {
    logger.error(`[SKYCAM] Download ${req.params.id} failed: ${error.message}`);
    res.status(502).send("SkyCam image download unavailable.");
  }
});

app.get("/ping", (req, res) => {
  res.set("Cache-Control", "no-store");

  const dailyStatus = dailyCacheStatus();

  res.json({
    status: "online",
    stationObservedAt: observationTime(cachedWeatherData) === null ? null : new Date(observationTime(cachedWeatherData)).toISOString(),
    stationAlerts: stationAlerts.status(),
    database: persistence.status(),
    history: historyCollector.status(),
    water: waterService.status(),
    solar: solarService.status(),
    databaseBackups: databaseBackups.status(),
    retention: weatherRetention.status(),
    stationClock: stationClock.status(),
    stationTerminal: stationTerminal.status(),
    systemHealth: systemHealth.snapshot(),
    weatherStationHost: WEATHER_STATION_HOST,
    weatherStationPort: WEATHER_STATION_PORT,
    lastWeatherPoll: lastPollTime ? lastPollTime.toISOString() : null,
    lastDailyPoll: lastDailyPollTime ? lastDailyPollTime.toISOString() : null,
    dailyCacheAvailable: dailyStatus.available,
    dailyUpToDate: dailyStatus.current,
    dailySummaryDate: dailyStatus.displayedDate,
    expectedDailySummaryDate: dailyStatus.expectedDate,
    dailyRefreshInProgress: Boolean(dailyRefreshInFlight),
    dailyStationRequestInProgress: Boolean(dailyStationRequestInFlight),
    stationTransactionActive,
    skycamHistoryCount: skycamManifestCache ? skycamManifestCache.count : null,
    skycamManifestLastRefresh: skycamManifestFetchedAt
      ? new Date(skycamManifestFetchedAt).toISOString()
      : null,
    skycamHistoryPersistent: true,
    dailySchedule: "09:10 Australia/Brisbane",
  });
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

const webServer = app.listen(PORT, () => {
  logger.info(`Server running at http://localhost:${PORT}`);
  schedulePolling();
});

// An active terminal must finish its bounded interrupt/drain before a deploy
// closes the TCP connection. Prevent waiting automatic polls from starting
// after that lease is released during shutdown.
let shutdownStarted = false;
function shutdown() {
  if (shutdownStarted) return;
  shutdownStarted = true;
  stationQueueClosing = true;
  stationClock.stop();
  historyCollector.stop();
  const deadline = setTimeout(() => process.exit(0), 10000);
  deadline.unref();
  Promise.resolve(stationTerminal.stop()).catch(() => {
    logger.warn('[TERMINAL] Shutdown cleanup could not complete');
  }).finally(() => {
    webServer.close(() => { solarService.close(); yardPowerService.close(); process.exit(0); });
  });
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
