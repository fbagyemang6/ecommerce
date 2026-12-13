'use strict';

// Unit tests for lib/security.js. Run with: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, scryptSync } = require('node:crypto');
const security = require('../lib/security');

// Exactly how the server hashed passwords before the scrypt$ format.
function legacyHash(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}

test('hashes passwords in the versioned scrypt format and verifies them', async () => {
  const stored = await security.hashPassword('correct horse battery staple');
  assert.match(stored, /^\$scrypt\$ln=14,r=8,p=5\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
  assert.equal(await security.verifyPassword('correct horse battery staple', stored), true);
  assert.equal(await security.verifyPassword('correct horse battery stapler', stored), false);
  assert.equal(security.needsRehash(stored), false);
});

test('salts every hash, so equal passwords never produce equal hashes', async () => {
  assert.notEqual(await security.hashPassword('same-password'), await security.hashPassword('same-password'));
});

test('sync and async hashing produce interchangeable hashes', async () => {
  const stored = security.hashPasswordSync('admin-password-123');
  assert.equal(await security.verifyPassword('admin-password-123', stored), true);
});

test('still accepts hashes made by the previous version, and flags them for upgrade', async () => {
  const stored = legacyHash('secret1');
  assert.equal(await security.verifyPassword('secret1', stored), true);
  assert.equal(await security.verifyPassword('secret2', stored), false);
  assert.equal(security.needsRehash(stored), true);
});

test('treats differently-encoded but identical Unicode passwords as the same', async () => {
  const stored = await security.hashPassword('café'); // é as one code point
  assert.equal(await security.verifyPassword('café', stored), true); // e + combining accent
});

test('rejects malformed or tampered hashes without throwing', async () => {
  const good = await security.hashPassword('pw-123456');
  const cases = [
    '', 'abc', null, undefined, '$scrypt$', 'nothex:nothex', `${'a'.repeat(32)}:abcd`,
    '$scrypt$ln=99,r=8,p=5$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaA', // cost out of bounds
    good.replace('ln=14', 'ln=15'), // parameters edited
    good.slice(0, -4) + 'AAAA', // hash edited
  ];
  for (const stored of cases) {
    assert.equal(await security.verifyPassword('pw-123456', stored), false, `accepted ${stored}`);
  }
  assert.equal(security.needsRehash('garbage'), true);
});

test('session tokens are long, random and stored only as a SHA-256 digest', () => {
  const token = security.newSessionToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/); // 32 random bytes, cookie-safe
  assert.notEqual(security.newSessionToken(), token);
  const digest = security.hashSessionToken(token);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(security.hashSessionToken(token), digest);
  assert.notEqual(digest, token);
});

test('parses encryption keys given as hex or base64, and rejects weak ones', () => {
  const raw = randomBytes(32);
  assert.equal(security.parseEncryptionKey(''), null);
  assert.equal(security.parseEncryptionKey(undefined), null);
  assert.deepEqual(security.parseEncryptionKey(raw.toString('hex')), raw);
  assert.deepEqual(security.parseEncryptionKey(raw.toString('base64')), raw);
  assert.deepEqual(security.parseEncryptionKey(raw.toString('base64url')), raw);
  assert.throws(() => security.parseEncryptionKey('my secret passphrase'), /32 random bytes/);
  assert.throws(() => security.parseEncryptionKey(randomBytes(31).toString('base64')), /32 random bytes/);
});

test('encrypts the store with AES-256-GCM and decrypts it with the same key', () => {
  const key = randomBytes(32);
  const plaintext = JSON.stringify({ users: [{ email: 'ama@example.com' }] });
  const file = security.encryptStore(plaintext, key);
  assert.equal(file.includes('ama@example.com'), false);
  const envelope = JSON.parse(file);
  assert.equal(security.isEncryptedStore(envelope), true);
  assert.equal(security.isEncryptedStore({ users: [] }), false);
  assert.equal(security.decryptStore(envelope, key), plaintext);
  // A fresh nonce per save: the same data never encrypts to the same bytes twice
  assert.notEqual(JSON.parse(security.encryptStore(plaintext, key)).data, envelope.data);
});

test('refuses to decrypt with a missing or wrong key, or after tampering', () => {
  const key = randomBytes(32);
  const envelope = JSON.parse(security.encryptStore('{"orders":[]}', key));
  assert.throws(() => security.decryptStore(envelope, null), /is encrypted/);
  assert.throws(() => security.decryptStore(envelope, randomBytes(32)), /not the key/);
  const flipped = Buffer.from(envelope.data, 'base64');
  flipped[0] ^= 1;
  assert.throws(() => security.decryptStore({ ...envelope, data: flipped.toString('base64') }, key), /integrity/);
  assert.throws(() => security.decryptStore({ ...envelope, tag: randomBytes(16).toString('base64') }, key), /integrity/);
  assert.throws(() => security.decryptStore({ ...envelope, tag: envelope.tag.slice(0, 8) }, key), /integrity/);
});

