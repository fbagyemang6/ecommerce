'use strict';

/**
 * Cryptography helpers for the Tmall clone backend. Zero dependencies: node:crypto only.
 *
 * - Passwords: scrypt with OWASP-recommended cost (N=2^14, r=8, p=5), stored in a
 *   self-describing PHC-style string so the cost can be raised later. Hashes made by
 *   older versions ("salt:hash") still verify and report needsRehash() = true.
 * - Session tokens: 256 random bits for the cookie; only their SHA-256 is stored.
 * - Data at rest: optional AES-256-GCM encryption of the whole store file, with key rotation.
 * - Password policy: length plus a blocklist of the most-guessed passwords (NIST SP 800-63B).
 * - Security event log: each entry is sealed with an HMAC over the previous one, so editing,
 *   removing or reordering entries breaks the chain and is detected.
 * - Uploaded photos: AES-256-GCM per file, with the file name bound in as associated data.
 * - Two-factor sign-in: TOTP (RFC 6238, the codes authenticator apps show) and one-use backup codes.
 */

const {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scrypt, scryptSync, timingSafeEqual,
} = require('node:crypto');
const { promisify } = require('node:util');

const scryptAsync = promisify(scrypt);

/* ---------- passwords ---------- */

// OWASP Password Storage Cheat Sheet lists N=2^14, r=8, p=5 as equivalent in strength to
// its N=2^17, p=1 baseline while needing 16 MiB per hash instead of 128 MiB.
const SCRYPT = { ln: 14, r: 8, p: 5 };
const SALT_BYTES = 16;
const HASH_BYTES = 32;
// Hashes from before this format: hex salt (used as a string), hex 64-byte key, Node defaults.
const LEGACY = { N: 2 ** 14, r: 8, p: 1, keylen: 64 };

function scryptOptions({ ln, r, p }) {
  const N = 2 ** ln;
  return { N, r, p, maxmem: 256 * N * r }; // scrypt needs ~128*N*r bytes; allow headroom
}

function b64(buffer) {
  return buffer.toString('base64').replace(/=+$/, '');
}

function encodeHash(params, salt, hash) {
  return `$scrypt$ln=${params.ln},r=${params.r},p=${params.p}$${b64(salt)}$${b64(hash)}`;
}

// Parses "$scrypt$ln=14,r=8,p=5$<salt>$<hash>"; returns null for anything else.
function parseHash(stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 5 || parts[0] !== '' || parts[1] !== 'scrypt') return null;
  const params = Object.fromEntries(parts[2].split(',').map((pair) => {
    const [key, value] = pair.split('=');
    return [key, Number(value)];
  }));
  const { ln, r, p } = params;
  // Bounds keep a damaged or tampered store from requesting absurd amounts of memory/CPU.
  const ok = [ln, r, p].every(Number.isInteger) && ln >= 10 && ln <= 20 && r >= 1 && r <= 32 && p >= 1 && p <= 16;
  if (!ok) return null;
  const salt = Buffer.from(parts[3], 'base64');
  const hash = Buffer.from(parts[4], 'base64');
  if (salt.length < 8 || hash.length < 16) return null;
  return { params: { ln, r, p }, salt, hash };
}

// NFKC so the same password typed on different keyboards/OSes hashes the same (NIST SP 800-63B).
function normalize(password) {
  return String(password).normalize('NFKC');
}

async function hashPassword(password) {
  const salt = randomBytes(SALT_BYTES);
  const hash = await scryptAsync(normalize(password), salt, HASH_BYTES, scryptOptions(SCRYPT));
  return encodeHash(SCRYPT, salt, hash);
}

// For startup work only (admin account, dummy hash): blocks the event loop while it runs.
function hashPasswordSync(password) {
  const salt = randomBytes(SALT_BYTES);
  const hash = scryptSync(normalize(password), salt, HASH_BYTES, scryptOptions(SCRYPT));
  return encodeHash(SCRYPT, salt, hash);
}

