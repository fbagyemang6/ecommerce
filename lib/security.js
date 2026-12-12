'use strict';

/**
 * Cryptography helpers for the Tmall clone backend. Zero dependencies: node:crypto only.
 *
 * - Passwords: scrypt with OWASP-recommended cost (N=2^14, r=8, p=5), stored in a
 *   self-describing PHC-style string so the cost can be raised later. Hashes made by
 *   older versions ("salt:hash") still verify and report needsRehash() = true.
 * - Session tokens: 256 random bits for the cookie; only their SHA-256 is stored.
 * - Data at rest: optional AES-256-GCM encryption of the whole store file.
 */

const {
  createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, scryptSync, timingSafeEqual,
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

function decryptStore(envelope, key) {
  if (!key) throw new Error('data/store.json is encrypted: set STORE_ENCRYPTION_KEY to the key it was saved with.');
  if (envelope.keyId !== keyId(key)) {
    throw new Error('STORE_ENCRYPTION_KEY is not the key data/store.json was encrypted with.');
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

module.exports = {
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
