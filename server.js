'use strict';

/**
 * Tmall clone backend — zero dependencies, built on Node's http and sqlite modules.
 * This file holds settings, loading and saving the data, the helpers the routes share,
 * and the HTTP server. The API itself is in routes/, one file per area; storage, HTTP
 * plumbing and security primitives are in lib/.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const security = require('./lib/security');
const storage = require('./lib/db');
const { json, addCookie, parseCookies, createStaticServer } = require('./lib/http');
const { colorDistance } = require('./lib/catalog');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'src');
// DATA_DIR holds runtime state (store.db, uploads); override it to run against a scratch folder.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const STORE_DB = path.join(DATA_DIR, 'store.db');
const STORE_FILE = path.join(DATA_DIR, 'store.json'); // the format before SQLite, imported once
const SEED_FILE = path.join(ROOT, 'data', 'products.json');
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000; // PORT=0 picks any free port
const SESSION_AGE = 60 * 60 * 24 * 7; // 7 days: hard limit, whatever the activity
const SESSION_IDLE_MS = 3 * 24 * 60 * 60 * 1000; // signed out after 3 days without a visit
const SESSION_TOUCH_MS = 10 * 60 * 1000; // record activity at most every 10 minutes (fewer saves)
// Set TRUST_PROXY=1 only when the server sits behind exactly one reverse proxy (Nginx, Render...).
// Then the visitor's address and https are read from X-Forwarded-For / X-Forwarded-Proto,
// which anyone could fake if the server were reachable directly.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const MAX_SECURITY_EVENTS = 2000;
// Admins must turn on two-factor sign-in, and use it, before the dashboard opens.
// ADMIN_2FA=off switches this off (local experiments only).
const ADMIN_2FA_REQUIRED = process.env.ADMIN_2FA !== 'off';
const TWO_FACTOR_SETUP_MS = 10 * 60 * 1000; // a started set-up must be finished within 10 minutes
const TWO_FACTOR_CHALLENGE_MS = 5 * 60 * 1000; // after the password, 5 minutes to enter the code
const TWO_FACTOR_MAX_TRIES = 5; // wrong codes per challenge before the password is needed again
const RESET_TOKEN_MS = 15 * 60 * 1000; // password reset links work for 15 minutes, once
const RESET_LIMIT = { max: 5, windowMs: 60 * 60 * 1000 }; // reset requests per network per hour
const RESET_EMAIL_LIMIT = { max: 3, windowMs: 60 * 60 * 1000 }; // reset emails per address per hour
// Address used in emailed links. Never taken from the request's Host header, which the
// sender controls: a forged Host would make the emailed link point at the attacker's site.
const PUBLIC_URL = String(process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const MAX_ADDRESSES = 10;
const ADDRESS_FIELD_MAX = 120;
const MAX_PASSWORD_LEN = 256; // security: avoid scrypt DoS via long passwords
// Coupon rules. Only `public` codes can be typed as-is, and each account may use one once.
// The others exist only as personal single-use codes bought with loyalty points (see REWARDS).
const COUPONS = [
  { code: 'WELCOME20', type: 'percent', value: 20, minSubtotal: 100, label: '20% off orders over ¥100', public: true },
  { code: 'SAVE10', type: 'fixed', value: 10, minSubtotal: 50, label: '¥10 off orders over ¥50' },
  { code: 'FREESHIP', type: 'shipping', value: 0, minSubtotal: 0, label: 'Free shipping on any order' },
];
const REWARDS = [
  { id: 'R_SAVE10', cost: 200, code: 'SAVE10', label: '¥10 off coupon' },
  { id: 'R_FREESHIP', cost: 150, code: 'FREESHIP', label: 'Free shipping coupon' },
  { id: 'R_WELCOME20', cost: 500, code: 'WELCOME20', label: '20% off coupon' },
];
const DELIVERY = {
  standard: { label: 'Standard (3–5 days)', fee: 10 },
  express: { label: 'Express (next day)', fee: 25 },
  pickup: { label: 'Store pickup', fee: 0 },
};
const LEGACY_ADMIN_EMAIL = 'admin@tmall.com';
const ORDER_STATUSES = new Set(['Confirmed', 'Processing', 'Shipped', 'Delivered', 'Cancelled']);

// Security: extra origins allowed to call the API cross-origin (comma-separated).
// The page's own origin is always allowed; see isAllowedOrigin().
const ALLOWED_ORIGINS = new Set((process.env.ORIGIN_WHITELIST || '').split(',').map((o) => o.trim()).filter(Boolean));

// Resource caps — array bounds to prevent store growth DoS (S6). Orders are deliberately NOT
// capped: they are business records, and each one consumes stock, so stock already bounds them.
const MAX_VISUAL_SEARCHES = 500;
const MAX_SEARCH_HISTORY_KEYS = 100;
const MAX_CART_LINES = 50;
const SEARCH_HISTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_UPLOAD_BYTES = 2_000_000; // the storefront uploads a resized copy, typically ~100 KB

// Limits on actions that create data, per client IP. Saved with the store, so a restart
// does not hand out a fresh allowance (see restoreRateLimits).
// Reviews need no counter: each account gets one review per product.
const SIGNUP_LIMIT = { max: 5, windowMs: 60 * 60 * 1000 }; // new accounts per hour
const UPLOAD_LIMIT = { max: 20, windowMs: 10 * 60 * 1000 }; // photo searches per 10 minutes

// Login throttling (S5). Saved with the store, so restarting the server keeps every lock.
// key -> { attempts, lockedUntil (ms timestamp, 0 = not locked), lastAttempt }
const loginThrottle = new Map();
const LOGIN_THROTTLE_FORGET_MS = 60 * 60 * 1000; // drop a key after 1h with no attempts

// Global request concurrency limiter
let concurrentRequests = 0;
const MAX_CONCURRENT_REQUESTS = 1000;

// Store indexes (performance: avoid O(n) find for common lookups, P5)
const productsIndex = new Map();

/* ---------- storage ---------- */