// Never throws: malformed hashes simply fail. Runs scrypt off the event loop.
async function verifyPassword(password, stored) {
  try {
    const parsed = parseHash(stored);
    if (parsed) {
      const actual = await scryptAsync(normalize(password), parsed.salt, parsed.hash.length, scryptOptions(parsed.params));
      return timingSafeEqual(actual, parsed.hash);
    }
    const [salt, hex] = String(stored).split(':');
    if (!salt || !/^[0-9a-f]+$/i.test(hex || '')) return false;
    const expected = Buffer.from(hex, 'hex');
    if (expected.length !== LEGACY.keylen) return false;
    // Legacy hashes were made from the raw password with the hex salt passed as a string.
    const actual = await scryptAsync(String(password), salt, LEGACY.keylen, { N: LEGACY.N, r: LEGACY.r, p: LEGACY.p });
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

// True when a hash should be replaced at the next successful sign-in (old format or old cost).
function needsRehash(stored) {
  const parsed = parseHash(stored);
  return !parsed || parsed.params.ln < SCRYPT.ln || parsed.params.r < SCRYPT.r || parsed.params.p < SCRYPT.p
    || parsed.hash.length < HASH_BYTES;
}

/* ---------- session tokens ---------- */

function newSessionToken() {
  return randomBytes(32).toString('base64url');
}

// The store keeps only this digest, so a leaked store file holds no usable sessions.
// A fast hash is right here: tokens are 256 random bits, so there is nothing to brute-force.
function hashSessionToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

/* ---------- store encryption at rest ---------- */

const ENVELOPE_FORMAT = 'tmall-store/aes-256-gcm/v1';
const KEY_HELP = 'Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))"';

// Accepts 32 bytes as 64 hex characters or base64/base64url. Returns null when unset.
function parseEncryptionKey(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  const standard = text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const key = Buffer.from(standard, 'base64');
  // Node's base64 decoder skips invalid characters, so confirm the text round-trips.
  if (key.length === 32 && b64(key) === standard) return key;
  throw new Error(`STORE_ENCRYPTION_KEY must be 32 random bytes written as 64 hex characters or base64. ${KEY_HELP}`);
}

// Short fingerprint so a wrong key gets a clear message instead of a generic integrity failure.
function keyId(key) {
  return createHash('sha256').update('tmall-store-key-id:').update(key).digest('hex').slice(0, 16);
}

function isEncryptedStore(parsed) {
  return Boolean(parsed) && parsed.format === ENVELOPE_FORMAT && typeof parsed.data === 'string';
}

function encryptStore(plaintext, key) {
  const iv = randomBytes(12); // fresh 96-bit nonce for every save
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(ENVELOPE_FORMAT));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return JSON.stringify({
    format: ENVELOPE_FORMAT,
    keyId: keyId(key),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  });
}

// `keys` is the current key, or a list of keys to try (current first, then the previous one
// during a rotation). The envelope's keyId picks the right key without trial decryption.
function decryptStore(envelope, keys) {
  const candidates = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
  if (!candidates.length) throw new Error('data/store.json is encrypted: set STORE_ENCRYPTION_KEY to the key it was saved with.');
  const key = candidates.find((k) => keyId(k) === envelope.keyId);
  if (!key) {
    const which = candidates.length > 1 ? 'Neither STORE_ENCRYPTION_KEY nor STORE_ENCRYPTION_KEY_PREVIOUS is' : 'STORE_ENCRYPTION_KEY is not';
    throw new Error(`${which} the key data/store.json was encrypted with.`);
  }
  try {
    // authTagLength pins the tag to 16 bytes so a truncated tag can't weaken the check.
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(ENVELOPE_FORMAT));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('data/store.json failed its integrity check: it was modified or is corrupted.');
  }
}

/* ---------- password policy ---------- */

