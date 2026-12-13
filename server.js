'use strict';

/**
 * Tmall clone backend — zero dependencies, built on Node's http module.
 * Features: accounts + sessions, per-user carts/orders, catalog filters,
 * and image-based "find similar" search with locally stored uploads.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const security = require('./lib/security');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'src');
// DATA_DIR holds runtime state (store.json, uploads); override it to run against a scratch folder.
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

/* ---------- storage ---------- */

// Optional encryption at rest (AES-256-GCM). Parsed at startup; see loadStore() for errors.
let STORE_KEY = null;
// During a key rotation, the old key: the store is read with it and rewritten with the new one
// at startup, after which STORE_ENCRYPTION_KEY_PREVIOUS can be removed.
let STORE_PREVIOUS_KEY = null;
let AUDIT_KEY = null;
let UPLOAD_KEYS = []; // current first, then the previous one during a rotation

// Reads store.json, decrypting it when it was saved encrypted. A plaintext file is accepted
// even when a key is set: it is encrypted at the next save, which migrates it in place.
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
  if (fs.existsSync(STORE_FILE)) {
    const saved = readStoreFile();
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

/* Saving: batched, non-blocking, never postponed indefinitely, flushed on shutdown. */

const SAVE_DELAY_MS = 1500;
let saveTimer = null;      // a write is scheduled
let writing = null;        // promise of the write in progress
let writeQueued = false;   // a write was requested while another was in progress

function serializeStore() {
  // Sign-in locks and per-network counters live in Maps while running; they are written
  // alongside the data (and encrypted with it) so a restart can't be used to reset them.
  const snapshot = { ...store, rateLimits: { login: [...loginThrottle], actions: [...actionCounters] } };
  const text = JSON.stringify(snapshot, null, STORE_KEY ? 0 : 2);
  return STORE_KEY ? security.encryptStore(text, STORE_KEY) : text;
}

// Mark the store changed. The write happens SAVE_DELAY_MS after the FIRST unsaved change,
// so steady traffic batches many changes into one write but can never postpone it forever.
function saveStore() {
  if (!saveTimer) saveTimer = setTimeout(writeStore, SAVE_DELAY_MS);
}

// Snapshot now, write off the event loop. Writes never overlap: a request made during a
// write runs right after it. Files are created owner-only (0600) and swapped in atomically.
function writeStore() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (writing) {
    writeQueued = true;
    return writing;
  }
  const payload = serializeStore();
  const tmp = `${STORE_FILE}.tmp`;
  writing = fs.promises.writeFile(tmp, payload, { mode: 0o600 })
    .then(() => fs.promises.rename(tmp, STORE_FILE))
    .catch((error) => {
      console.error('Failed to save store:', error);
      saveStore(); // try again shortly
    })
    .finally(() => {
      writing = null;
      if (writeQueued) {
        writeQueued = false;
        writeStore();
      }
    });
  return writing;
}

// Blocking write for startup and shutdown. Uses its own temp file so it can never
// interleave with an async write that is still in flight.
function writeStoreSync() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const tmp = `${STORE_FILE}.tmp-sync`;
  fs.writeFileSync(tmp, serializeStore(), { mode: 0o600 });
  fs.renameSync(tmp, STORE_FILE);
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
delete store.rateLimits; // the Maps are the live copy; serializeStore writes them back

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