// Optional encryption at rest (AES-256-GCM). Parsed at startup; see loadStore() for errors.
let STORE_KEY = null;
// During a key rotation, the old key: the store is read with it and rewritten with the new one
// at startup, after which STORE_ENCRYPTION_KEY_PREVIOUS can be removed.
let STORE_PREVIOUS_KEY = null;
let AUDIT_KEY = null;
let UPLOAD_KEYS = []; // current first, then the previous one during a rotation

let database = null;        // lib/db.js handle, opened by loadStore()
let importedJsonStore = false; // store.json was imported this start; set aside once saved

// Reads the old store.json, decrypting it when it was saved encrypted. Only used to import it
// into store.db the first time this version starts.
function readStoreFile() {
  const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  return security.isEncryptedStore(parsed)
    ? JSON.parse(security.decryptStore(parsed, [STORE_KEY, STORE_PREVIOUS_KEY]))
    : parsed;
}

// Session keys used to be the raw cookie tokens. Re-key them by SHA-256 once, so existing
// sign-ins keep working (the cookie still hashes to the new key) and the file holds no tokens.
function migrateSessionKeys(data) {
  if (data.sessionKeyFormat === 'sha256') return;
  data.sessions = Object.fromEntries(
    Object.entries(data.sessions || {}).map(([token, session]) => [security.hashSessionToken(token), session]),
  );
  data.sessionKeyFormat = 'sha256';
}

// A reward coupon that only its owner can use, once: e.g. "SAVE10-9F2A7C1B3D".
function personalCouponCode(template) {
  return `${template}-${randomBytes(5).toString('hex').toUpperCase()}`;
}