const MIN_PASSWORD_LENGTH = 8;
// The most common passwords in public breach corpora; attackers try these first.
const COMMON_PASSWORDS = new Set([
  '12345678', '123456789', '1234567890', '12345678910', '87654321', '11111111', '00000000',
  '88888888', '66666666', '123123123', '11223344', 'password', 'password1', 'password12',
  'password123', 'passw0rd', 'p@ssw0rd', 'qwertyui', 'qwerty123', 'qwertyuiop', '1q2w3e4r',
  '1qaz2wsx', 'zaq12wsx', 'abcd1234', 'abc12345', 'asdfghjk', 'iloveyou', 'sunshine',
  'princess', 'football', 'baseball', 'welcome1', 'letmein1', 'trustno1', 'superman',
  'whatever', 'computer', 'starwars', 'dragon123', 'monkey123', 'admin123', 'administrator',
  'changeme', 'shopping', 'tmall123', 'taobao123',
]);

// Returns why a new password is refused, or null when it is acceptable.
// Applies to new passwords only, so existing accounts keep signing in.
function passwordProblem(password, { email = '', name = '' } = {}) {
  const value = normalize(password);
  const lower = value.toLowerCase();
  if ([...value].length < MIN_PASSWORD_LENGTH) return `Password must be at least ${MIN_PASSWORD_LENGTH} characters`;
  if (new Set(lower).size < 3) return 'Password is too repetitive';
  if (COMMON_PASSWORDS.has(lower)) return 'That password is too common: choose one that is harder to guess';
  const local = String(email).toLowerCase().split('@')[0];
  if ((local.length >= 3 && lower.includes(local)) || (name && lower === String(name).toLowerCase())) {
    return 'Password must not contain your name or email';
  }
  return null;
}

/* ---------- tamper-evident security event log ---------- */

// The log key is derived from the store key (HKDF), so whoever lacks the key cannot forge
// a valid chain. Without a store key the chain still uses HMAC under a fixed label: it then
// catches accidental damage and naive edits, but not someone who recomputes every entry.
function auditKey(storeKey) {
  if (!storeKey) return Buffer.from('tmall-security-log/unkeyed');
  return Buffer.from(hkdfSync('sha256', storeKey, Buffer.alloc(0), 'tmall-security-log/v1', 32));
}

function eventMac(key, prevMac, event) {
  const { mac, ...fields } = event;
  return createHmac('sha256', key).update(prevMac || '').update('\n').update(JSON.stringify(fields)).digest('hex');
}

// Adds `prev` and `mac` to the event, chaining it to the last entry of `log`.
function sealEvent(log, event, key) {
  const prev = log.length ? log[log.length - 1].mac : '';
  const sealed = { ...event, prev };
  sealed.mac = eventMac(key, prev, sealed);
  return sealed;
}

// Checks every link. The oldest entry may point at one that was trimmed away by the size
// cap, so its `prev` is taken as given; every later entry must point at its predecessor.
// Returns { intact, brokenAt } where brokenAt is the index of the first bad entry.
function verifyEventChain(log, key) {
  for (let i = 0; i < log.length; i += 1) {
    const entry = log[i];
    const expectedPrev = i === 0 ? entry.prev : log[i - 1].mac;
    const expectedMac = eventMac(key, expectedPrev, entry);
    const macOk = typeof entry.mac === 'string' && entry.mac.length === expectedMac.length
      && timingSafeEqual(Buffer.from(entry.mac), Buffer.from(expectedMac));
    if (entry.prev !== expectedPrev || !macOk) return { intact: false, brokenAt: i };
  }
  return { intact: true, brokenAt: null };
}

/* ---------- uploaded files at rest ---------- */

// Encrypted upload layout: MAGIC | keyId (8 bytes) | iv (12) | tag (16) | ciphertext.
const FILE_MAGIC = Buffer.from('TMUP1\0');