function json(res, status, payload, headers = {}) {
  // Security: set all security headers BEFORE writeHead (headersSent would be true otherwise)
  securityHeaders(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function addCookie(res, value) {
  const existing = res.getHeader('Set-Cookie');
  if (!existing) return res.setHeader('Set-Cookie', value);
  res.setHeader('Set-Cookie', Array.isArray(existing) ? [...existing, value] : [existing, value]);
}

function parseCookies(header) {
  return Object.fromEntries(header.split(';').map((part) => {
    const index = part.indexOf('=');
    return index === -1 ? [part.trim(), ''] : [part.slice(0, index).trim(), part.slice(index + 1).trim()];
  }));
}

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  // '0' is current advice: the old XSS auditor could itself be abused; the CSP below protects instead.
  res.setHeader('X-XSS-Protection', '0');
  // Isolate the page from other windows and stop other sites embedding our responses.
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  // No 'strict-dynamic' here: without a nonce it makes browsers ignore 'self' and block js/script.js.
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; upgrade-insecure-requests");
  const origin = res.getHeader('Access-Control-Allow-Origin');
  if (origin !== '*' && typeof origin === 'string') res.setHeader('Vary', 'Origin');
}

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Security: check Content-Length BEFORE reading body (S5)
    const contentLength = Number(req.headers['content-length']);
    if (contentLength > 8_000_000) {
      req.destroy();
      return reject(new Error('Payload too large (max 8 MB)'));
    }
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      // Double-check while streaming (defense in depth)
      if (total > 8_000_000) {
        req.destroy();
        return reject(new Error('Payload too large (max 8 MB)'));
      }
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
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

function productMatches(p, url) {
  const term = (url.searchParams.get('search') || '').trim().toLowerCase();
  const category = (url.searchParams.get('category') || '').toLowerCase();
  const origin = (url.searchParams.get('origin') || '').toLowerCase();
  const brand = (url.searchParams.get('brand') || '').toLowerCase();
  const globalOnly = url.searchParams.get('global') === 'true';
  const filter = url.searchParams.get('filter') || 'all';

  if (term && !`${p.name} ${p.tag} ${p.brand} ${p.origin}`.toLowerCase().includes(term)) return false;
  if (category && p.tag.toLowerCase() !== category) return false;
  if (origin && p.origin.toLowerCase() !== origin) return false;
  if (brand && p.brand.toLowerCase() !== brand) return false;
  if (globalOnly && !p.global) return false;
  if (filter === 'low' && p.price >= 50) return false;
  if (filter === 'mid' && (p.price < 50 || p.price >= 100)) return false;
  if (filter === 'new' && !p.new) return false;
  return true;
}

function facets() {
  return {
    categories: [...new Set(store.products.map((p) => p.tag))].sort(),
    origins: [...new Set(store.products.map((p) => p.origin))].sort(),
    brands: [...new Set(store.products.map((p) => p.brand))].sort(),
  };
}

function sortProducts(products, sort) {
  const copy = [...products];
  if (sort === 'price_asc') return copy.sort((a, b) => a.price - b.price);
  if (sort === 'price_desc') return copy.sort((a, b) => b.price - a.price);
  if (sort === 'newest') return copy.sort((a, b) => Number(b.new) - Number(a.new));
  return copy;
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

/* ---------- visual search helpers ---------- */

function hexToRgb(hex) {
  const value = String(hex).replace('#', '');
  return [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) || 0);
}

function colorDistance(a, b) {
  const [r1, g1, b1] = hexToRgb(a);
  const [r2, g2, b2] = hexToRgb(b);
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return Math.sqrt(0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
}

function matchScore(imagePalette, category, product) {
  const palette = imagePalette?.length ? imagePalette : ['#cccccc'];
  const distances = palette.map((color) => Math.min(...(product.colors || ['#cccccc']).map((pc) => colorDistance(color, pc))));
  const average = distances.reduce((sum, d) => sum + d, 0) / distances.length;
  let score = Math.max(5, Math.round(100 - average / 2.2));
  if (category && product.tag.toLowerCase() === category.toLowerCase()) score += 8;
  return Math.min(99, score);
}

/* ---------- API ---------- */

async function handleApi(req, res, url) {
  const [, resource, rawId, sub] = url.pathname.split('/').filter(Boolean);
  const id = rawId ? Number(rawId) : null;
  const method = req.method;
  const ctx = context(req, res);

  if (method === 'OPTIONS') return json(res, 204, {});

  /* ---- authentication ---- */

  if (resource === 'auth' && !rawId && method === 'GET') {
    return json(res, 200, { user: publicUser(ctx.user) });
  }

  /* ---- two-factor sign-in ---- */

  if (resource === 'auth' && rawId === '2fa' && !sub && method === 'GET') {
    if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
    const twoFactor = ctx.user.twoFactor;
    return json(res, 200, {
      enabled: Boolean(twoFactor),
      backupCodesLeft: twoFactor ? twoFactor.backupCodes.length : 0,
      requiredForAdmin: ctx.user.role === 'admin' && ADMIN_2FA_REQUIRED,
      thisSessionVerified: Boolean(ctx.session?.mfa),
    });
  }

  // Step 1 of turning it on: a new secret for the authenticator app (not active until confirmed).
  if (resource === 'auth' && rawId === '2fa' && sub === 'setup' && method === 'POST') {
    if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
    if (ctx.user.twoFactor) return json(res, 409, { error: 'Two-factor sign-in is already on' });
    const secret = security.newTotpSecret();
    ctx.user.twoFactorPending = { secret, createdAt: Date.now() };
    saveStore();
    return json(res, 200, { secret, otpauthUri: security.otpauthUri(secret, ctx.user.email, 'Tmall Demo') });
  }

  // Step 2: a code from the app proves it was set up correctly. Returns the backup codes, once.
  if (resource === 'auth' && rawId === '2fa' && sub === 'enable' && method === 'POST') {
    if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
    const user = ctx.user;
    const pending = user.twoFactorPending;
    if (!pending || Date.now() - pending.createdAt > TWO_FACTOR_SETUP_MS) {
      return json(res, 400, { error: 'Start the set-up again: it expired after 10 minutes' });
    }
    const { code } = await readBody(req);
    const step = security.verifyTotp(pending.secret, code);
    if (step === null) return json(res, 400, { error: 'That code is not right. Check the time on your phone and try the newest code.' });
    const backupCodes = security.newBackupCodes();
    const hashes = await Promise.all(backupCodes.map((c) => security.hashPassword(security.normalizeBackupCode(c))));
    user.twoFactor = { secret: pending.secret, enabledAt: new Date().toISOString(), lastCounter: step, backupCodes: hashes };
    delete user.twoFactorPending;
    if (ctx.session) ctx.session.mfa = true; // just proved they hold the authenticator
    logSecurityEvent(req, 'two_factor_enabled', { userId: user.id });
    return json(res, 200, { enabled: true, backupCodes });
  }

  // Turning it off needs the password and a current code (or a backup code).
  if (resource === 'auth' && rawId === '2fa' && sub === 'disable' && method === 'POST') {
    if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
    const user = ctx.user;
    if (!user.twoFactor) return json(res, 400, { error: 'Two-factor sign-in is not on' });
    const { password, code } = await readBody(req);
    const throttleKeys = loginThrottleKeys(user.email, clientIp(req));
    const waitMs = loginLockRemaining(throttleKeys);
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1000);
      return json(res, 429, { error: `Too many attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
    }
    recordLoginAttempt(throttleKeys);
    const passwordOk = String(password || '').length <= MAX_PASSWORD_LEN && await security.verifyPassword(String(password || ''), user.passwordHash);
    if (!passwordOk || !(await checkSecondFactor(user, code))) {
      logSecurityEvent(req, 'two_factor_disable_failed', { userId: user.id });
      return json(res, 401, { error: 'Password or code is not right' });
    }
    clearLoginAttempts(throttleKeys);
    delete user.twoFactor;
    if (ctx.session) ctx.session.mfa = false;
    logSecurityEvent(req, 'two_factor_disabled', { userId: user.id });
    return json(res, 200, { enabled: false });
  }

  // Sign-in step 2: the code from the app, or a backup code, for the challenge from step 1.
  if (resource === 'auth' && rawId === '2fa' && sub === 'verify' && method === 'POST') {
    const { challenge, code } = await readBody(req);
    const key = security.hashSessionToken(String(challenge || ''));
    const pending = twoFactorChallenges.get(key);
    if (!pending || pending.expiresAt < Date.now()) {
      twoFactorChallenges.delete(key);
      return json(res, 401, { error: 'Your sign-in timed out. Enter your email and password again.', code: 'challenge_expired' });
    }
    const user = usersById.get(pending.userId);
    if (!user?.twoFactor) {
      twoFactorChallenges.delete(key);
      return json(res, 401, { error: 'Enter your email and password again.', code: 'challenge_expired' });
    }
    const throttleKeys = loginThrottleKeys(user.email, clientIp(req));
    const waitMs = loginLockRemaining(throttleKeys);
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1000);
      return json(res, 429, { error: `Too many attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
    }
    recordLoginAttempt(throttleKeys);
    pending.tries += 1;
    const method2 = await checkSecondFactor(user, code);
    if (!method2) {
      if (pending.tries >= TWO_FACTOR_MAX_TRIES) twoFactorChallenges.delete(key);
      logSecurityEvent(req, 'two_factor_failed', { userId: user.id });
      return json(res, 401, {
        error: pending.tries >= TWO_FACTOR_MAX_TRIES ? 'Too many wrong codes. Enter your email and password again.' : 'That code is not right',
        code: pending.tries >= TWO_FACTOR_MAX_TRIES ? 'challenge_expired' : undefined,
      });
    }
    twoFactorChallenges.delete(key);
    clearLoginAttempts(throttleKeys);
    startSession(res, req, user, { mfa: true });
    mergeGuestInto(user, ctx);
    logSecurityEvent(req, 'sign_in', { userId: user.id, email: user.email, secondFactor: method2 });
    return json(res, 200, {
      user: publicUser(user),
      cart: getCart(`u_${user.id}`).length,
      backupCodesLeft: user.twoFactor.backupCodes.length,
    });
  }

  /* ---- forgot password ---- */

  // Always the same answer, whether or not the email has an account, so this can't be used
  // to find out who shops here. The link goes to the account's email (see deliverResetLink).
  if (resource === 'auth' && rawId === 'forgot' && method === 'POST') {
    const { email } = await readBody(req);
    const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 254);
    const wait = takeActionSlot(`reset:${clientIp(req)}`, RESET_LIMIT);
    if (wait) return tooMany(res, wait, 'password reset requests from your network');
    const answer = { ok: true, message: 'If an account uses that email, a reset link is on its way. It works once, for 15 minutes.' };
    const user = store.users.find((u) => u.email === cleanEmail);
    if (!user || takeActionSlot(`reset-email:${cleanEmail}`, RESET_EMAIL_LIMIT)) return json(res, 200, answer);
    // One live link per account: a new request cancels the older ones.
    Object.entries(store.passwordResets).forEach(([hash, reset]) => { if (reset.userId === user.id) delete store.passwordResets[hash]; });
    const token = security.newSessionToken();
    store.passwordResets[security.hashSessionToken(token)] = { userId: user.id, expiresAt: Date.now() + RESET_TOKEN_MS };
    logSecurityEvent(req, 'password_reset_requested', { userId: user.id });
    deliverResetLink(user, `${publicBaseUrl()}/src/index.html#reset=${token}`);
    return json(res, 200, answer);
  }

  if (resource === 'auth' && rawId === 'reset' && method === 'POST') {
    const { token, newPassword } = await readBody(req);
    const hash = security.hashSessionToken(String(token || ''));
    const reset = store.passwordResets[hash];
    if (!reset || reset.expiresAt < Date.now()) {
      if (reset) { delete store.passwordResets[hash]; saveStore(); }
      return json(res, 400, { error: 'This reset link is invalid or has expired. Ask for a new one.' });
    }
    const user = usersById.get(reset.userId);
    if (!user) return json(res, 400, { error: 'This reset link is invalid or has expired. Ask for a new one.' });
    const next = String(newPassword || '');
    if (next.length > MAX_PASSWORD_LEN) return json(res, 400, { error: `Password must be at most ${MAX_PASSWORD_LEN} characters` });
    const weak = security.passwordProblem(next, { email: user.email, name: user.name });
    if (weak) return json(res, 400, { error: weak });
    delete store.passwordResets[hash]; // used up before the await, so it can't be used twice
    user.passwordHash = await security.hashPassword(next);
    user.passwordChangedAt = new Date().toISOString();
    // Sign out everywhere. No automatic sign-in: with two-factor on, the code is still needed.
    Object.keys(store.sessions).forEach((key) => { if (store.sessions[key]?.userId === user.id) delete store.sessions[key]; });
    clearLoginAttempts(loginThrottleKeys(user.email, clientIp(req)));
    logSecurityEvent(req, 'password_reset', { userId: user.id });
    return json(res, 200, { ok: true });
  }

  if (resource === 'auth' && rawId === 'register' && method === 'POST') {
    const { name, email, password } = await readBody(req);
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPassword = String(password || '');
    if (cleanName.length < 2 || cleanName.length > 40) return json(res, 400, { error: 'Name must be 2–40 characters' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return json(res, 400, { error: 'Enter a valid email address' });
    if (cleanPassword.length > MAX_PASSWORD_LEN) return json(res, 400, { error: `Password must be at most ${MAX_PASSWORD_LEN} characters` });
    const weak = security.passwordProblem(cleanPassword, { email: cleanEmail, name: cleanName });
    if (weak) return json(res, 400, { error: weak });
    if (store.users.some((u) => u.email === cleanEmail)) return json(res, 409, { error: 'That email is already in use' });
    // Counted before hashing, so typos don't use up the allowance but parallel bursts can't exceed it.
    const signupWait = takeActionSlot(`signup:${clientIp(req)}`, SIGNUP_LIMIT);
    if (signupWait) return tooMany(res, signupWait, 'new accounts from your network');

    const passwordHash = await security.hashPassword(cleanPassword); // off the event loop
    // Re-check after the await: a parallel request may have registered this email meanwhile.
    if (store.users.some((u) => u.email === cleanEmail)) return json(res, 409, { error: 'That email is already in use' });
    const user = {
      id: `u_${Date.now().toString(36)}_${randomBytes(8).toString('hex')}`, // I4 - more entropy
      name: cleanName,
      email: cleanEmail,
      passwordHash,
      createdAt: new Date().toISOString(),
    };
    store.users.push(user);
    usersById.set(user.id, user);
    mergeGuestInto(user, ctx);
    startSession(res, req, user);
    logSecurityEvent(req, 'account_created', { userId: user.id, email: cleanEmail });
    saveStore();
    return json(res, 201, { user: publicUser(user) });
  }

  if (resource === 'auth' && rawId === 'login' && method === 'POST') {
    const { email, password } = await readBody(req);
    const cleanEmail = String(email || '').trim().toLowerCase();
    const user = store.users.find((u) => u.email === cleanEmail);
    // Security: login throttling (S5) — policy lives in loginThrottleKeys() / lockoutMs()
    const throttleKeys = loginThrottleKeys(cleanEmail, clientIp(req));
    const waitMs = loginLockRemaining(throttleKeys);
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1000);
      logSecurityEvent(req, 'sign_in_blocked', { email: cleanEmail.slice(0, 120), retryAfter: seconds });
      return json(res, 429, { error: `Too many sign-in attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
    }
    recordLoginAttempt(throttleKeys);

    // Security: same work for every email (S2): unknown emails are checked against a hash
    // precomputed at startup, and scrypt runs off the event loop, so no request can stall the server.
    const cleanPassword = String(password || '');
    const passwordOk = cleanPassword.length <= MAX_PASSWORD_LEN
      && await security.verifyPassword(cleanPassword, user ? user.passwordHash : DUMMY_PASSWORD_HASH);
    if (!user || !passwordOk) {
      logSecurityEvent(req, 'sign_in_failed', { email: cleanEmail.slice(0, 120), knownAccount: Boolean(user) });
      return json(res, 401, { error: 'Incorrect email or password' });
    }
    // Upgrade hashes made with an older format or cost, in the background (sign-in isn't delayed).
    if (security.needsRehash(user.passwordHash)) {
      security.hashPassword(cleanPassword)
        .then((upgraded) => { user.passwordHash = upgraded; saveStore(); })
        .catch((error) => console.error('Password rehash failed:', error));
    }

    // Two-factor sign-in: the password was right, but no session until the code is too.
    // The attempt counters are NOT cleared yet, so guessing codes still runs into the lockout.
    if (user.twoFactor) {
      const challenge = security.newSessionToken();
      twoFactorChallenges.set(security.hashSessionToken(challenge), {
        userId: user.id, expiresAt: Date.now() + TWO_FACTOR_CHALLENGE_MS, tries: 0,
      });
      return json(res, 200, { twoFactorRequired: true, challenge });
    }
    clearLoginAttempts(throttleKeys);

    startSession(res, req, user);
    mergeGuestInto(user, ctx);
    logSecurityEvent(req, 'sign_in', { userId: user.id, email: user.email });
    saveStore();
    return json(res, 200, { user: publicUser(user), cart: getCart(`u_${user.id}`).length });
  }

  // Change password: needs the current one, applies the new-password policy, and signs out
  // every other device by replacing all of this user's sessions with a fresh one.
  if (resource === 'auth' && rawId === 'password' && method === 'POST') {
    if (!ctx.user) return json(res, 401, { error: 'Sign in to change your password' });
    const { currentPassword, newPassword } = await readBody(req);
    const current = String(currentPassword || '');
    const next = String(newPassword || '');
    // Shares the sign-in lockout, so this route can't be used to guess the current password.
    const throttleKeys = loginThrottleKeys(ctx.user.email, clientIp(req));
    const waitMs = loginLockRemaining(throttleKeys);
    if (waitMs > 0) {
      const seconds = Math.ceil(waitMs / 1000);
      return json(res, 429, { error: `Too many attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
    }
    recordLoginAttempt(throttleKeys);
    const ok = current.length <= MAX_PASSWORD_LEN && await security.verifyPassword(current, ctx.user.passwordHash);
    if (!ok) {
      logSecurityEvent(req, 'password_change_failed', { userId: ctx.user.id });
      return json(res, 401, { error: 'Your current password is incorrect' });
    }
    clearLoginAttempts(throttleKeys);
    if (next.length > MAX_PASSWORD_LEN) return json(res, 400, { error: `Password must be at most ${MAX_PASSWORD_LEN} characters` });
    const weak = security.passwordProblem(next, { email: ctx.user.email, name: ctx.user.name });
    if (weak) return json(res, 400, { error: weak });
    if (next === current) return json(res, 400, { error: 'Choose a password different from your current one' });
    const user = ctx.user;
    user.passwordHash = await security.hashPassword(next);
    user.passwordChangedAt = new Date().toISOString();
    startSession(res, req, user); // drops every session of this user, then issues a new one
    logSecurityEvent(req, 'password_changed', { userId: user.id });
    saveStore();
    return json(res, 200, { ok: true });
  }

  if (resource === 'auth' && rawId === 'logout' && method === 'POST') {
    if (ctx.sessionKey) {
      delete store.sessions[ctx.sessionKey];
      logSecurityEvent(req, 'sign_out', { userId: ctx.user?.id });
    }
    addCookie(res, `tmall_session=; Path=/; HttpOnly; SameSite=Lax${secureFlag(req)}; Max-Age=0`);
    return json(res, 200, { ok: true });
  }

  /* ---- products ---- */

  if (resource === 'products' && id === null && method === 'GET') {
    const products = sortProducts(store.products.filter((p) => productMatches(p, url)), url.searchParams.get('sort')).map(decorate);
    return json(res, 200, { products, count: products.length, facets: facets() });
  }

  if (resource === 'products' && id !== null && !sub && method === 'GET') {
    const product = store.products.find((p) => p.id === id);
    return product ? json(res, 200, decorate(product)) : json(res, 404, { error: 'Product not found' });
  }

  /* ---- cart ---- */

  if (resource === 'cart' && id === null && method === 'GET') {
    return json(res, 200, cartSummary(ctx.ownerId));
  }

  if (resource === 'cart' && id === null && method === 'POST') {
    const body = await readBody(req);
    const product = store.products.find((p) => p.id === Number(body.id));
    if (!product) return json(res, 404, { error: 'Product not found' });
    const quantity = Math.max(1, Math.min(99, Number(body.quantity) || 1));
    const cart = getCart(ctx.ownerId);
    const line = cart.find((item) => item.id === product.id);
    const next = (line ? line.quantity : 0) + quantity;
    if (next > product.stock) return json(res, 400, { error: `Only ${product.stock} left in stock` });
    if (!line && cart.length >= MAX_CART_LINES) return json(res, 400, { error: `Your cart can hold up to ${MAX_CART_LINES} different products` });
    if (line) line.quantity = next;
    else cart.push({ id: product.id, name: product.name, price: product.price, img: product.img, tag: product.tag, quantity: next });
    saveStore();
    return json(res, 200, cartSummary(ctx.ownerId));
  }

  if (resource === 'cart' && id !== null && (method === 'PUT' || method === 'PATCH')) {
    const body = await readBody(req);
    const cart = getCart(ctx.ownerId);
    const line = cart.find((item) => item.id === id);
    if (!line) return json(res, 404, { error: 'Cart item not found' });
    const quantity = Number(body.quantity);
    if (!Number.isInteger(quantity) || quantity < 0) return json(res, 400, { error: 'Quantity must be a whole number' });
    if (quantity === 0) store.carts[ctx.ownerId] = cart.filter((item) => item.id !== id);
    else {
      const product = store.products.find((p) => p.id === id);
      if (quantity > (product?.stock ?? quantity)) return json(res, 400, { error: `Only ${product.stock} left in stock` });
      line.quantity = quantity;
    }
    saveStore();
    return json(res, 200, cartSummary(ctx.ownerId));
  }

  if (resource === 'cart' && id !== null && method === 'DELETE') {
    const cart = getCart(ctx.ownerId);
    const before = cart.length;
    store.carts[ctx.ownerId] = cart.filter((item) => item.id !== id);
    if (store.carts[ctx.ownerId].length === before) return json(res, 404, { error: 'Cart item not found' });
    saveStore();
    return json(res, 200, cartSummary(ctx.ownerId));
  }

  /* ---- checkout + orders ---- */

  /* ---- admin order and inventory management ---- */

  if (resource === 'admin' && rawId === 'orders' && method === 'GET') {
    const denied = adminDenied(ctx);
    if (denied) return json(res, ...denied);
    const requestedLimit = Number(url.searchParams.get('limit')) || 50;
    const limit = Math.max(1, Math.min(100, requestedLimit));
    const status = url.searchParams.get('status');
    const orders = store.orders.filter((order) => !status || order.status === status).slice(0, limit);
    return json(res, 200, { orders, count: orders.length });
  }

  if (resource === 'admin' && rawId === 'orders' && sub && (method === 'PATCH' || method === 'PUT')) {
    const denied = adminDenied(ctx);
    if (denied) return json(res, ...denied);
    const body = await readBody(req);
    const status = String(body.status || '');
    if (!ORDER_STATUSES.has(status)) {
      return json(res, 400, { error: `Status must be one of: ${[...ORDER_STATUSES].join(', ')}` });
    }
    const order = store.orders.find((candidate) => candidate.id === sub);
    if (!order) return json(res, 404, { error: 'Order not found' });
    const from = order.status;
    order.status = status;
    logSecurityEvent(req, 'admin_order_status', { userId: ctx.user.id, orderId: order.id, from, to: status });
    return json(res, 200, order);
  }

  if (resource === 'admin' && rawId === 'products' && sub && method === 'PATCH') {
    const denied = adminDenied(ctx);
    if (denied) return json(res, ...denied);
    const productId = Number(sub);
    const product = store.products.find((candidate) => candidate.id === productId);
    if (!product) return json(res, 404, { error: 'Product not found' });
    const body = await readBody(req);
    if (!Number.isSafeInteger(body.stock) || body.stock < 0 || body.stock > 1_000_000) {
      return json(res, 400, { error: 'Stock must be a whole number from 0 to 1,000,000' });
    }
    const from = product.stock;
    product.stock = body.stock;
    logSecurityEvent(req, 'admin_stock', { userId: ctx.user.id, productId, from, to: body.stock });
    return json(res, 200, { product });
  }

  if (resource === 'checkout' && method === 'POST') {
    const body = await readBody(req);
    const items = liveCartLines(ctx.ownerId); // charged at today's prices, not the add-to-cart price
    if (!items.length) return json(res, 400, { error: 'Your cart is empty' });

    // Security: verify stock at checkout (I1 - prevents oversold orders)
    for (const item of items) {
      const product = productsIndex.get(item.id);
      if (item.quantity > product.stock) return json(res, 400, { error: `Only ${product.stock} of ${product.name} left` });
    }

    const subtotal = Number(items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2));
    let discount = 0;
    let coupon = null;
    let couponCheck = null;
    if (body.code) {
      couponCheck = resolveCoupon(body.code, subtotal, ctx);
      if (couponCheck.error) return json(res, 400, { error: couponCheck.error });
      coupon = couponCheck.code;
      discount = couponCheck.discount;
    }
    const deliveryKey = DELIVERY[body.delivery] ? body.delivery : 'standard';
    const deliveryFee = deliveryKey === 'standard' ? (subtotal >= 200 ? 0 : DELIVERY.standard.fee) : DELIVERY[deliveryKey].fee;
    const shipping = couponCheck?.rule.type === 'shipping' ? 0 : deliveryFee;
    const savedAddress = body.addressId ? addressesFor(ctx.ownerId).find((a) => a.id === Number(body.addressId)) : null;
    const address = savedAddress || {
      name: String(body.address?.name || ctx.user?.name || 'Guest'),
      phone: String(body.address?.phone || ''),
      line1: String(body.address?.line1 || 'Address provided at checkout'),
      city: String(body.address?.city || ''),
    };
    const total = Number((subtotal - discount + shipping).toFixed(2));
    const pointsEarned = Math.floor(total);
    pointsFor(ctx.ownerId);
    store.points[ctx.ownerId] += pointsEarned;

    const order = {
      id: `TM${Date.now().toString(36).toUpperCase()}-${randomBytes(4).toString('hex')}`,
      ownerId: ctx.ownerId,
      ownerName: ctx.user?.name || 'Guest',
      createdAt: new Date().toISOString(),
      items,
      subtotal,
      coupon,
      discount,
      shippingAddress: address,
      delivery: { key: deliveryKey, label: DELIVERY[deliveryKey].label, fee: shipping },
      payment: String(body.payment || 'Card'),
      pointsEarned,
      shipping,
      total,
      status: 'Confirmed',
    };
    items.forEach((item) => {
      const product = productsIndex.get(item.id);
      if (product) product.stock = Math.max(0, product.stock - item.quantity);
    });
    if (couponCheck) markCouponUsed(couponCheck, ctx, order.id); // same tick as the check: no double spend
    store.orders.unshift(order);
    store.carts[ctx.ownerId] = [];
    saveStore();
    return json(res, 201, order);
  }

  if (resource === 'orders' && method === 'GET') {
    const orders = store.orders.filter((order) => order.ownerId === ctx.ownerId);
    // I5: compare string IDs (order.id is string, `id` from path is Number)
    if (id !== null) {
      const order = orders.find((o) => String(o.id) === String(id));
      return order ? json(res, 200, order) : json(res, 404, { error: 'Order not found' });
    }
    return json(res, 200, { orders, count: orders.length });
  }

  /* ---- visual search ---- */

  if (resource === 'visual-search' && method === 'POST') {
    // Checked before reading the body, so a flood of uploads costs almost nothing to refuse.
    const uploadWait = takeActionSlot(`upload:${clientIp(req)}`, UPLOAD_LIMIT);
    if (uploadWait) return tooMany(res, uploadWait, 'photo searches');
    const body = await readBody(req);
    const dataUrl = String(body.image || '');
    const match = dataUrl.match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return json(res, 400, { error: 'Please upload a PNG, JPG or WebP image' });
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > MAX_UPLOAD_BYTES) return json(res, 400, { error: 'Image must be under 2 MB' });
    if (!IMAGE_SIGNATURES[match[1]](buffer)) return json(res, 400, { error: 'That file is not a PNG, JPG or WebP image' });

    const extension = match[1] === 'jpeg' ? 'jpg' : match[1];
    const filename = `${Date.now().toString(36)}-${randomBytes(6).toString('hex')}.${extension}`;
    uploadsInProgress.add(filename);
    try {
      // Encrypted at rest when STORE_ENCRYPTION_KEY is set; written off the event loop.
      const stored = UPLOAD_KEYS.length ? security.encryptFile(buffer, UPLOAD_KEYS[0], filename) : buffer;
      await fs.promises.writeFile(path.join(UPLOAD_DIR, filename), stored, { mode: 0o600 });
    } finally {
      uploadsInProgress.delete(filename); // the search is saved below with no await in between
    }

    const palette = Array.isArray(body.palette) ? body.palette.slice(0, 5).map(String) : [];
    const category = String(body.category || '');
    const matches = store.products
      .map((p) => ({ ...p, score: matchScore(palette, category, p) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map(({ score, ...product }) => ({ score, ...product }));

    const search = {
      id: `VS${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString('hex').toUpperCase()}`,
      ownerId: ctx.ownerId,
      createdAt: new Date().toISOString(),
      imageUrl: `/uploads/${filename}`,
      palette,
      category,
      matches,
    };
    store.visualSearches.unshift(search);
    trimVisualSearches(); // enforce the cap now, deleting the oldest photos with their searches
    saveStore();
    return json(res, 201, search);
  }

  if (resource === 'visual-searches' && method === 'GET') {
    return json(res, 200, { searches: store.visualSearches.filter((s) => s.ownerId === ctx.ownerId).slice(0, 10) });
  }

  /* ---- wishlist ---- */

  if (resource === 'wishlist' && method === 'GET') {
    const ids = wishlistFor(ctx.ownerId);
    return json(res, 200, {
      ids,
      count: ids.length,
      products: ids.map((pid) => productsIndex.get(pid)).filter(Boolean).map(decorate),
    });
  }

  if (resource === 'wishlist' && method === 'POST') {
    const body = await readBody(req);
    const product = store.products.find((p) => p.id === Number(body.id));
    if (!product) return json(res, 404, { error: 'Product not found' });
    const ids = wishlistFor(ctx.ownerId);
    const index = ids.indexOf(product.id);
    if (index === -1) ids.push(product.id); else ids.splice(index, 1);
    saveStore();
    return json(res, 200, { saved: index === -1, count: ids.length, ids });
  }

  if (resource === 'wishlist' && id !== null && method === 'DELETE') {
    store.wishlists[ctx.ownerId] = wishlistFor(ctx.ownerId).filter((pid) => pid !== id);
    saveStore();
    return json(res, 200, { ids: store.wishlists[ctx.ownerId], count: store.wishlists[ctx.ownerId].length });
  }

  /* ---- recently viewed ---- */

  if (resource === 'recently-viewed' && method === 'GET') {
    const ids = (store.recentlyViewed[ctx.ownerId] || []).slice(0, 12);
    return json(res, 200, {
      products: ids.map((pid) => store.products.find((p) => p.id === pid)).filter(Boolean).map(decorate),
    });
  }

  if (resource === 'recently-viewed' && method === 'POST') {
    const body = await readBody(req);
    const pid = Number(body.id);
    if (!store.products.some((p) => p.id === pid)) return json(res, 404, { error: 'Product not found' });
    const ids = store.recentlyViewed[ctx.ownerId] || (store.recentlyViewed[ctx.ownerId] = []);
    const index = ids.indexOf(pid);
    if (index !== -1) ids.splice(index, 1);
    ids.unshift(pid);
    store.recentlyViewed[ctx.ownerId] = ids.slice(0, 12);
    saveStore();
    return json(res, 200, { ids: store.recentlyViewed[ctx.ownerId] });
  }

  /* ---- recommendations ---- */

  if (resource === 'recommendations' && method === 'GET') {
    const limit = Math.min(20, Number(url.searchParams.get('limit')) || 8);
    return json(res, 200, { products: recommend(ctx.ownerId, limit) });
  }

  /* ---- reviews ---- */

  if (resource === 'products' && id !== null && sub === 'reviews' && method === 'GET') {
    if (!store.products.some((p) => p.id === id)) return json(res, 404, { error: 'Product not found' });
    const reviews = store.reviews
      .filter((r) => r.productId === id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return json(res, 200, { reviews, ...reviewStats(id) });
  }

  if (resource === 'products' && id !== null && sub === 'reviews' && method === 'POST') {
    if (!ctx.user) return json(res, 401, { error: 'Sign in to write a review' });
    if (!productsIndex.has(id)) return json(res, 404, { error: 'Product not found' });
    const body = await readBody(req);
    const rating = Number(body.rating);
    const title = String(body.title || '').trim().slice(0, 80);
    const text = String(body.body || '').trim().slice(0, 600);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return json(res, 400, { error: 'Choose a rating from 1 to 5 stars' });
    if (!text) return json(res, 400, { error: 'Please write a short review' });
    const verified = store.orders.some((order) => order.ownerId === ctx.ownerId && order.items.some((item) => item.id === id));
    // One review per customer per product: writing again updates it, so nobody can stack ratings.
    const existing = store.reviews.find((r) => r.ownerId === ctx.ownerId && r.productId === id);
    if (existing) {
      Object.assign(existing, { rating, title, body: text, verified, ownerName: ctx.user.name, updatedAt: new Date().toISOString() });
      updateReviewStats(id);
      saveStore();
      return json(res, 200, { ...existing, updated: true });
    }
    const review = {
      id: `R${Date.now().toString(36).toUpperCase()}${randomBytes(3).toString('hex').toUpperCase()}`,
      productId: id,
      ownerId: ctx.ownerId,
      ownerName: ctx.user.name,
      rating,
      title,
      body: text,
      verified,
      createdAt: new Date().toISOString(),
    };
    store.reviews.unshift(review);
    updateReviewStats(id); // keep the cached rating/reviewCount in step
    saveStore();
    return json(res, 201, review);
  }

  /* ---- coupons ---- */

  // Public codes for everyone, plus the shopper's own unused reward codes. Reward rules stay private.
  if (resource === 'coupons' && method === 'GET') {
    return json(res, 200, {
      coupons: store.coupons.filter((c) => c.public),
      mine: (store.redemptions[ctx.ownerId] || []).filter((r) => !r.usedAt).map(({ code, label }) => ({ code, label })),
    });
  }

  if (resource === 'coupons' && rawId === 'validate' && method === 'POST') {
    const body = await readBody(req);
    return json(res, 200, couponFor(body.code, Number(body.subtotal) || 0, ctx));
  }

  /* ---- search suggestions + profile ---- */

  if (resource === 'suggestions' && method === 'GET') {
    const query = (url.searchParams.get('q') || '').trim().toLowerCase();
    const terms = new Set();
    store.products.forEach((p) => {
      [p.name, p.tag, p.brand, p.origin].forEach((value) => {
        if (!query || value.toLowerCase().includes(query)) terms.add(value);
      });
    });
    // GET is read-only: suggestions fire on every keystroke, so recording here would
    // fill trending with half-typed prefixes. Searches are recorded by POST /api/search.
    const counts = Object.values(store.searchHistory).flat().reduce((acc, entry) => {
      acc[entry.term] = (acc[entry.term] || 0) + 1;
      return acc;
    }, {});
    const trending = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([term]) => ({ term, trending: true }));
    return json(res, 200, { suggestions: [...terms].slice(0, 8).map((term) => ({ term })), trending });
  }

  // Record a search the shopper actually ran (submitted, or picked from suggestions).
  if (resource === 'search' && method === 'POST') {
    const { term } = await readBody(req);
    const clean = String(term || '').trim().toLowerCase().replace(/\s+/g, ' ');
    if (clean.length < 2 || clean.length > 60) return json(res, 400, { error: 'Search term must be 2–60 characters' });
    const history = store.searchHistory[ctx.ownerId] || [];
    store.searchHistory[ctx.ownerId] = [{ term: clean, createdAt: new Date().toISOString() }, ...history].slice(0, 20);
    saveStore();
    return json(res, 201, { ok: true });
  }

  if (resource === 'profile' && method === 'GET') {
    const orders = store.orders.filter((order) => order.ownerId === ctx.ownerId);
    const reviews = store.reviews.filter((review) => review.ownerId === ctx.ownerId);
    return json(res, 200, {
      user: publicUser(ctx.user),
      stats: {
        orders: orders.length,
        spent: Number(orders.reduce((sum, order) => sum + order.total, 0).toFixed(2)),
        reviews: reviews.length,
        wishlist: wishlistFor(ctx.ownerId).length,
        visualSearches: store.visualSearches.filter((s) => s.ownerId === ctx.ownerId).length,
        points: pointsFor(ctx.ownerId),
        addresses: addressesFor(ctx.ownerId).length,
      },
      reviews,
    });
  }

  /* ---- addresses ---- */

  if (resource === 'addresses' && method === 'GET') {
    const addresses = addressesFor(ctx.ownerId);
    return json(res, 200, {
      addresses,
      defaultId: addresses.find((a) => a.isDefault)?.id || addresses[0]?.id || null,
    });
  }

  if (resource === 'addresses' && method === 'POST') {
    const body = await readBody(req);
    const address = {
      id: Date.now(),
      name: String(body.name || '').trim(),
      phone: String(body.phone || '').trim(),
      line1: String(body.line1 || '').trim(),
      line2: String(body.line2 || '').trim(),
      city: String(body.city || '').trim(),
      region: String(body.region || '').trim(),
      postal: String(body.postal || '').trim(),
      isDefault: Boolean(body.isDefault),
    };
    if (!address.name || !address.phone || !address.line1) {
      return json(res, 400, { error: 'Name, phone and street address are required' });
    }
    if (['name', 'phone', 'line1', 'line2', 'city', 'region', 'postal'].some((field) => address[field].length > ADDRESS_FIELD_MAX)) {
      return json(res, 400, { error: `Each address field can be at most ${ADDRESS_FIELD_MAX} characters` });
    }
    const addresses = addressesFor(ctx.ownerId);
    if (addresses.length >= MAX_ADDRESSES) return json(res, 400, { error: `You can save up to ${MAX_ADDRESSES} addresses` });
    if (address.isDefault || !addresses.length) addresses.forEach((a) => { a.isDefault = false; });
    if (!addresses.length) address.isDefault = true;
    addresses.push(address);
    saveStore();
    return json(res, 201, address);
  }

  if (resource === 'addresses' && id !== null && method === 'PUT') {
    const address = addressesFor(ctx.ownerId).find((a) => a.id === id);
    if (!address) return json(res, 404, { error: 'Address not found' });
    const body = await readBody(req);
    ['name', 'phone', 'line1', 'line2', 'city', 'region', 'postal'].forEach((key) => {
      if (body[key] !== undefined) address[key] = String(body[key]).trim();
    });
    if (body.isDefault) addressesFor(ctx.ownerId).forEach((a) => { a.isDefault = a.id === id; });
    saveStore();
    return json(res, 200, address);
  }

  if (resource === 'addresses' && id !== null && method === 'DELETE') {
    const addresses = addressesFor(ctx.ownerId);
    const before = addresses.length;
    store.addresses[ctx.ownerId] = addresses.filter((a) => a.id !== id);
    if (store.addresses[ctx.ownerId].length === before) return json(res, 404, { error: 'Address not found' });
    if (!store.addresses[ctx.ownerId].some((a) => a.isDefault) && store.addresses[ctx.ownerId].length) {
      store.addresses[ctx.ownerId][0].isDefault = true;
    }
    saveStore();
    return json(res, 200, { addresses: store.addresses[ctx.ownerId] });
  }

  /* ---- loyalty points ---- */

  if (resource === 'rewards' && method === 'GET') {
    return json(res, 200, {
      points: pointsFor(ctx.ownerId),
      rewards: REWARDS,
      redeemed: store.redemptions[ctx.ownerId] || [],
    });
  }

  if (resource === 'rewards' && rawId === 'redeem' && method === 'POST') {
    if (!ctx.user) return json(res, 401, { error: 'Sign in to redeem points' });
    const body = await readBody(req);
    const reward = REWARDS.find((r) => r.id === body.rewardId);
    if (!reward) return json(res, 404, { error: 'Reward not found' });
    if (pointsFor(ctx.ownerId) < reward.cost) {
      return json(res, 400, { error: `You need ${reward.cost} points — you have ${pointsFor(ctx.ownerId)}` });
    }
    store.points[ctx.ownerId] -= reward.cost;
    const redeemed = store.redemptions[ctx.ownerId] || (store.redemptions[ctx.ownerId] = []);
    // A personal single-use code: worthless to anyone else, and spent once used at checkout.
    const entry = {
      id: reward.id,
      template: reward.code,
      code: personalCouponCode(reward.code),
      label: reward.label,
      createdAt: new Date().toISOString(),
      usedAt: null,
    };
    redeemed.unshift(entry);
    saveStore();
    return json(res, 200, { code: entry.code, label: entry.label, points: store.points[ctx.ownerId] });
  }

  /* ---- admin dashboard ---- */

  if (resource === 'admin') {
    const denied = adminDenied(ctx);
    if (denied) return json(res, ...denied);
  }

  if (resource === 'admin' && rawId === 'stats' && method === 'GET') {
    const revenue = Number(store.orders.reduce((sum, o) => sum + o.total, 0).toFixed(2));
    const rated = store.products.map(decorate).filter((p) => p.reviewCount);
    const avgRating = rated.length ? Number((rated.reduce((sum, p) => sum + p.rating, 0) / rated.length).toFixed(1)) : 0;
    return json(res, 200, {
      users: store.users.length,
      orders: store.orders.length,
      revenue,
      products: store.products.length,
      lowStock: store.products.filter((p) => p.stock < 10).length,
      reviews: store.reviews.length,
      avgRating,
      recentOrders: store.orders.slice(0, 6),
      topProducts: rated.sort((a, b) => b.rating - a.rating).slice(0, 5),
    });
  }

  if (resource === 'admin' && rawId === 'products' && method === 'GET') {
    return json(res, 200, { products: store.products.map(decorate) });
  }

  if (resource === 'admin' && rawId === 'products' && method === 'POST') {
    const body = await readBody(req);
    const name = String(body.name || '').trim();
    const price = Number(body.price);
    if (!name || !Number.isFinite(price) || price < 0) {
      return json(res, 400, { error: 'A name and a valid price are required' });
    }
    const product = {
      id: Math.max(0, ...store.products.map((p) => p.id)) + 1,
      name,
      price,
      tag: String(body.tag || 'General'),
      origin: String(body.origin || 'China'),
      brand: String(body.brand || 'Tmall'),
      stock: Math.max(0, Number(body.stock) || 0),
      new: Boolean(body.new),
      global: Boolean(body.global),
      colors: Array.isArray(body.colors) && body.colors.length ? body.colors.slice(0, 3).map(String) : ['#cccccc'],
      description: String(body.description || 'A quality pick from Tmall.'),
      img: String(body.img || 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=460&h=460&fit=crop'),
    };
    store.products.unshift(product);
    productsIndex.set(product.id, product);
    saveStore();
    logSecurityEvent(req, 'admin_product_created', { userId: ctx.user.id, productId: product.id });
    return json(res, 201, decorate(product));
  }

  if (resource === 'admin' && rawId === 'products' && sub && (method === 'PUT' || method === 'DELETE')) {
    const targetId = Number(sub);
    const index = store.products.findIndex((p) => p.id === targetId);
    if (index === -1) return json(res, 404, { error: 'Product not found' });
    if (method === 'DELETE') {
      store.products.splice(index, 1);
      productsIndex.delete(targetId);
      reviewStatsMap.delete(targetId);
      logSecurityEvent(req, 'admin_product_deleted', { userId: ctx.user.id, productId: targetId });
      return json(res, 200, { ok: true });
    }
    const body = await readBody(req);
    ['name', 'tag', 'origin', 'brand', 'description', 'img'].forEach((key) => {
      if (body[key] !== undefined) store.products[index][key] = String(body[key]);
    });
    if (body.price !== undefined) store.products[index].price = Math.max(0, Number(body.price) || 0);
    if (body.stock !== undefined) store.products[index].stock = Math.max(0, Number(body.stock) || 0);
    if (body.new !== undefined) store.products[index].new = Boolean(body.new);
    if (body.global !== undefined) store.products[index].global = Boolean(body.global);
    if (Array.isArray(body.colors)) store.products[index].colors = body.colors.slice(0, 3).map(String);
    logSecurityEvent(req, 'admin_product_updated', { userId: ctx.user.id, productId: targetId });
    return json(res, 200, decorate(store.products[index]));
  }

  if (resource === 'admin' && rawId === 'security-events' && method === 'GET') {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
    const { intact, brokenAt } = security.verifyEventChain(store.securityEvents, AUDIT_KEY);
    return json(res, 200, {
      intact,
      brokenAt,
      total: store.securityEvents.length,
      events: store.securityEvents.slice(-limit).reverse().map(({ prev, mac, ...event }) => event),
    });
  }

  if (resource === 'admin' && rawId === 'users' && method === 'GET') {
    const users = store.users.map((user) => {
      const ownerId = `u_${user.id}`;
      const orders = store.orders.filter((o) => o.ownerId === ownerId);
      return {
        ...publicUser(user),
        joined: user.createdAt,
        orders: orders.length,
        spent: Number(orders.reduce((sum, o) => sum + o.total, 0).toFixed(2)),
        points: store.points[ownerId] || 0,
      };
    });
    return json(res, 200, { users });
  }

  if (resource === 'legal' && method === 'GET') {
    return json(res, 200, {
      disclaimer: 'This is an independent student demo store built for learning. It is not affiliated with, endorsed by or operated by Tmall, Alibaba Group or any of their companies. Product names and brands shown belong to their owners. No real orders are delivered and no payments are taken.',
      effectiveDate: '2026-12-12',
    });
  }

  return json(res, 404, { error: 'Endpoint not found' });
}

/* ---------- static files ---------- */

function serveStatic(req, res, url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { res.writeHead(400).end('Bad request'); return; }
  if (pathname === '/') {
    res.writeHead(302, { Location: '/src/index.html' }).end();
    return;
  }

  // Security: serve an ALLOWLIST — the storefront (src/), the entry page and uploaded search
  // images — and nothing else. The old blocklist compared 'data' case-sensitively, so on
  // case-insensitive disks (macOS, Windows) /DATA/store.json and /SERVER.JS were downloadable.
  let base;
  let relative;
  if (pathname === '/index.html') {
    base = ROOT;
    relative = 'index.html';
  } else if (pathname.startsWith('/src/')) {
    base = PUBLIC_DIR;
    relative = pathname.slice('/src/'.length);
  } else if (pathname.startsWith('/uploads/')) {
    base = UPLOAD_DIR;
    relative = pathname.slice('/uploads/'.length);
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
    return;
  }
  const filePath = path.resolve(base, relative);
  // Refuse anything that resolves outside its folder (e.g. /src/..%2f..%2fdata/store.json)
  if (!filePath.startsWith(base + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  if (base === UPLOAD_DIR) {
    serveUpload(res, filePath, path.basename(filePath));
    return;
  }

  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    securityHeaders(res);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    // Security: handle stream errors to prevent process crash (S8)
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.writableEnded) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('File not available');
      }
      stream.destroy();
    });
    res.on('error', () => stream.destroy());
    stream.pipe(res);
  });
}

// Photos are at most 2 MB, so they are read whole and decrypted in memory when encrypted.
function serveUpload(res, filePath, name) {
  fs.promises.readFile(filePath).then((buffer) => {
    let body = buffer;
    if (security.isEncryptedFile(buffer)) {
      try { body = security.decryptFile(buffer, UPLOAD_KEYS, name).plain; }
      catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found'); return; }
    }
    securityHeaders(res);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'private, max-age=3600',
      'Content-Length': body.length,
    });
    res.end(body);
  }).catch(() => {
    if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  });
}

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
  removeOrphanUploads().catch((error) => console.error('Upload cleanup failed:', error));
  encryptExistingUploads().catch((error) => console.error('Upload encryption failed:', error));
});

/* ---------- shutdown: never lose the last changes ---------- */

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received: saving data and stopping`);
  server.close(); // stop accepting connections
  while (writing) await writing; // let an in-flight write finish first
  try {
    writeStoreSync();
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
  try { writeStoreSync(); } catch (saveError) { console.error('Emergency save failed:', saveError); }
  process.exit(1);
});