// Brings commerce data from older versions in line with the current rules. Safe to run every start.
function migrateCommerceData(data) {
  // Coupon rules live in code; refresh the stored copy so policy changes take effect.
  data.coupons = COUPONS.map((coupon) => ({ ...coupon }));
  data.couponUses = data.couponUses || {};
  // "Once per account" includes public codes used on orders placed before this rule existed.
  for (const order of data.orders || []) {
    if (!COUPONS.some((c) => c.public && c.code === order.coupon)) continue;
    const used = data.couponUses[order.ownerId] || (data.couponUses[order.ownerId] = []);
    if (!used.includes(order.coupon)) used.push(order.coupon);
  }
  // Rewards used to hand out the shared code itself ("SAVE10"), which anyone could reuse.
  // Turn each past redemption into a personal single-use code so nobody loses points they spent.
  for (const list of Object.values(data.redemptions)) {
    list.forEach((entry) => {
      if (entry.template) return;
      entry.template = entry.code;
      entry.code = personalCouponCode(entry.code);
      entry.usedAt = null;
    });
  }
  // One review per customer per product: keep each customer's newest, drop older duplicates.
  const seen = new Set();
  const before = data.reviews.length;
  data.reviews = [...data.reviews]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .filter((review) => {
      const key = `${review.ownerId}|${review.productId}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  if (data.reviews.length < before) {
    console.log(`Merged ${before - data.reviews.length} duplicate review(s): one review per customer per product`);
  }
}

function loadStore() {
  STORE_KEY = security.parseEncryptionKey(process.env.STORE_ENCRYPTION_KEY);
  STORE_PREVIOUS_KEY = security.parseEncryptionKey(process.env.STORE_ENCRYPTION_KEY_PREVIOUS);
  if (STORE_PREVIOUS_KEY && !STORE_KEY) throw new Error('STORE_ENCRYPTION_KEY_PREVIOUS needs STORE_ENCRYPTION_KEY (the new key) as well');
  AUDIT_KEY = security.auditKey(STORE_KEY);
  UPLOAD_KEYS = [security.uploadKey(STORE_KEY), security.uploadKey(STORE_PREVIOUS_KEY)].filter(Boolean);
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  database = storage.open(STORE_DB, { key: STORE_KEY, previousKey: STORE_PREVIOUS_KEY });
  let saved = database.load();
  if (!saved && fs.existsSync(STORE_FILE)) {
    saved = readStoreFile();
    importedJsonStore = true;
  }
  if (saved) {
    // migrate an older single-cart store, if present
    if (!saved.users) {
      saved.users = [];
      saved.sessions = {};
      saved.carts = saved.cart ? { guest: saved.cart } : {};
      saved.visualSearches = [];
      delete saved.cart;
      saved.orders = (saved.orders || []).map((o) => ({ ...o, ownerId: 'guest', ownerName: 'Guest' }));
    }
    saved.wishlists = saved.wishlists || {};
    saved.reviews = saved.reviews || [];
    saved.recentlyViewed = saved.recentlyViewed || {};
    saved.searchHistory = saved.searchHistory || {};
    saved.addresses = saved.addresses || {};
    saved.points = saved.points || {};
    saved.redemptions = saved.redemptions || {};
    saved.users = saved.users || [];
    saved.securityEvents = saved.securityEvents || [];
    saved.passwordResets = saved.passwordResets || {};
    migrateCommerceData(saved);
    migrateSessionKeys(saved);
    configureAdmin(saved);
    return saved;
  }
  const fresh = {
    users: [],
    sessions: {},
    products: JSON.parse(fs.readFileSync(SEED_FILE, 'utf8')),
    carts: {},
    orders: [],
    visualSearches: [],
    wishlists: {},
    reviews: [],
    recentlyViewed: {},
    searchHistory: {},
    addresses: {},
    points: {},
    redemptions: {},
    securityEvents: [],
    passwordResets: {},
    sessionKeyFormat: 'sha256',
  };
  migrateCommerceData(fresh); // adds coupon rules and the empty couponUses map
  configureAdmin(fresh);
  return fresh; // written (encrypted if a key is set) by writeStoreSync() at startup
}

function configureAdmin(data) {
  data.users = data.users || [];
  data.sessions = data.sessions || {};
  // Remove the former public development account and invalidate any sessions
  // it left behind in an existing store file.
  const legacy = data.users.find((user) => user.email === LEGACY_ADMIN_EMAIL && user.id === 'u_admin');
  if (legacy) {
    data.users = data.users.filter((user) => user.id !== legacy.id);
    Object.entries(data.sessions).forEach(([token, session]) => {
      if (session.userId === legacy.id) delete data.sessions[token];
    });
  }

  const email = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!email && !password) return;
  if (!email || !password) throw new Error('Set both ADMIN_EMAIL and ADMIN_PASSWORD to configure an admin account');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email address');
  if (password.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters');

  let admin = data.users.find((user) => user.email === email);
  if (!admin) {
    admin = {
      id: `u_admin_${randomBytes(6).toString('hex')}`,
      name: 'Tmall Admin',
      email,
      createdAt: new Date().toISOString(),
    };
    data.users.push(admin);
  }
  admin.role = 'admin';
  admin.passwordHash = security.hashPasswordSync(password); // startup only, so blocking is fine
  Object.entries(data.sessions).forEach(([token, session]) => {
    if (session.userId === admin.id) delete data.sessions[token];
  });
}

let store;
try {
  store = loadStore();
} catch (error) {
  // Wrong/missing encryption key, bad admin settings, unreadable store: say why and stop.
  console.error(`Cannot start: ${error.message}`);
  process.exit(1);
}

/* Saving: batched, never postponed indefinitely, flushed on shutdown. */

const SAVE_DELAY_MS = 1500;
let saveTimer = null; // a write is scheduled

function storeSnapshot() {
  // Sign-in locks and per-network counters live in Maps while running; they are saved
  // alongside the data (and encrypted with it) so a restart can't be used to reset them.
  return { ...store, rateLimits: { login: [...loginThrottle], actions: [...actionCounters] } };
}

// Mark the store changed. The write happens SAVE_DELAY_MS after the FIRST unsaved change,
// so steady traffic batches many changes into one write but can never postpone it forever.
function saveStore() {
  if (!saveTimer) saveTimer = setTimeout(writeStore, SAVE_DELAY_MS);
}

// Writes only the records that changed since the last save, in one SQLite transaction.
// Throws on failure; writeStore() retries, writeStoreSync() lets the caller decide.
function writeStoreSync() {
  clearTimeout(saveTimer);
  saveTimer = null;
  return database.save(storeSnapshot());
}

function writeStore() {
  try {
    writeStoreSync();
  } catch (error) {
    console.error('Failed to save data:', error);
    saveStore(); // try again shortly
  }
}

// Indexes for hot lookups (performance: avoid O(n) scans on every request, P5)
store.products.forEach((p) => productsIndex.set(p.id, p));
const usersById = new Map(store.users.map((user) => [user.id, user]));

// Unknown-email sign-ins are checked against this so they take as long as real ones
// (no account enumeration by timing). Computed once here, never per request.
const DUMMY_PASSWORD_HASH = security.hashPasswordSync(randomBytes(16).toString('hex'));

/* ---------- limits on actions that create data ---------- */

const actionCounters = new Map(); // key -> { count, resetAt }

// Reloads saved locks and counters, skipping any that have already run out.
function restoreRateLimits(saved, now = Date.now()) {
  const entries = (list) => (Array.isArray(list) ? list : []).filter((item) => Array.isArray(item) && typeof item[0] === 'string' && item[1] && typeof item[1] === 'object');
  entries(saved?.actions).forEach(([key, entry]) => {
    if (Number(entry.resetAt) > now) actionCounters.set(key, { count: Number(entry.count) || 0, resetAt: Number(entry.resetAt) });
  });
  entries(saved?.login).forEach(([key, entry]) => {
    const lockedUntil = Number(entry.lockedUntil) || 0;
    const lastAttempt = Number(entry.lastAttempt) || 0;
    if (lockedUntil > now || now - lastAttempt <= LOGIN_THROTTLE_FORGET_MS) {
      loginThrottle.set(key, { attempts: Number(entry.attempts) || 0, lockedUntil, lastAttempt });
    }
  });
}
restoreRateLimits(store.rateLimits);
delete store.rateLimits; // the Maps are the live copy; storeSnapshot() writes them back

function clientIp(req) {
  if (TRUST_PROXY) {
    // The proxy appends the address it saw, so the LAST entry is the one we can trust.
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',').map((part) => part.trim()).filter(Boolean);
    if (forwarded.length) return forwarded[forwarded.length - 1];
  }
  return req.socket.remoteAddress || 'unknown';
}

function isHttps(req) {
  return Boolean(req.socket.encrypted) || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
}

// Fixed-window counter. Counts the action and returns 0 if it may go ahead,
// otherwise returns the seconds until the window resets.
function takeActionSlot(key, { max, windowMs }, now = Date.now()) {
  let entry = actionCounters.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    actionCounters.set(key, entry);
  }
  if (entry.count >= max) return Math.ceil((entry.resetAt - now) / 1000);
  entry.count += 1;
  saveStore(); // batched; makes the new count survive a restart
  return 0;
}

function tooMany(res, seconds, what) {
  const wait = seconds >= 120 ? `${Math.ceil(seconds / 60)} minutes` : `${seconds}s`;
  return json(res, 429, { error: `Too many ${what}. Try again in ${wait}.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
}

/* ---------- uploaded search photos ---------- */

// Names the server gives uploads, e.g. "mxk3j2a-1f2e3d4c5b6a.jpg". Cleanup only ever touches
// files that match, so a DATA_DIR shared with anything else is safe.
const UPLOAD_NAME = /^[a-z0-9]+-[0-9a-f]{12}\.(png|jpg|webp)$/;

// Each allowed format's opening bytes. Checked so only real images are stored, never other files renamed .png.
const IMAGE_SIGNATURES = {
  png: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  jpeg: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
};

const uploadsInProgress = new Set(); // on disk, but their search isn't saved yet: never orphans

function uploadName(url) {
  const value = String(url || '');
  return value.startsWith('/uploads/') ? path.basename(value) : null;
}

function deleteUpload(name) {
  if (!UPLOAD_NAME.test(name)) return;
  fs.promises.unlink(path.join(UPLOAD_DIR, name)).catch((error) => {
    if (error.code !== 'ENOENT') console.error('Could not delete upload:', error);
  });
}

// Keeps the newest MAX_VISUAL_SEARCHES searches and deletes the photos of the rest
// (unless a product image points at the same file).
function trimVisualSearches() {
  if (store.visualSearches.length <= MAX_VISUAL_SEARCHES) return;
  const removed = store.visualSearches.splice(MAX_VISUAL_SEARCHES);
  const usedByProducts = new Set(store.products.map((p) => uploadName(p.img)).filter(Boolean));
  removed.map((search) => uploadName(search.imageUrl)).filter((name) => name && !usedByProducts.has(name)).forEach(deleteUpload);
  saveStore();
}

// At startup: delete upload files nothing refers to (left over from before photos were
// deleted along with their searches). Runs in the background.
async function removeOrphanUploads() {
  const files = await fs.promises.readdir(UPLOAD_DIR);
  const keep = new Set([
    ...store.visualSearches.map((s) => uploadName(s.imageUrl)),
    ...store.products.map((p) => uploadName(p.img)),
  ].filter(Boolean));
  const orphans = files.filter((name) => UPLOAD_NAME.test(name) && !keep.has(name) && !uploadsInProgress.has(name));
  orphans.forEach(deleteUpload);
  if (orphans.length) console.log(`Removing ${orphans.length} unused upload file(s)`);
}

// At startup, with a key set: encrypt photos saved before encryption was turned on, and
// re-encrypt those still under the previous key after a rotation. Runs in the background.
async function encryptExistingUploads() {
  if (!UPLOAD_KEYS.length) return;
  const files = (await fs.promises.readdir(UPLOAD_DIR)).filter((name) => UPLOAD_NAME.test(name));
  let changed = 0;
  for (const name of files) {
    const file = path.join(UPLOAD_DIR, name);
    const buffer = await fs.promises.readFile(file);
    let plain = buffer;
    if (security.isEncryptedFile(buffer)) {
      let opened;
      try { opened = security.decryptFile(buffer, UPLOAD_KEYS, name); } catch { continue; } // unreadable: leave it
      if (opened.key === UPLOAD_KEYS[0]) continue; // already under the current key
      plain = opened.plain;
    }
    const tmp = `${file}.tmp`;
    await fs.promises.writeFile(tmp, security.encryptFile(plain, UPLOAD_KEYS[0], name), { mode: 0o600 });
    await fs.promises.rename(tmp, file);
    changed += 1;
  }
  if (changed) console.log(`Encrypted ${changed} uploaded photo(s) with the current key`);
}

/* Security: resource caps + TTL sweepers (S6) */

function enforceResourceCaps() {
  trimVisualSearches(); // also deletes the trimmed searches' photos
  // Delete old search history (TTL)
  const now = Date.now();
  store.searchHistory = Object.fromEntries(
    Object.entries(store.searchHistory).filter(([, entries]) =>
      entries.some((e) => now - new Date(e.createdAt).getTime() < SEARCH_HISTORY_TTL_MS)
    )
  );
  // Delete old search history entries (TTL)
  if (Object.keys(store.searchHistory).length > MAX_SEARCH_HISTORY_KEYS) {
    store.searchHistory = Object.fromEntries(
      Object.entries(store.searchHistory).sort((a, b) => b[1][0].createdAt.localeCompare(a[1][0].createdAt)).slice(0, MAX_SEARCH_HISTORY_KEYS)
    );
  }
}

// Run caps sweeper every minute
setInterval(() => {
  if (store.visualSearches.length > MAX_VISUAL_SEARCHES ||
      Object.keys(store.searchHistory).length > MAX_SEARCH_HISTORY_KEYS) {
    enforceResourceCaps();
    saveStore();
  }
  // Drop expired sessions so they don't pile up in the data file
  const now = Date.now();
  let expired = 0;
  for (const [key, session] of Object.entries(store.sessions)) {
    if (!sessionIsLive(session, now)) {
      delete store.sessions[key];
      expired += 1;
    }
  }
  if (expired) saveStore();
  // Forget sign-up/upload counters whose window has ended
  for (const [key, entry] of actionCounters) {
    if (entry.resetAt <= now) actionCounters.delete(key);
  }
  // Forget login counters that are unlocked and have been quiet for a while
  for (const [key, entry] of loginThrottle) {
    if (entry.lockedUntil <= now && now - entry.lastAttempt > LOGIN_THROTTLE_FORGET_MS) loginThrottle.delete(key);
  }
  for (const [key, challenge] of twoFactorChallenges) {
    if (challenge.expiresAt < now) twoFactorChallenges.delete(key);
  }
  let resetsExpired = false;
  for (const [hash, reset] of Object.entries(store.passwordResets)) {
    if (reset.expiresAt < now) { delete store.passwordResets[hash]; resetsExpired = true; }
  }
  if (resetsExpired) saveStore();
}, 60_000);

/* ---------- http + auth helpers ---------- */

// A session ends 7 days after sign-in, or after 3 days without any visit, whichever comes first.
function sessionIsLive(session, now = Date.now()) {
  if (!session.createdAt) return false;
  const age = now - new Date(session.createdAt).getTime();
  const idle = now - new Date(session.lastSeenAt || session.createdAt).getTime();
  return age < SESSION_AGE * 1000 && idle < SESSION_IDLE_MS;
}

function context(req, res) {
  const cookies = parseCookies(req.headers.cookie || '');
  // Sessions are stored under the SHA-256 of the cookie token, never the token itself.
  const sessionKey = cookies.tmall_session ? security.hashSessionToken(cookies.tmall_session) : null;
  const rawSession = sessionKey ? store.sessions[sessionKey] : null;
  const session = rawSession && sessionIsLive(rawSession) ? rawSession : null;
  if (rawSession && !session) {
    // Expire stale session proactively
    delete store.sessions[sessionKey];
    saveStore();
  }
  const user = session ? usersById.get(session.userId) || null : null;
  if (session && Date.now() - new Date(session.lastSeenAt || session.createdAt).getTime() > SESSION_TOUCH_MS) {
    session.lastSeenAt = new Date().toISOString();
    saveStore();
  }
  let guestId = cookies.tmall_guest;
  if (!guestId) {
    guestId = `g_${randomBytes(10).toString('hex')}`;
    addCookie(res, `tmall_guest=${guestId}; Path=/; HttpOnly; SameSite=Lax${secureFlag(req)}; Max-Age=31536000`);
  }
  return { user, guestId, ownerId: user ? `u_${user.id}` : guestId, session, sessionKey: session ? sessionKey : null };
}

// Browsers send Origin even on same-origin POST/PUT/DELETE, so the page's own
// address (taken from the Host header it used to reach us) must always pass.
// '; Secure' when the site is served over HTTPS (directly, in production, or via a trusted proxy).
function secureFlag(req) {
  return process.env.NODE_ENV === 'production' || isHttps(req) ? '; Secure' : '';
}

function isAllowedOrigin(req, origin) {
  const proto = isHttps(req) ? 'https' : 'http';
  return origin === `${proto}://${req.headers.host}` || ALLOWED_ORIGINS.has(origin);
}

function publicUser(user) {
  return user ? { id: user.id, name: user.name, email: user.email, role: user.role || 'customer' } : null;
}

function pointsFor(ownerId) {
  if (store.points[ownerId] === undefined) store.points[ownerId] = 0;
  return store.points[ownerId];
}

function addressesFor(ownerId) {
  if (!store.addresses[ownerId]) store.addresses[ownerId] = [];
  return store.addresses[ownerId];
}

// Returns null when the dashboard may be used, otherwise [status, body] for the refusal.
// Admins must have two-factor sign-in turned on AND have used it to start this session.
function adminDenied(ctx) {
  if (!ctx.user) return [401, { error: 'Admin access required' }];
  if (ctx.user.role !== 'admin') return [403, { error: 'Admin access required' }];
  if (ADMIN_2FA_REQUIRED && !ctx.session?.mfa) {
    const error = ctx.user.twoFactor
      ? 'Sign out and sign in again with your authenticator code to use the admin dashboard'
      : 'Turn on two-factor sign-in in My Account to use the admin dashboard';
    return [403, { error, code: 'two_factor_required' }];
  }
  return null;
}

function mergeGuestInto(user, ctx) {
  const ownerId = `u_${user.id}`;
  const userCart = getCart(ownerId);
  (store.carts[ctx.guestId] || []).forEach((item) => {
    const line = userCart.find((i) => i.id === item.id);
    const product = store.products.find((p) => p.id === item.id);
    const max = product ? product.stock : item.quantity;
    if (line) line.quantity = Math.min(max, line.quantity + item.quantity);
    else userCart.push({ ...item, quantity: Math.min(max, item.quantity) });
  });
  delete store.carts[ctx.guestId];
  const wishlist = wishlistFor(ownerId);
  (store.wishlists[ctx.guestId] || []).forEach((pid) => { if (!wishlist.includes(pid)) wishlist.push(pid); });
  delete store.wishlists[ctx.guestId];
  const recent = store.recentlyViewed[ownerId] || (store.recentlyViewed[ownerId] = []);
  (store.recentlyViewed[ctx.guestId] || []).forEach((pid) => { if (!recent.includes(pid)) recent.push(pid); });
  delete store.recentlyViewed[ctx.guestId];
  store.orders.forEach((order) => {
    if (order.ownerId === ctx.guestId) { order.ownerId = ownerId; order.ownerName = user.name; }
  });
  store.reviews.forEach((review) => {
    if (review.ownerId === ctx.guestId) { review.ownerId = ownerId; review.ownerName = user.name; }
  });
}

// Issues a session: the browser gets the random token, the store keeps only its hash.
function startSession(res, req, user, { mfa = false } = {}) {
  // Session rotation on sign-in (S6): drop this user's older sessions
  Object.keys(store.sessions).forEach((key) => { if (store.sessions[key]?.userId === user.id) delete store.sessions[key]; });
  const token = security.newSessionToken();
  const now = new Date().toISOString();
  store.sessions[security.hashSessionToken(token)] = { userId: user.id, createdAt: now, lastSeenAt: now, mfa };
  addCookie(res, `tmall_session=${token}; Path=/; HttpOnly; SameSite=Lax${secureFlag(req)}; Max-Age=${SESSION_AGE}`);
}

/* ---------- security event log ---------- */

// Records sign-ins, lockouts, password changes and admin actions. Each entry is chained to the
// previous one with an HMAC (see lib/security.js), so tampering with the log is detectable.
// Emails are kept, passwords and tokens never are.
function logSecurityEvent(req, type, details = {}) {
  const event = { at: new Date().toISOString(), type, ip: clientIp(req), ...details };
  store.securityEvents.push(security.sealEvent(store.securityEvents, event, AUDIT_KEY));
  if (store.securityEvents.length > MAX_SECURITY_EVENTS) {
    store.securityEvents.splice(0, store.securityEvents.length - MAX_SECURITY_EVENTS);
  }
  saveStore();
}

/* ---------- two-factor sign-in and password reset helpers ---------- */

// hash(challenge token) -> { userId, expiresAt, tries }. In memory: a restart just means
// entering the password again.
const twoFactorChallenges = new Map();

// True when `code` is the current authenticator code or an unused backup code. A matched
// authenticator step is remembered so the same code can't be replayed; a backup code is used up.
async function checkSecondFactor(user, code) {
  const twoFactor = user.twoFactor;
  const step = security.verifyTotp(twoFactor.secret, code, { lastCounter: twoFactor.lastCounter ?? -1 });
  if (step !== null) {
    twoFactor.lastCounter = step;
    saveStore();
    return 'authenticator';
  }
  const typed = security.normalizeBackupCode(code);
  if (typed.length !== 10) return null;
  for (let i = 0; i < twoFactor.backupCodes.length; i += 1) {
    if (await security.verifyPassword(typed, twoFactor.backupCodes[i])) {
      twoFactor.backupCodes.splice(i, 1);
      saveStore();
      return 'backup_code';
    }
  }
  return null;
}

let listeningPort = PORT;
function publicBaseUrl() {
  return PUBLIC_URL || `http://localhost:${listeningPort}`;
}

// No email service is configured in this project, so the link is written to the server's
// console (where the shop owner can pass it on). Swap this function's body for your email
// provider's API before going live; it is the only place that sends anything.
function deliverResetLink(user, link) {
  console.log(`[password reset] To: ${user.email}\n  Reset link (valid 15 minutes, works once): ${link}`);
}

/* ---------- login throttling ---------- */

/**
 * TODO(you) 1 of 2 — WHO is being throttled?
 * Return the list of counter keys this sign-in attempt counts against.
 * The attempt is refused while ANY of these keys is locked.
 *   email  normalized address typed into the form, e.g. "ama@example.com"
 *   ip     the caller's address, e.g. "::1" or "127.0.0.1" when testing locally
 * Examples of valid answers: [`email:${email}`]   [`ip:${ip}`]
 *   [`email:${email}`, `ip:${ip}`]   [`pair:${email}|${ip}`]
 */
function loginThrottleKeys(email, ip) {
  // Default policy (tune as needed): one machine guessing one account, and one machine
  // guessing many accounts. No email-only key, so strangers can't lock a real owner out.
  return [`pair:${email}|${ip}`, `ip:${ip}`];
}

/**
 * TODO(you) 2 of 2 — HOW LONG is a key locked?
 * Called on every sign-in attempt, with the attempt count so far for one key
 * (1, 2, 3, ...). Successful sign-in resets the count; so does an hour with no
 * attempts. Return milliseconds to refuse further attempts, or 0 for no lock.
 */
function lockoutMs(attempts) {
  // Default policy (tune as needed): 5 free attempts, then 2s, 4s, 8s ... capped at 15 minutes.
  const FREE_ATTEMPTS = 5;
  if (attempts <= FREE_ATTEMPTS) return 0;
  return Math.min(1000 * 2 ** (attempts - FREE_ATTEMPTS), 15 * 60 * 1000);
}

// Milliseconds until every key is unlocked (0 = the attempt may go ahead).
function loginLockRemaining(keys, now = Date.now()) {
  return Math.max(0, ...keys.map((key) => (loginThrottle.get(key)?.lockedUntil || 0) - now));
}

// Counted BEFORE the password check: the check is async, so counting afterwards
// would let a burst of parallel guesses all slip past the lock together.
function recordLoginAttempt(keys, now = Date.now()) {
  keys.forEach((key) => {
    const entry = loginThrottle.get(key) || { attempts: 0, lockedUntil: 0, lastAttempt: 0 };
    entry.attempts += 1;
    entry.lastAttempt = now;
    const lock = lockoutMs(entry.attempts);
    if (lock > 0) entry.lockedUntil = now + lock;
    loginThrottle.set(key, entry);
  });
  saveStore(); // batched; makes the attempt count survive a restart
}

function clearLoginAttempts(keys) {
  keys.forEach((key) => loginThrottle.delete(key));
  saveStore();
}

/* ---------- domain helpers ---------- */

// Security: getCart returns non-mutating snapshot for GETs; returns shared ref for writes
function getCart(ownerId, allowCreate = true) {
  if (!store.carts[ownerId]) {
    if (!allowCreate) return [];
    store.carts[ownerId] = [];
  }
  return store.carts[ownerId];
}

// Cart lines priced from the product as it is NOW (name, price and image can change after an
// item is added). Lines whose product has been deleted are left out. Read-only (S6).
function liveCartLines(ownerId) {
  return getCart(ownerId, false).flatMap((line) => {
    const product = productsIndex.get(line.id);
    return product ? [{ ...line, name: product.name, price: product.price, img: product.img, tag: product.tag }] : [];
  });
}

function cartSummary(ownerId) {
  const items = liveCartLines(ownerId);
  return {
    items,
    count: items.reduce((sum, item) => sum + item.quantity, 0),
    subtotal: Number(items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2)),
  };
}

function facets() {
  return {
    categories: [...new Set(store.products.map((p) => p.tag))].sort(),
    origins: [...new Set(store.products.map((p) => p.origin))].sort(),
    brands: [...new Set(store.products.map((p) => p.brand))].sort(),
  };
}

/* ---------- reviews, wishlist, recommendations, coupons ---------- */

// Performance: O(P×R) scan→Map per decorate — P1. Use Map for O(1) lookups (P5).
const reviewStatsMap = new Map();
function updateReviewStats(productId) {
  const reviews = store.reviews.filter((r) => r.productId === Number(productId));
  reviewStatsMap.set(Number(productId), {
    rating: reviews.length ? Number((reviews.reduce((sum, r) => sum + r.rating, 0) / reviews.length).toFixed(1)) : 0,
    reviewCount: reviews.length,
  });
}
function reviewStats(productId) {
  if (!reviewStatsMap.has(Number(productId))) updateReviewStats(productId);
  return reviewStatsMap.get(Number(productId));
}
function refreshAllReviewStats() {
  const counts = new Map();
  store.reviews.forEach((r) => {
    const id = Number(r.productId);
    if (!counts.has(id)) counts.set(id, 0);
    counts.set(id, counts.get(id) + 1);
  });
  counts.forEach((count, id) => {
    const byId = store.reviews.filter((r) => Number(r.productId) === id);
    reviewStatsMap.set(id, {
      rating: count ? Number((byId.reduce((s, r) => s + r.rating, 0) / count).toFixed(1)) : 0,
      reviewCount: count,
    });
  });
  // Clean up for deleted products
  for (const [id] of reviewStatsMap) {
    if (!productsIndex.has(id)) reviewStatsMap.delete(id);
  }
}
function decorate(product) {
  return { ...product, ...reviewStats(product.id) };
}

function wishlistFor(ownerId) {
  if (!store.wishlists[ownerId]) store.wishlists[ownerId] = [];
  return store.wishlists[ownerId];
}

function recommend(ownerId, limit = 8) {
  const cart = (store.carts[ownerId] || []).map((item) => item.id);
  const wishlist = wishlistFor(ownerId);
  const ordered = store.orders.filter((order) => order.ownerId === ownerId).flatMap((order) => order.items.map((item) => item.id));
  const recent = store.recentlyViewed[ownerId] || [];
  const interestIds = [...recent, ...wishlist, ...cart, ...ordered];
  const interests = interestIds.map((pid) => store.products.find((p) => p.id === pid)).filter(Boolean);
  const categories = new Set(interests.map((p) => p.tag));
  const origins = new Set(interests.map((p) => p.origin));
  const palette = interests.flatMap((p) => p.colors || []);
  const exclude = new Set(interestIds);

  const scored = store.products.filter((p) => !exclude.has(p.id)).map((p) => {
    let score = p.new ? 4 : 0;
    if (categories.has(p.tag)) score += 10;
    if (origins.has(p.origin)) score += 4;
    if (palette.length && (p.colors || []).some((c) => palette.some((ic) => colorDistance(c, ic) < 60))) score += 5;
    score += reviewStats(p.id).rating / 2;
    return {
      ...decorate(p),
      score: Number(score.toFixed(1)),
      reason: categories.has(p.tag) ? "Because of what you've been browsing" : p.new ? 'New arrival' : 'Popular pick',
    };
  });
  return scored.sort((a, b) => b.score - a.score).slice(0, limit);
}

// What a typed code is worth to THIS shopper. Personal reward codes work only for their owner,
// once; public codes need an account and work once per account. Unknown codes and other
// people's codes get the same answer, so valid codes can't be discovered by guessing.
function resolveCoupon(code, subtotal, ctx) {
  const typed = String(code || '').trim().toUpperCase();
  const personal = (store.redemptions[ctx.ownerId] || []).find((entry) => entry.code === typed) || null;
  const rule = personal
    ? store.coupons.find((c) => c.code === personal.template)
    : store.coupons.find((c) => c.code === typed && c.public);
  if (!rule) return { error: 'That coupon code was not recognised' };
  if (personal?.usedAt) return { error: 'That coupon has already been used' };
  if (!personal && !ctx.user) return { error: `Sign in to use ${rule.code}` };
  if (!personal && (store.couponUses[ctx.ownerId] || []).includes(rule.code)) return { error: `You've already used ${rule.code}` };
  if (subtotal < rule.minSubtotal) return { error: `Spend ¥${rule.minSubtotal.toFixed(2)} or more to use ${typed}` };
  const raw = rule.type === 'percent' ? subtotal * rule.value / 100 : rule.type === 'fixed' ? rule.value : 0;
  return { code: typed, rule, personal, discount: Number(Math.min(subtotal, raw).toFixed(2)) };
}

function markCouponUsed({ rule, personal }, ctx, orderId) {
  if (personal) {
    personal.usedAt = new Date().toISOString();
    personal.orderId = orderId;
  } else {
    (store.couponUses[ctx.ownerId] || (store.couponUses[ctx.ownerId] = [])).push(rule.code);
  }
}

// The answer POST /api/coupons/validate gives the cart.
function couponFor(code, subtotal, ctx) {
  const check = resolveCoupon(code, subtotal, ctx);
  if (check.error) return { valid: false, error: check.error };
  const { rule } = check;
  return {
    valid: true,
    coupon: { code: check.code, type: rule.type, value: rule.value, minSubtotal: rule.minSubtotal, label: rule.label },
    discount: check.discount,
  };
}

/* ---------- API ---------- */

// What the route modules (routes/*.js) may use from here. Created after the data is loaded.
const app = {
  NOT_HANDLED: Symbol('not handled'),
  ADDRESS_FIELD_MAX, ADMIN_2FA_REQUIRED, DELIVERY, DUMMY_PASSWORD_HASH, IMAGE_SIGNATURES, MAX_ADDRESSES,
  MAX_CART_LINES, MAX_PASSWORD_LEN, MAX_UPLOAD_BYTES, ORDER_STATUSES, RESET_EMAIL_LIMIT, RESET_LIMIT,
  RESET_TOKEN_MS, REWARDS, SIGNUP_LIMIT, TWO_FACTOR_CHALLENGE_MS, TWO_FACTOR_MAX_TRIES, TWO_FACTOR_SETUP_MS,
  UPLOAD_DIR, UPLOAD_LIMIT, addressesFor, adminDenied, cartSummary, checkSecondFactor,
  clearLoginAttempts, clientIp, couponFor, decorate, deliverResetLink, facets,
  getCart, liveCartLines, logSecurityEvent, loginLockRemaining, loginThrottleKeys, markCouponUsed,
  mergeGuestInto, personalCouponCode, pointsFor, productsIndex, publicBaseUrl, publicUser,
  recommend, recordLoginAttempt, resolveCoupon, reviewStats, reviewStatsMap, saveStore, secureFlag,
  startSession, takeActionSlot, tooMany, trimVisualSearches, twoFactorChallenges, updateReviewStats,
  uploadsInProgress, usersById, wishlistFor,
  get AUDIT_KEY() { return AUDIT_KEY; },
  get UPLOAD_KEYS() { return UPLOAD_KEYS; },
  get store() { return store; },
};

function routeTable(handle, resources) {
  return Object.fromEntries(resources.map((resource) => [resource, handle]));
}

// /api/<resource>/... -> the module that owns that resource
const ROUTES = {
  ...routeTable(require('./routes/auth')(app), ['auth']),
  ...routeTable(require('./routes/catalog')(app), ['products', 'recommendations', 'suggestions', 'search', 'recently-viewed', 'visual-search', 'visual-searches', 'legal']),
  ...routeTable(require('./routes/cart')(app), ['cart', 'wishlist', 'coupons', 'checkout', 'orders']),
  ...routeTable(require('./routes/account')(app), ['profile', 'addresses', 'rewards']),
  ...routeTable(require('./routes/admin')(app), ['admin']),
};

async function handleApi(req, res, url) {
  const [, resource, rawId, sub] = url.pathname.split('/').filter(Boolean);
  const id = rawId ? Number(rawId) : null;
  const method = req.method;
  const ctx = context(req, res);
  // Large catalog answers are compressed. Sign-in answers never are: they can hold secrets,
  // and compressing secrets next to attacker-chosen text leaks them through the size (BREACH).
  res.compressible = method === 'GET' && resource !== 'auth';

  if (method === 'OPTIONS') return json(res, 204, {});
  const handle = Object.hasOwn(ROUTES, resource) ? ROUTES[resource] : null;
  if (handle) {
    const result = await handle({ req, res, url, resource, rawId, sub, id, method, ctx });
    if (result !== app.NOT_HANDLED) return result;
  }
  return json(res, 404, { error: 'Endpoint not found' });
}

/* ---------- static files ---------- */

const serveStatic = createStaticServer({
  root: ROOT,
  publicDir: PUBLIC_DIR,
  uploadDir: UPLOAD_DIR,
  uploadKeys: () => UPLOAD_KEYS,
});

/* ---------- server ---------- */

const server = http.createServer((req, res) => {
  // Global concurrency limiter (S9)
  if (concurrentRequests >= MAX_CONCURRENT_REQUESTS) {
    return json(res, 503, { error: 'Server overloaded, try again' });
  }
  // 'finish' and 'close' can both fire for one response: count it down exactly once.
  concurrentRequests++;
  let counted = true;
  const release = () => { if (counted) { counted = false; concurrentRequests--; } };
  res.once('finish', release);
  res.once('close', release);

  // Over HTTPS, tell browsers to refuse plain HTTP for this site for a year.
  if (isHttps(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  // Security: refuse other sites before doing any work. No Origin header means a
  // same-origin GET or a non-browser client such as curl.
  const origin = req.headers.origin;
  if (origin) {
    if (!isAllowedOrigin(req, origin)) return json(res, 403, { error: 'Cross-origin access denied' });
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url)
      .catch((error) => json(res, 400, { error: error.message }));
    return;
  } else if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, url);
    return;
  } else {
    json(res, 405, { error: 'Method not allowed' });
  }
});