// Separate key for files, derived from the store key, so one key never encrypts two kinds of data.
function uploadKey(storeKey) {
  return storeKey ? Buffer.from(hkdfSync('sha256', storeKey, Buffer.alloc(0), 'tmall-uploads/v1', 32)) : null;
}

function isEncryptedFile(buffer) {
  return buffer.length > FILE_MAGIC.length + 36 && buffer.subarray(0, FILE_MAGIC.length).equals(FILE_MAGIC);
}

function fileKeyId(buffer) {
  return buffer.subarray(FILE_MAGIC.length, FILE_MAGIC.length + 8).toString('hex');
}

// The file name is authenticated too, so swapping two encrypted files on disk is detected.
function encryptFile(plain, key, name) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(String(name)));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([FILE_MAGIC, Buffer.from(keyId(key), 'hex'), iv, cipher.getAuthTag(), data]);
}

// `keys` lists the keys to try (current first, then the previous one during a rotation).
// Returns { plain, key } or throws when no key fits or the file was altered.
function decryptFile(buffer, keys, name) {
  const id = fileKeyId(buffer);
  const key = (keys || []).filter(Boolean).find((k) => keyId(k) === id);
  if (!key) throw new Error('No key for this file');
  let offset = FILE_MAGIC.length + 8;
  const iv = buffer.subarray(offset, offset += 12);
  const tag = buffer.subarray(offset, offset += 16);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(String(name)));
  decipher.setAuthTag(tag);
  return { plain: Buffer.concat([decipher.update(buffer.subarray(offset)), decipher.final()]), key };
}

/* ---------- two-factor sign-in (TOTP, RFC 6238) ---------- */

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_MS = 30_000;

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index === -1) throw new Error('Invalid base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// 160-bit secret, the size RFC 4226 recommends for HMAC-SHA1.
function newTotpSecret() {
  return base32Encode(randomBytes(20));
}

function totpCode(secret, counter) {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secret)).update(message).digest();
  const offset = digest[digest.length - 1] & 15;
  const number = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return String(number).padStart(6, '0');
}

function totpCounter(now = Date.now()) {
  return Math.floor(now / TOTP_STEP_MS);
}

// Accepts the code for now, 30 s before or 30 s after (clock drift between phone and server).
// Returns the matching time step, or null. A step at or before `lastCounter` is refused, so
// a code that was already used (or seen over someone's shoulder) can't be used again.
function verifyTotp(secret, code, { now = Date.now(), lastCounter = -1, window = 1 } = {}) {
  const typed = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(typed)) return null;
  const current = totpCounter(now);
  for (let step = current - window; step <= current + window; step += 1) {
    if (step <= lastCounter) continue;
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(typed))) return step;
  }
  return null;
}

function otpauthUri(secret, account, issuer) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({ secret, issuer, algorithm: 'SHA1', digits: '6', period: '30' });
  return `otpauth://totp/${label}?${params}`;
}

// Ten one-use codes like "k7m2x-9qahd", for when the phone is lost. About 49 bits each; stored hashed
// with scrypt, like passwords, so a copy of the data file doesn't reveal them.
function newBackupCodes(count = 10) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o, 1/l/i look-alikes
  return Array.from({ length: count }, () => {
    const bytes = randomBytes(10);
    const chars = [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}

function normalizeBackupCode(code) {
  return String(code || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

module.exports = {
  uploadKey,
  isEncryptedFile,
  encryptFile,
  decryptFile,
  newTotpSecret,
  totpCode,
  totpCounter,
  verifyTotp,
  otpauthUri,
  newBackupCodes,
  normalizeBackupCode,
  base32Encode,
  base32Decode,
  keyId,
  MIN_PASSWORD_LENGTH,
  passwordProblem,
  auditKey,
  sealEvent,
  verifyEventChain,
  hashPassword,
  hashPasswordSync,
  verifyPassword,
  needsRehash,
  newSessionToken,
  hashSessionToken,
  parseEncryptionKey,
  isEncryptedStore,
  encryptStore,
  decryptStore,
};
