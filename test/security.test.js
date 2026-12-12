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