// Security: server settings
server.headersTimeout = 30000;
server.requestTimeout = 30000;
server.maxConnections = 1000;

server.on('error', (error) => {
  console.error(error.code === 'EADDRINUSE'
    ? `Cannot start: port ${PORT} is already in use. Stop the other server or pick another port, e.g. PORT=4000 npm start`
    : `Cannot start: ${error.message}`);
  process.exit(1);
});

server.listen(PORT, () => {
  listeningPort = server.address().port;
  console.log(`Tmall clone running at http://localhost:${server.address().port}`);
  refreshAllReviewStats(); // Precompute review stats map (P1)
  writeStoreSync(); // persist load-time migrations (hashed session keys, encryption, admin)
  if (importedJsonStore) {
    // Keep the old file (renamed) until the owner is happy, but never import it twice.
    fs.renameSync(STORE_FILE, `${STORE_FILE}.imported`);
    const shown = (file) => (file.startsWith(ROOT + path.sep) ? path.relative(ROOT, file) : file);
    console.log(`Moved your data into ${shown(STORE_DB)}. The old file is kept as ${shown(STORE_FILE)}.imported: delete it once you have checked the shop.`);
  }
  removeOrphanUploads().catch((error) => console.error('Upload cleanup failed:', error));
  encryptExistingUploads().catch((error) => console.error('Upload encryption failed:', error));
});

/* ---------- shutdown: never lose the last changes ---------- */

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: saving data and stopping`);
  server.close(); // stop accepting connections
  try {
    writeStoreSync();
    database.close();
  } catch (error) {
    console.error('Final save failed:', error);
    process.exitCode = 1;
  }
  process.exit();
}
process.on('SIGINT', () => shutdown('SIGINT')); // Ctrl+C
process.on('SIGTERM', () => shutdown('SIGTERM')); // hosting platforms, docker stop
process.on('uncaughtException', (error) => {
  console.error('Uncaught exception, saving data before exit:', error);
  try { writeStoreSync(); database.close(); } catch (saveError) { console.error('Emergency save failed:', saveError); }
  process.exit(1);
});