test('decrypts with the previous key during a rotation, and names the problem otherwise', () => {
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  const envelope = JSON.parse(security.encryptStore('{"a":1}', oldKey));
  assert.equal(security.decryptStore(envelope, [newKey, oldKey]), '{"a":1}');
  assert.throws(() => security.decryptStore(envelope, [newKey]), /STORE_ENCRYPTION_KEY is not the key/);
  assert.throws(() => security.decryptStore(envelope, [newKey, randomBytes(32)]), /Neither/);
});

test('password policy: length, common passwords, repetition, and the account owner\'s own details', () => {
  assert.match(security.passwordProblem('abc123'), /at least 8/);
  assert.match(security.passwordProblem('Password123'), /too common/);
  assert.match(security.passwordProblem('zzzzzzzzzz'), /repetitive/);
  assert.match(security.passwordProblem('kwame-2026!', { email: 'kwame@example.com' }), /name or email/);
  assert.equal(security.passwordProblem('blue-river-42', { email: 'kwame@example.com', name: 'Kwame' }), null);
});

test('security log chain: any edit, removal or reordering is detected', () => {
  const key = security.auditKey(randomBytes(32));
  const build = () => ['sign_in', 'sign_in_failed', 'admin_stock', 'sign_out']
    .reduce((log, type, i) => [...log, security.sealEvent(log, { at: `t${i}`, type }, key)], []);
  assert.deepEqual(security.verifyEventChain(build(), key), { intact: true, brokenAt: null });

  const edited = build(); edited[2].type = 'nothing_happened';
  assert.equal(security.verifyEventChain(edited, key).brokenAt, 2);
  const removed = build(); removed.splice(1, 1);
  assert.equal(security.verifyEventChain(removed, key).brokenAt, 1);
  const swapped = build(); [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  assert.equal(security.verifyEventChain(swapped, key).intact, false);
  // Trimming the oldest entries (the size cap) is not tampering.
  assert.equal(security.verifyEventChain(build().slice(2), key).intact, true);
  // Without the key, a forger cannot produce a chain that verifies.
  const forged = build().reduce((log, e) => [...log, security.sealEvent(log, { at: e.at, type: e.type }, security.auditKey(randomBytes(32)))], []);
  assert.equal(security.verifyEventChain(forged, key).intact, false);
});

test('authenticator codes match the RFC 6238 test vectors, allow 30 s of drift, and refuse replays', () => {
  const secret = security.base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(security.totpCode(secret, Math.floor(59 / 30)), '287082');
  assert.equal(security.totpCode(secret, Math.floor(1111111109 / 30)), '081804');
  assert.equal(security.totpCode(secret, Math.floor(2000000000 / 30)), '279037');
  const now = 1_700_000_000_000;
  const step = security.totpCounter(now);
  const code = security.totpCode(secret, step - 1);
  assert.equal(security.verifyTotp(secret, code, { now }), step - 1, '30 s old code refused');
  assert.equal(security.verifyTotp(secret, code, { now, lastCounter: step - 1 }), null, 'replay accepted');
  assert.equal(security.verifyTotp(secret, security.totpCode(secret, step - 2), { now }), null, '60 s old code accepted');
  assert.equal(security.verifyTotp(secret, 'abcdef', { now }), null);
  assert.match(security.otpauthUri(secret, 'ama@example.com', 'Tmall Demo'), /^otpauth:\/\/totp\/Tmall%20Demo%3Aama%40example\.com\?secret=[A-Z2-7]+&issuer=Tmall\+Demo/);
});

test('backup codes are random, readable, and compared ignoring case and dashes', () => {
  const codes = security.newBackupCodes();
  assert.equal(new Set(codes).size, 10);
  codes.forEach((code) => assert.match(code, /^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/));
  assert.equal(security.normalizeBackupCode(' K7M2X-9QAHD '), 'k7m2x9qahd');
});

test('uploaded files: encrypted with the name bound in, readable with the previous key', () => {
  const oldKey = security.uploadKey(randomBytes(32));
  const newKey = security.uploadKey(randomBytes(32));
  const sealed = security.encryptFile(Buffer.from('photo bytes'), oldKey, 'a-0123456789ab.png');
  assert.equal(security.isEncryptedFile(sealed), true);
  assert.equal(security.isEncryptedFile(Buffer.from('\x89PNG plain file contents here, long enough')), false);
  const opened = security.decryptFile(sealed, [newKey, oldKey], 'a-0123456789ab.png');
  assert.equal(opened.plain.toString(), 'photo bytes');
  assert.equal(opened.key, oldKey);
  assert.throws(() => security.decryptFile(sealed, [newKey, oldKey], 'b-0123456789ab.png'));
  assert.throws(() => security.decryptFile(sealed, [newKey], 'a-0123456789ab.png'), /No key/);
});
