'use strict';

// Integration tests: start the real server against a temporary DATA_DIR and use it over HTTP.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, scryptSync } = require('node:crypto');
const security = require('../lib/security');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');

function tempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmall-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function serverEnv(dataDir, extra = {}) {
  const env = { ...process.env, PORT: '0', DATA_DIR: dataDir, ...extra };
  for (const key of ['STORE_ENCRYPTION_KEY', 'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'ORIGIN_WHITELIST', 'NODE_ENV']) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

// Starts the server; resolves once it is listening. stop(signal) resolves with the exit code.
function startServer(t, dataDir, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env: serverEnv(dataDir, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const exited = new Promise((done) => child.once('exit', (code) => done(code)));
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/running at http:\/\/localhost:(\d+)/);
      if (match) {
        resolve({
          base: `http://localhost:${match[1]}`,
          stop: (signal = 'SIGTERM') => { child.kill(signal); return exited; },
        });
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    exited.then((code) => reject(new Error(`server exited (${code}) before listening:\n${output}`)));
  });
}

// For configurations that must refuse to start.
function runUntilExit(dataDir, extraEnv) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER], { env: serverEnv(dataDir, extraEnv), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.once('exit', (code) => { clearTimeout(timer); resolve({ code, output }); });
  });
}

async function post(base, route, body, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  return fetch(`${base}${route}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

function sessionCookie(response) {
  const all = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || ''];
  const line = all.find((value) => value.startsWith('tmall_session='));
  return line ? line.split(';')[0] : null;
}

const readStore = (dataDir) => fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8');

function seedStore(dataDir, overrides) {
  const store = {
    products: JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'products.json'), 'utf8')),
    users: [], sessions: {}, carts: {}, orders: [], visualSearches: [],
    ...overrides,
  };
  fs.writeFileSync(path.join(dataDir, 'store.json'), JSON.stringify(store));
}

test('serves only the storefront: the data file and server code are never downloadable', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const blocked = [
    '/data/store.json', '/DATA/store.json', '/Data/store.json', '/server.js', '/SERVER.JS',
    '/lib/security.js', '/package.json', '/.git/config', '/test/server.test.js',
    '/src/..%2f..%2fdata/store.json', '/uploads/..%2fstore.json', '/SRC/index.html',
  ];
  for (const route of blocked) {
    const response = await fetch(`${app.base}${route}`);
    assert.notEqual(response.status, 200, `${route} was served`);
  }
  for (const route of ['/src/index.html', '/src/js/script.js', '/src/css/style.css', '/index.html']) {
    assert.equal((await fetch(`${app.base}${route}`)).status, 200, `${route} should be served`);
  }
  assert.equal((await fetch(`${app.base}/`, { redirect: 'manual' })).status, 302);
  await app.stop();
});

test('stores only hashes of session tokens, and saves on shutdown without waiting', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const response = await post(app.base, '/api/auth/register', { name: 'Ama', email: 'ama@example.com', password: 'secret12' });
  assert.equal(response.status, 201);
  const cookie = sessionCookie(response);
  assert.ok(cookie);
  const me = await (await fetch(`${app.base}/api/auth`, { headers: { Cookie: cookie } })).json();
  assert.equal(me.user.email, 'ama@example.com');

  // Stop immediately: the new account must already be on disk (no 1.5 s save window lost)
  assert.equal(await app.stop('SIGTERM'), 0);
  const text = readStore(dataDir);
  const store = JSON.parse(text);
  const token = cookie.slice('tmall_session='.length);
  assert.ok(store.users.some((u) => u.email === 'ama@example.com'));
  assert.equal(text.includes(token), false, 'raw session token found in the data file');
  assert.ok(store.sessions[security.hashSessionToken(token)]);
  assert.match(store.users[0].passwordHash, /^\$scrypt\$ln=14,r=8,p=5\$/);
});

test('saves on Ctrl+C too, and logging out removes the session', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const cookie = sessionCookie(await post(app.base, '/api/auth/register', { name: 'Kofi', email: 'kofi@example.com', password: 'secret12' }));
  assert.equal((await post(app.base, '/api/auth/logout', {}, cookie)).status, 200);
  const me = await (await fetch(`${app.base}/api/auth`, { headers: { Cookie: cookie } })).json();
  assert.equal(me.user, null);
  assert.equal(await app.stop('SIGINT'), 0);
  const store = JSON.parse(readStore(dataDir));
  assert.ok(store.users.some((u) => u.email === 'kofi@example.com'));
  assert.equal(Object.keys(store.sessions).length, 0);
});

test('upgrades data from the previous version: old sessions keep working, old hashes are replaced', async (t) => {
  const dataDir = tempDataDir(t);
  const salt = randomBytes(16).toString('hex');
  const legacyHash = `${salt}:${scryptSync('secret12', salt, 64).toString('hex')}`;
  const oldToken = randomBytes(24).toString('hex');
  seedStore(dataDir, {
    users: [{ id: 'u_old', name: 'Esi', email: 'esi@example.com', passwordHash: legacyHash, createdAt: new Date().toISOString() }],
    sessions: { [oldToken]: { userId: 'u_old', createdAt: new Date().toISOString() } },
    orders: Array.from({ length: 250 }, (_, i) => ({ id: `TM${i}`, ownerId: 'u_u_old', items: [], total: 1, status: 'Confirmed' })),
  });

  const app = await startServer(t, dataDir);
  const me = await (await fetch(`${app.base}/api/auth`, { headers: { Cookie: `tmall_session=${oldToken}` } })).json();
  assert.equal(me.user?.email, 'esi@example.com', 'existing sign-in was lost by the session migration');
  assert.equal((await post(app.base, '/api/auth/login', { email: 'esi@example.com', password: 'secret12' })).status, 200);
  await new Promise((done) => setTimeout(done, 1000)); // background rehash
  await app.stop();

  const text = readStore(dataDir);
  const store = JSON.parse(text);
  assert.match(store.users[0].passwordHash, /^\$scrypt\$ln=14,r=8,p=5\$/, 'legacy hash was not upgraded');
  assert.equal(text.includes(oldToken), false, 'raw legacy token still in the data file');
  assert.equal(store.sessionKeyFormat, 'sha256');
  assert.equal(store.orders.length, 250, 'orders were deleted');
});

test('wrong passwords and unknown emails are refused the same way', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  await post(app.base, '/api/auth/register', { name: 'Yaw', email: 'yaw@example.com', password: 'secret12' });
  const wrong = await post(app.base, '/api/auth/login', { email: 'yaw@example.com', password: 'nope-nope' });
  const unknown = await post(app.base, '/api/auth/login', { email: 'nobody@example.com', password: 'nope-nope' });
  const huge = await post(app.base, '/api/auth/login', { email: 'yaw@example.com', password: 'x'.repeat(10_000) });
  assert.deepEqual([wrong.status, unknown.status, huge.status], [401, 401, 401]);
  assert.deepEqual(await wrong.json(), await unknown.json());
  await app.stop();
});

test('encrypts the data file at rest when STORE_ENCRYPTION_KEY is set', async (t) => {
  const dataDir = tempDataDir(t);
  const key = randomBytes(32).toString('base64');

  // Start unencrypted, then switch the key on: the existing plaintext file is migrated.
  let app = await startServer(t, dataDir);
  await post(app.base, '/api/auth/register', { name: 'Abena', email: 'abena@example.com', password: 'secret12' });
  await app.stop();
  assert.ok(readStore(dataDir).includes('abena@example.com'));

  app = await startServer(t, dataDir, { STORE_ENCRYPTION_KEY: key });
  await app.stop();
  const text = readStore(dataDir);
  assert.equal(text.includes('abena@example.com'), false, 'email readable in the encrypted file');
  assert.equal(JSON.parse(text).format, 'tmall-store/aes-256-gcm/v1');
  assert.equal((fs.statSync(path.join(dataDir, 'store.json')).mode & 0o777).toString(8), '600');

  app = await startServer(t, dataDir, { STORE_ENCRYPTION_KEY: key });
  assert.equal((await post(app.base, '/api/auth/login', { email: 'abena@example.com', password: 'secret12' })).status, 200);
  await app.stop();

  const noKey = await runUntilExit(dataDir, {});
  assert.equal(noKey.code, 1);
  assert.match(noKey.output, /is encrypted: set STORE_ENCRYPTION_KEY/);
  const wrongKey = await runUntilExit(dataDir, { STORE_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  assert.equal(wrongKey.code, 1);
  assert.match(wrongKey.output, /not the key/);
  const weakKey = await runUntilExit(dataDir, { STORE_ENCRYPTION_KEY: 'hunter2' });
  assert.equal(weakKey.code, 1);
  assert.match(weakKey.output, /32 random bytes/);
});
