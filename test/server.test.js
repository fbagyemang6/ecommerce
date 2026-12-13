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
const storage = require('../lib/db');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');

function tempDataDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmall-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function serverEnv(dataDir, extra = {}) {
  const env = { ...process.env, PORT: '0', DATA_DIR: dataDir, ...extra };
  for (const key of ['STORE_ENCRYPTION_KEY', 'STORE_ENCRYPTION_KEY_PREVIOUS', 'TRUST_PROXY', 'ADMIN_2FA', 'PUBLIC_URL', 'ADMIN_EMAIL', 'ADMIN_PASSWORD', 'ORIGIN_WHITELIST', 'NODE_ENV']) {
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
          output: () => output,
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

const STORE_DB = (dataDir) => path.join(dataDir, 'store.db');

// The saved data, read back through the same storage code the server uses.
function readStore(dataDir, key) {
  const db = storage.open(STORE_DB(dataDir), { key: key ? security.parseEncryptionKey(key) : null });
  try { return db.load(); } finally { db.close(); }
}

// Changes saved data behind the server's back (e.g. to simulate tampering).
function editStore(dataDir, change) {
  const db = storage.open(STORE_DB(dataDir));
  try {
    const data = db.load();
    change(data);
    db.save(data);
  } finally { db.close(); }
}

// Every byte of the database files, to prove a secret is not stored anywhere in them.
function rawStore(dataDir) {
  return ['', '-wal'].map((side) => STORE_DB(dataDir) + side)
    .filter((file) => fs.existsSync(file))
    .map((file) => fs.readFileSync(file).toString('latin1'))
    .join('');
}

// The encrypted rows' key fingerprints (empty set when the data is stored in the clear).
function rowKeyIds(dataDir) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(STORE_DB(dataDir), { readOnly: true });
  try {
    return new Set(db.prepare('SELECT data FROM records').all().map(({ data }) => {
      const buffer = Buffer.from(data);
      return security.isEncryptedFile(buffer) ? buffer.subarray(6, 14).toString('hex') : 'plain';
    }));
  } finally { db.close(); }
}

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
    '/data/store.json', '/DATA/store.json', '/Data/store.json', '/data/store.db', '/data/store.db-wal', '/server.js', '/SERVER.JS',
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
  const text = rawStore(dataDir);
  const store = readStore(dataDir);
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
  const store = readStore(dataDir);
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

  const text = rawStore(dataDir);
  const store = readStore(dataDir);
  assert.match(store.users[0].passwordHash, /^\$scrypt\$ln=14,r=8,p=5\$/, 'legacy hash was not upgraded');
  assert.equal(text.includes(oldToken), false, 'raw legacy token still in the data file');
  assert.equal(store.sessionKeyFormat, 'sha256');
  assert.equal(store.orders.length, 250, 'orders were deleted');
  // The old store.json was imported into store.db once, and set aside rather than deleted.
  assert.equal(fs.existsSync(path.join(dataDir, 'store.json')), false);
  assert.ok(fs.existsSync(path.join(dataDir, 'store.json.imported')));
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
  assert.ok(rawStore(dataDir).includes('abena@example.com'));

  app = await startServer(t, dataDir, { STORE_ENCRYPTION_KEY: key });
  await app.stop();
  assert.equal(rawStore(dataDir).includes('abena@example.com'), false, 'email readable in the encrypted file');
  const recordKey = storage.recordKey(security.parseEncryptionKey(key));
  assert.deepEqual([...rowKeyIds(dataDir)], [security.keyId(recordKey)], 'some rows are not encrypted');
  assert.equal((fs.statSync(STORE_DB(dataDir)).mode & 0o777).toString(8), '600');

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

/* ---------- limits, uploads, reviews, coupons and cart prices ---------- */

const PNG_1PX = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const seedProducts = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'products.json'), 'utf8'));
const uploadFile = (prefix, extension = 'png') => `${prefix}-${randomBytes(6).toString('hex')}.${extension}`;

async function getJson(base, route, cookie) {
  return (await fetch(`${base}${route}`, { headers: cookie ? { Cookie: cookie } : {} })).json();
}

// Polls until check() is true, for work the server finishes in the background.
async function waitFor(check, what, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

async function signUp(base, name, email) {
  const response = await post(base, '/api/auth/register', { name, email, password: 'secret12' });
  assert.equal(response.status, 201, `sign-up for ${email}`);
  return sessionCookie(response);
}

const seededUser = (id, name) => ({
  id, name, email: `${id}@example.com`, passwordHash: security.hashPasswordSync('secret12'), createdAt: new Date().toISOString(),
});

// What an authenticator app would show `offset` steps (30 s each) from now.
const totpNow = (secret, offset = 0) => security.totpCode(secret, security.totpCounter() + offset);

// Turns on two-factor sign-in for the signed-in account; the session counts as verified.
async function enableTwoFactor(base, cookie) {
  const setup = await (await post(base, '/api/auth/2fa/setup', {}, cookie)).json();
  const enabled = await post(base, '/api/auth/2fa/enable', { code: totpNow(setup.secret) }, cookie);
  assert.equal(enabled.status, 200, 'enabling two-factor');
  return { secret: setup.secret, backupCodes: (await enabled.json()).backupCodes };
}

// Signs the configured admin in and turns two-factor on, so the dashboard opens.
async function signInAdmin(base) {
  const cookie = sessionCookie(await post(base, '/api/auth/login', { email: 'admin@example.com', password: 'long-admin-secret' }));
  const { secret } = await enableTwoFactor(base, cookie);
  return { cookie, secret };
}

test('allows 5 new accounts per network per hour, and mistakes do not count', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  assert.equal((await post(app.base, '/api/auth/register', { name: 'Typo', email: 'typo@example.com', password: '123' })).status, 400);
  for (let i = 1; i <= 5; i += 1) await signUp(app.base, `Shopper ${i}`, `shopper${i}@example.com`);
  assert.equal((await post(app.base, '/api/auth/register', { name: 'Again', email: 'shopper1@example.com', password: 'secret12' })).status, 409);

  const sixth = await post(app.base, '/api/auth/register', { name: 'Shopper 6', email: 'shopper6@example.com', password: 'secret12' });
  assert.equal(sixth.status, 429);
  assert.ok(Number(sixth.headers.get('retry-after')) > 3000, 'the wait should be most of an hour');
  assert.match((await sixth.json()).error, /^Too many new accounts from your network\. Try again in \d+ minutes\.$/);
  // Existing customers are unaffected
  assert.equal((await post(app.base, '/api/auth/login', { email: 'shopper1@example.com', password: 'secret12' })).status, 200);
  await app.stop();
});

test('photo searches: 20 per network per 10 minutes, real images only, oldest photos deleted with their searches', async (t) => {
  const dataDir = tempDataDir(t);
  const uploads = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploads);
  // A full history of 500 searches, newest first, each with its photo on disk.
  const seeded = Array.from({ length: 500 }, (_, i) => {
    const name = uploadFile(`s${i.toString(36)}`);
    fs.writeFileSync(path.join(uploads, name), 'x');
    return { id: `VS${i}`, ownerId: 'g_seed', createdAt: new Date(Date.now() - i * 1000).toISOString(), imageUrl: `/uploads/${name}`, palette: [], category: '', matches: [] };
  });
  const products = seedProducts();
  products[0].img = seeded[499].imageUrl; // an admin reused the oldest photo as a product image
  seedStore(dataDir, { products, visualSearches: seeded });
  const app = await startServer(t, dataDir);
  const exists = (url) => fs.existsSync(path.join(uploads, path.basename(url)));

  const fake = await post(app.base, '/api/visual-search', { image: `data:image/png;base64,${Buffer.from('<html>not a photo</html>').toString('base64')}` });
  assert.equal(fake.status, 400);
  assert.match((await fake.json()).error, /not a PNG, JPG or WebP image/);

  const mine = [];
  for (let i = 2; i <= 20; i += 1) { // the fake used the first of the 20
    const response = await post(app.base, '/api/visual-search', { image: PNG_1PX, palette: ['#ffffff'] });
    assert.equal(response.status, 201, `photo search ${i} of 20`);
    mine.push((await response.json()).imageUrl);
  }
  const blocked = await post(app.base, '/api/visual-search', { image: PNG_1PX });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);

  // Each new search pushed out the oldest one, and its photo went with it...
  const pushedOut = seeded.slice(481);
  await waitFor(() => pushedOut.slice(0, -1).every((s) => !exists(s.imageUrl)), 'the oldest photos to be deleted');
  // ...except a photo a product still shows
  assert.ok(exists(seeded[499].imageUrl), 'deleted a photo used as a product image');
  assert.ok(seeded.slice(0, 481).every((s) => exists(s.imageUrl)), 'deleted the photo of a search that was kept');
  assert.ok(mine.every(exists), 'a new photo is missing');

  await app.stop();
  const store = readStore(dataDir);
  assert.equal(store.visualSearches.length, 500);
  assert.deepEqual(store.visualSearches.slice(0, 19).map((s) => s.imageUrl), [...mine].reverse());
});

test('at startup, deletes upload files nothing refers to, and nothing else', async (t) => {
  const dataDir = tempDataDir(t);
  const uploads = path.join(dataDir, 'uploads');
  fs.mkdirSync(uploads);
  const searchPhoto = uploadFile('a');
  const productPhoto = uploadFile('b', 'jpg');
  const orphan = uploadFile('c', 'webp');
  const notOurs = ['notes.txt', 'Holiday.PNG', 'backup-1.png'];
  for (const name of [searchPhoto, productPhoto, orphan, ...notOurs]) fs.writeFileSync(path.join(uploads, name), 'x');
  const products = seedProducts();
  products[0].img = `/uploads/${productPhoto}`;
  seedStore(dataDir, {
    products,
    visualSearches: [{ id: 'VS1', ownerId: 'g_x', createdAt: new Date().toISOString(), imageUrl: `/uploads/${searchPhoto}`, palette: [], category: '', matches: [] }],
  });

  const app = await startServer(t, dataDir);
  const exists = (name) => fs.existsSync(path.join(uploads, name));
  await waitFor(() => !exists(orphan), 'the unused upload to be deleted');
  for (const name of [searchPhoto, productPhoto, ...notOurs]) assert.ok(exists(name), `${name} was deleted`);
  await app.stop();
});

test('one review per customer per product: writing again updates it', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const cookie = await signUp(app.base, 'Adwoa', 'adwoa@example.com');

  assert.equal((await post(app.base, '/api/products/8/reviews', { rating: 5, title: 'Great', body: 'Love it' }, cookie)).status, 201);
  const again = await post(app.base, '/api/products/8/reviews', { rating: 2, title: 'Changed my mind', body: 'It broke after a week' }, cookie);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).updated, true);

  const result = await getJson(app.base, '/api/products/8/reviews');
  assert.equal(result.reviews.length, 1);
  assert.deepEqual([result.reviewCount, result.rating, result.reviews[0].body], [1, 2, 'It broke after a week']);
  assert.equal((await getJson(app.base, '/api/products/8')).reviewCount, 1);
  assert.equal((await post(app.base, '/api/products/9999/reviews', { rating: 5, body: 'No such product' }, cookie)).status, 404);
  await app.stop();
  assert.equal(readStore(dataDir).reviews.length, 1);
});

test("merges duplicate reviews saved by older versions, keeping each customer's newest", async (t) => {
  const dataDir = tempDataDir(t);
  const review = (id, ownerId, rating, minutesAgo) => ({
    id, productId: 8, ownerId, ownerName: ownerId, rating, title: '', body: `${id} text`, verified: false,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  });
  seedStore(dataDir, { reviews: [review('R1', 'u_a', 5, 30), review('R2', 'u_a', 5, 20), review('R3', 'u_a', 1, 10), review('R4', 'u_b', 4, 5)] });
  const app = await startServer(t, dataDir);
  const result = await getJson(app.base, '/api/products/8/reviews');
  assert.deepEqual(result.reviews.map((r) => r.id).sort(), ['R3', 'R4']);
  assert.deepEqual([result.reviewCount, result.rating], [2, 2.5]);
  await app.stop();
});

test('coupons: reward codes cannot be typed in, and WELCOME20 needs an account and works once', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const check = async (code, cookie) => (await post(app.base, '/api/coupons/validate', { code, subtotal: 189 }, cookie)).json();

  for (const code of ['SAVE10', 'FREESHIP', 'save10', 'NOPE']) {
    assert.deepEqual(await check(code), { valid: false, error: 'That coupon code was not recognised' }, code);
  }
  assert.equal((await check('WELCOME20')).error, 'Sign in to use WELCOME20');
  const listed = await getJson(app.base, '/api/coupons');
  assert.deepEqual(listed.coupons.map((c) => c.code), ['WELCOME20']);
  assert.deepEqual(listed.mine, []);

  const cookie = await signUp(app.base, 'Kwame', 'kwame@example.com');
  assert.deepEqual(await check('welcome20', cookie).then((r) => [r.valid, r.discount]), [true, 37.8]);
  const buy = async () => {
    assert.equal((await post(app.base, '/api/cart', { id: 28, quantity: 1 }, cookie)).status, 200);
    return post(app.base, '/api/checkout', { code: 'WELCOME20' }, cookie);
  };
  const first = await buy();
  assert.equal(first.status, 201);
  assert.equal((await first.json()).discount, 37.8);
  const second = await buy();
  assert.equal(second.status, 400);
  assert.equal((await second.json()).error, "You've already used WELCOME20");
  assert.equal((await check('WELCOME20', cookie)).error, "You've already used WELCOME20");
  await app.stop();
});

test('reward coupons are personal: only the owner can use one, and only once', async (t) => {
  const dataDir = tempDataDir(t);
  seedStore(dataDir, { users: [seededUser('ama', 'Ama'), seededUser('kojo', 'Kojo')], points: { u_ama: 1000 } });
  const app = await startServer(t, dataDir);
  const signIn = async (email) => sessionCookie(await post(app.base, '/api/auth/login', { email, password: 'secret12' }));
  const ama = await signIn('ama@example.com');
  const kojo = await signIn('kojo@example.com');
  const check = async (code, cookie) => (await post(app.base, '/api/coupons/validate', { code, subtotal: 189 }, cookie)).json();
  const redeem = async (rewardId) => (await post(app.base, '/api/rewards/redeem', { rewardId }, ama)).json();
  const buy = async (code, extra = {}) => {
    await post(app.base, '/api/cart', { id: 28, quantity: 1 }, ama);
    return post(app.base, '/api/checkout', { code, ...extra }, ama);
  };

  const save10 = await redeem('R_SAVE10');
  assert.match(save10.code, /^SAVE10-[0-9A-F]{10}$/);
  assert.equal(save10.points, 800);
  assert.deepEqual((await getJson(app.base, '/api/coupons', ama)).mine, [{ code: save10.code, label: '¥10 off coupon' }]);

  assert.equal((await check(save10.code, kojo)).error, 'That coupon code was not recognised');
  assert.equal((await check(save10.code)).error, 'That coupon code was not recognised');
  assert.equal((await check(save10.code.toLowerCase(), ama)).discount, 10);

  assert.equal((await (await buy(save10.code)).json()).discount, 10);
  const reuse = await buy(save10.code);
  assert.equal(reuse.status, 400);
  assert.equal((await reuse.json()).error, 'That coupon has already been used');
  assert.deepEqual((await getJson(app.base, '/api/coupons', ama)).mine, []);

  // A free-shipping reward waives even the express fee
  const freeShip = await redeem('R_FREESHIP');
  const order = await (await buy(freeShip.code, { delivery: 'express' })).json();
  assert.deepEqual([order.delivery.key, order.shipping], ['express', 0]);
  await app.stop();
});

test('upgrades coupon data: old reward codes become personal codes, and past WELCOME20 orders count', async (t) => {
  const dataDir = tempDataDir(t);
  seedStore(dataDir, {
    users: [seededUser('esi', 'Esi')],
    coupons: [{ code: 'SAVE10', type: 'fixed', value: 10, minSubtotal: 50, label: 'stale copy' }],
    redemptions: { u_esi: [{ id: 'R_SAVE10', code: 'SAVE10', label: '¥10 off coupon', createdAt: new Date().toISOString() }] },
    orders: [{ id: 'TM1', ownerId: 'u_esi', items: [], coupon: 'WELCOME20', total: 80, status: 'Delivered' }],
  });
  const myCodes = async () => {
    const app = await startServer(t, dataDir);
    const esi = sessionCookie(await post(app.base, '/api/auth/login', { email: 'esi@example.com', password: 'secret12' }));
    const { mine } = await getJson(app.base, '/api/coupons', esi);
    const validate = async (code) => (await post(app.base, '/api/coupons/validate', { code, subtotal: 60 }, esi)).json();
    const results = { mine, personal: await validate(mine[0]?.code), shared: await validate('SAVE10'), welcome: await validate('WELCOME20') };
    await app.stop();
    return results;
  };

  const first = await myCodes();
  assert.equal(first.mine.length, 1);
  assert.match(first.mine[0].code, /^SAVE10-[0-9A-F]{10}$/);
  assert.equal(first.personal.valid, true);
  assert.equal(first.shared.valid, false);
  assert.equal(first.welcome.error, "You've already used WELCOME20", 'an order placed before the upgrade should count');
  // The upgrade runs on every start: it must not issue a new code the second time
  assert.deepEqual((await myCodes()).mine, first.mine);
});

test("carts charge today's price, and drop products that were deleted", async (t) => {
  const dataDir = tempDataDir(t);
  seedStore(dataDir, {
    carts: {
      g_shopper: [
        { id: 28, name: 'Old name', price: 1, img: '', tag: '', quantity: 2 }, // price changed after it was added
        { id: 9999, name: 'Gone', price: 5, img: '', tag: '', quantity: 1 }, // product deleted since
      ],
    },
  });
  const live = seedProducts().find((p) => p.id === 28);
  const app = await startServer(t, dataDir);
  const cookie = 'tmall_guest=g_shopper';

  const cart = await getJson(app.base, '/api/cart', cookie);
  assert.deepEqual(cart.items.map((item) => [item.id, item.name, item.price]), [[28, live.name, live.price]]);
  assert.equal(cart.subtotal, live.price * 2);
  const order = await post(app.base, '/api/checkout', {}, cookie);
  assert.equal(order.status, 201);
  const placed = await order.json();
  assert.deepEqual([placed.subtotal, placed.items.length], [live.price * 2, 1]);
  await app.stop();
});

/* ---------- cleanup: admin order routes, cart size ---------- */

test('admin order status: one route answers PATCH (and PUT for older clients), customers are refused', async (t) => {
  const dataDir = tempDataDir(t);
  const orders = Array.from({ length: 3 }, (_, i) => ({ id: `TM${i}`, ownerId: 'g_x', items: [], total: 1, status: i ? 'Confirmed' : 'Shipped' }));
  seedStore(dataDir, { orders });
  const app = await startServer(t, dataDir, { ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'long-admin-secret' });
  const { cookie: admin } = await signInAdmin(app.base);
  const customer = await signUp(app.base, 'Efua', 'efua@example.com');
  const setStatus = (method, id, status, cookie) => fetch(`${app.base}/api/admin/orders/${id}`, {
    method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ status }),
  });

  // The GET that answers is the filtered, limited one
  const shipped = await getJson(app.base, '/api/admin/orders?status=Shipped&limit=10', admin);
  assert.deepEqual(shipped.orders.map((o) => o.id), ['TM0']);
  assert.equal((await setStatus('PATCH', 'TM1', 'Delivered', admin)).status, 200);
  assert.equal((await setStatus('PUT', 'TM2', 'Cancelled', admin)).status, 200);
  assert.equal((await setStatus('PATCH', 'TM1', 'Lost', admin)).status, 400);
  assert.equal((await setStatus('PUT', 'TM1', 'Shipped', customer)).status, 403);
  assert.equal((await setStatus('PUT', 'TM2', 'Shipped')).status, 401);
  await app.stop();
  assert.deepEqual(readStore(dataDir).orders.map((o) => o.status), ['Shipped', 'Delivered', 'Cancelled']);
});

test('a cart holds at most 50 different products', async (t) => {
  const dataDir = tempDataDir(t);
  const products = seedProducts();
  for (let id = 1000; id < 1051; id += 1) products.push({ ...products[0], id, stock: 5 });
  seedStore(dataDir, { products });
  const app = await startServer(t, dataDir);
  const cookie = 'tmall_guest=g_bigcart';
  for (let id = 1000; id < 1050; id += 1) assert.equal((await post(app.base, '/api/cart', { id }, cookie)).status, 200);
  const full = await post(app.base, '/api/cart', { id: 1050 }, cookie);
  assert.equal(full.status, 400);
  assert.equal((await full.json()).error, 'Your cart can hold up to 50 different products');
  // More of something already in the cart is still fine
  assert.equal((await post(app.base, '/api/cart', { id: 1000 }, cookie)).status, 200);
  assert.equal((await getJson(app.base, '/api/cart', cookie)).items.length, 50);
  await app.stop();
});

/* ---------- tier 3 security: key rotation, passwords, sessions, audit log, headers ---------- */

test('key rotation: a store saved with the old key is re-encrypted with the new one at startup', async (t) => {
  const dataDir = tempDataDir(t);
  const oldKey = randomBytes(32).toString('base64');
  const newKey = randomBytes(32).toString('hex');
  let app = await startServer(t, dataDir, { STORE_ENCRYPTION_KEY: oldKey });
  await signUp(app.base, 'Kofi', 'kofi@example.com');
  await app.stop();

  app = await startServer(t, dataDir, { STORE_ENCRYPTION_KEY: newKey, STORE_ENCRYPTION_KEY_PREVIOUS: oldKey });
  await app.stop();
  const newRecordKey = storage.recordKey(security.parseEncryptionKey(newKey));
  assert.deepEqual([...rowKeyIds(dataDir)], [security.keyId(newRecordKey)], 'some rows still use the old key');

  // The old key can now be dropped; it no longer opens the file.
  app = await startServer(t, dataDir, { STORE_ENCRYPTION_KEY: newKey });
  assert.equal((await post(app.base, '/api/auth/login', { email: 'kofi@example.com', password: 'secret12' })).status, 200);
  await app.stop();
  const oldOnly = await runUntilExit(dataDir, { STORE_ENCRYPTION_KEY: oldKey });
  assert.equal(oldOnly.code, 1);
  const previousOnly = await runUntilExit(dataDir, { STORE_ENCRYPTION_KEY_PREVIOUS: oldKey });
  assert.equal(previousOnly.code, 1);
  assert.match(previousOnly.output, /needs STORE_ENCRYPTION_KEY/);
});

test('new passwords: weak ones are refused; changing needs the current one and signs out other devices', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const register = (password) => post(app.base, '/api/auth/register', { name: 'Yaw', email: 'yaw@example.com', password });
  for (const weak of ['short1', 'password123', 'aaaaaaaaaa', 'yaw-is-great']) {
    assert.equal((await register(weak)).status, 400, `accepted weak password ${weak}`);
  }
  const laptop = sessionCookie(await register('blue-river-42'));
  const phone = sessionCookie(await post(app.base, '/api/auth/login', { email: 'yaw@example.com', password: 'blue-river-42' }));
  // Signing in on the phone already replaced the laptop's session (one session per account).
  assert.equal((await getJson(app.base, '/api/auth', laptop)).user, null);

  const change = (body, cookie) => post(app.base, '/api/auth/password', body, cookie);
  assert.equal((await change({ currentPassword: 'blue-river-42', newPassword: 'green-hill-77' })).status, 401, 'no session');
  assert.equal((await change({ currentPassword: 'wrong-one', newPassword: 'green-hill-77' }, phone)).status, 401);
  assert.equal((await change({ currentPassword: 'blue-river-42', newPassword: 'password1' }, phone)).status, 400);
  const changed = await change({ currentPassword: 'blue-river-42', newPassword: 'green-hill-77' }, phone);
  assert.equal(changed.status, 200);
  const fresh = sessionCookie(changed);
  assert.ok(fresh && fresh !== phone, 'no new session issued');
  assert.equal((await getJson(app.base, '/api/auth', phone)).user, null, 'old session still signed in');
  assert.equal((await getJson(app.base, '/api/auth', fresh)).user?.email, 'yaw@example.com');
  assert.equal((await post(app.base, '/api/auth/login', { email: 'yaw@example.com', password: 'blue-river-42' })).status, 401);
  assert.equal((await post(app.base, '/api/auth/login', { email: 'yaw@example.com', password: 'green-hill-77' })).status, 200);
  await app.stop();
});

test('sessions end after 3 days without a visit, even within the 7-day limit', async (t) => {
  const dataDir = tempDataDir(t);
  const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
  const idle = randomBytes(32).toString('base64url');
  const active = randomBytes(32).toString('base64url');
  seedStore(dataDir, {
    users: [seededUser('u_a', 'Ama'), seededUser('u_b', 'Kwame')],
    sessions: {
      [security.hashSessionToken(idle)]: { userId: 'u_a', createdAt: daysAgo(5), lastSeenAt: daysAgo(4) },
      [security.hashSessionToken(active)]: { userId: 'u_b', createdAt: daysAgo(5), lastSeenAt: daysAgo(1) },
    },
    sessionKeyFormat: 'sha256',
  });
  const app = await startServer(t, dataDir);
  assert.equal((await getJson(app.base, '/api/auth', `tmall_session=${idle}`)).user, null, 'idle session still valid');
  assert.equal((await getJson(app.base, '/api/auth', `tmall_session=${active}`)).user?.name, 'Kwame');
  await app.stop();
  const session = readStore(dataDir).sessions[security.hashSessionToken(active)];
  assert.ok(Date.now() - new Date(session.lastSeenAt).getTime() < 60_000, 'visit was not recorded');
});

test('security log: sign-ins, failures and admin actions are recorded, and tampering is detected', async (t) => {
  const dataDir = tempDataDir(t);
  const adminEnv = { ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'long-admin-secret' };
  let app = await startServer(t, dataDir, adminEnv);
  const customer = await signUp(app.base, 'Esi', 'esi@example.com');
  await post(app.base, '/api/auth/login', { email: 'esi@example.com', password: 'not-her-password' });
  const { cookie: admin, secret } = await signInAdmin(app.base);
  await fetch(`${app.base}/api/admin/products/1`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: admin }, body: JSON.stringify({ stock: 7 }),
  });
  assert.equal((await fetch(`${app.base}/api/admin/security-events`, { headers: { Cookie: customer } })).status, 403);
  const log = await getJson(app.base, '/api/admin/security-events', admin);
  assert.equal(log.intact, true);
  assert.deepEqual(log.events.map((e) => e.type), ['admin_stock', 'two_factor_enabled', 'sign_in', 'sign_in_failed', 'account_created']);
  assert.equal(log.events[0].to, 7);
  assert.equal(JSON.stringify(log).includes('not-her-password'), false, 'a password was logged');
  await app.stop();

  // Quietly rewrite history in the data file: the chain no longer verifies.
  editStore(dataDir, (store) => {
    store.securityEvents.find((e) => e.type === 'sign_in_failed').email = 'someone-else@example.com';
  });
  app = await startServer(t, dataDir, adminEnv);
  const step1 = await (await post(app.base, '/api/auth/login', { email: 'admin@example.com', password: 'long-admin-secret' })).json();
  const relogin = sessionCookie(await post(app.base, '/api/auth/2fa/verify', { challenge: step1.challenge, code: totpNow(secret, 1) }));
  const tampered = await getJson(app.base, '/api/admin/security-events', relogin);
  assert.equal(tampered.intact, false);
  assert.equal(tampered.brokenAt, 1);
  await app.stop();
});

test('security headers, and proxy headers are trusted only with TRUST_PROXY=1', async (t) => {
  const dataDir = tempDataDir(t);
  let app = await startServer(t, dataDir);
  const page = await fetch(`${app.base}/`, { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.equal(page.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(page.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.equal(page.headers.get('x-xss-protection'), '0');
  assert.equal(page.headers.get('strict-transport-security'), null, 'a faked X-Forwarded-Proto turned on HSTS');
  // A faked X-Forwarded-For must not dodge the sign-up limit.
  const fakeIp = (i) => ({ 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${i}` });
  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    const response = await fetch(`${app.base}/api/auth/register`, {
      method: 'POST', headers: fakeIp(i), body: JSON.stringify({ name: `User ${i}`, email: `user${i}@example.com`, password: 'secret12' }),
    });
    statuses.push(response.status);
  }
  assert.deepEqual(statuses, [201, 201, 201, 201, 201, 429]);
  await app.stop();

  app = await startServer(t, tempDataDir(t), { TRUST_PROXY: '1' });
  const proxied = await fetch(`${app.base}/`, { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.match(proxied.headers.get('strict-transport-security') || '', /max-age=31536000/);
  const signup = await fetch(`${app.base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9' },
    body: JSON.stringify({ name: 'Adwoa', email: 'adwoa@example.com', password: 'secret12' }),
  });
  assert.match(signup.headers.getSetCookie().find((c) => c.startsWith('tmall_session=')), /; Secure/);
  await app.stop();
});

test('saved addresses: fields and count are limited', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const cookie = await signUp(app.base, 'Akua', 'akua@example.com');
  const address = (i, extra = {}) => ({ name: 'Akua', phone: '0240000000', line1: `${i} Ring Road`, city: 'Accra', ...extra });
  assert.equal((await post(app.base, '/api/addresses', address(0, { line1: 'x'.repeat(121) }), cookie)).status, 400);
  for (let i = 0; i < 10; i += 1) assert.equal((await post(app.base, '/api/addresses', address(i), cookie)).status, 201);
  assert.equal((await post(app.base, '/api/addresses', address(10), cookie)).status, 400);
  await app.stop();
});

/* ---------- restarts keep sign-in locks and per-network limits ---------- */

test('a restart does not reset sign-in locks or the sign-up limit', async (t) => {
  const dataDir = tempDataDir(t);
  let app = await startServer(t, dataDir);
  for (let i = 0; i < 5; i += 1) await signUp(app.base, `User ${i}`, `user${i}@example.com`);
  const wrong = () => post(app.base, '/api/auth/login', { email: 'user0@example.com', password: 'wrong-password' });
  for (let i = 0; i < 6; i += 1) await wrong(); // 5 free attempts, the 6th starts a lock
  assert.equal((await wrong()).status, 429);
  await app.stop();

  app = await startServer(t, dataDir);
  assert.equal((await wrong()).status, 429, 'restart cleared the sign-in lock');
  const sixth = await post(app.base, '/api/auth/register', { name: 'Late', email: 'late@example.com', password: 'secret12' });
  assert.equal(sixth.status, 429, 'restart reset the sign-up limit');
  await app.stop();
});

test('saved locks and limits that have run out are dropped at startup; live ones are kept', async (t) => {
  const dataDir = tempDataDir(t);
  const now = Date.now();
  const past = now - 2 * 60 * 60 * 1000;
  seedStore(dataDir, {
    rateLimits: {
      actions: [['signup:old', { count: 5, resetAt: past }], ['signup:live', { count: 3, resetAt: now + 30 * 60 * 1000 }]],
      login: [
        ['ip:old', { attempts: 40, lockedUntil: past, lastAttempt: past }],
        ['ip:locked', { attempts: 9, lockedUntil: now + 10 * 60 * 1000, lastAttempt: now }],
      ],
    },
  });
  const app = await startServer(t, dataDir);
  await app.stop();
  const saved = readStore(dataDir).rateLimits;
  assert.deepEqual(saved.actions.map(([key]) => key), ['signup:live']);
  assert.deepEqual(saved.login.map(([key]) => key), ['ip:locked']);
  assert.equal(saved.login[0][1].attempts, 9);
});

/* ---------- two-factor sign-in, password reset, encrypted photos ---------- */

test('two-factor sign-in: password then code; codes cannot be reused; backup codes work once', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const cookie = await signUp(app.base, 'Kojo', 'kojo@example.com');
  // A setup that is never confirmed changes nothing.
  await post(app.base, '/api/auth/2fa/setup', {}, cookie);
  assert.equal((await post(app.base, '/api/auth/2fa/enable', { code: '000000' }, cookie)).status, 400);
  assert.equal((await getJson(app.base, '/api/auth/2fa', cookie)).enabled, false);
  const { secret, backupCodes } = await enableTwoFactor(app.base, cookie);
  assert.equal(backupCodes.length, 10);

  const login = async () => (await post(app.base, '/api/auth/login', { email: 'kojo@example.com', password: 'secret12' })).json();
  const verify = (challenge, code) => post(app.base, '/api/auth/2fa/verify', { challenge, code });

  const first = await login();
  assert.equal(first.twoFactorRequired, true);
  assert.equal(first.user, undefined, 'signed in before the code');
  assert.equal((await verify(first.challenge, '123456')).status, 401);
  const ok = await verify(first.challenge, totpNow(secret, 1));
  assert.equal(ok.status, 200);
  assert.ok(sessionCookie(ok));
  assert.equal((await verify(first.challenge, totpNow(secret, 1))).status, 401, 'challenge usable twice');

  // The same code again (e.g. seen over a shoulder) is refused even with a fresh password step.
  const second = await login();
  assert.equal((await verify(second.challenge, totpNow(secret, 1))).status, 401, 'code replay accepted');
  // A backup code works once.
  assert.equal((await verify(second.challenge, backupCodes[0].toUpperCase())).status, 200);
  const third = await login();
  assert.equal((await verify(third.challenge, backupCodes[0])).status, 401, 'backup code reused');

  // Guessing codes runs into the limits: after 5 wrong codes even a right one is refused
  // (the challenge is used up, or the sign-in lockout has started, whichever comes first).
  const fourth = await login();
  for (let i = 0; i < 5; i += 1) await verify(fourth.challenge, '000000');
  const afterGuesses = await verify(fourth.challenge, backupCodes[1]);
  assert.notEqual(afterGuesses.status, 200, 'a code was accepted after 5 wrong guesses');
  assert.ok([401, 429].includes(afterGuesses.status));
  await app.stop();
  const saved = JSON.stringify(readStore(dataDir).users[0].twoFactor.backupCodes);
  assert.equal(backupCodes.some((code) => saved.includes(code) || saved.includes(code.replace('-', ''))), false, 'backup codes stored in the clear');
});

test('admins must use two-factor sign-in before the dashboard opens', async (t) => {
  const dataDir = tempDataDir(t);
  const adminEnv = { ADMIN_EMAIL: 'admin@example.com', ADMIN_PASSWORD: 'long-admin-secret' };
  let app = await startServer(t, dataDir, adminEnv);
  const plain = sessionCookie(await post(app.base, '/api/auth/login', { email: 'admin@example.com', password: 'long-admin-secret' }));
  const refused = await fetch(`${app.base}/api/admin/stats`, { headers: { Cookie: plain } });
  assert.equal(refused.status, 403);
  assert.equal((await refused.json()).code, 'two_factor_required');
  const { secret } = await enableTwoFactor(app.base, plain);
  assert.equal((await fetch(`${app.base}/api/admin/stats`, { headers: { Cookie: plain } })).status, 200);

  // Turning it off needs the password and a code, and closes the dashboard again.
  assert.equal((await post(app.base, '/api/auth/2fa/disable', { password: 'long-admin-secret', code: '000000' }, plain)).status, 401);
  assert.equal((await post(app.base, '/api/auth/2fa/disable', { password: 'long-admin-secret', code: totpNow(secret, 1) }, plain)).status, 200);
  assert.equal((await fetch(`${app.base}/api/admin/stats`, { headers: { Cookie: plain } })).status, 403);
  await app.stop();

  // ADMIN_2FA=off restores the old behaviour for local experiments.
  app = await startServer(t, dataDir, { ...adminEnv, ADMIN_2FA: 'off' });
  const relaxed = sessionCookie(await post(app.base, '/api/auth/login', { email: 'admin@example.com', password: 'long-admin-secret' }));
  assert.equal((await fetch(`${app.base}/api/admin/stats`, { headers: { Cookie: relaxed } })).status, 200);
  await app.stop();
});

test('forgot password: same answer for any email; the link works once, for one account, and signs out everywhere', async (t) => {
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir, { PUBLIC_URL: 'https://shop.example.com/' });
  const oldSession = await signUp(app.base, 'Abena', 'abena@example.com');
  const ask = (email, headers = {}) => fetch(`${app.base}/api/auth/forgot`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ email }),
  });
  const known = await (await ask('abena@example.com', { Host: 'evil.example' })).json();
  const unknown = await (await ask('nobody@example.com')).json();
  assert.deepEqual(known, unknown, 'the answer reveals whether an account exists');
  await waitFor(() => /#reset=/.test(app.output()), 'the reset link');
  const link = app.output().match(/Reset link[^:]*: (\S+)/)[1];
  assert.ok(link.startsWith('https://shop.example.com/src/index.html#reset='), `link uses the forged Host: ${link}`);
  const token = link.split('#reset=')[1];
  assert.equal(rawStore(dataDir).includes(token), false, 'raw reset token stored');

  const reset = (body) => post(app.base, '/api/auth/reset', body);
  assert.equal((await reset({ token, newPassword: 'password1' })).status, 400, 'weak password accepted');
  assert.equal((await reset({ token: 'made-up', newPassword: 'calm-lake-88' })).status, 400);
  assert.equal((await reset({ token, newPassword: 'calm-lake-88' })).status, 200);
  assert.equal((await reset({ token, newPassword: 'other-lake-99' })).status, 400, 'link worked twice');
  assert.equal((await getJson(app.base, '/api/auth', oldSession)).user, null, 'old session survived the reset');
  assert.equal((await post(app.base, '/api/auth/login', { email: 'abena@example.com', password: 'calm-lake-88' })).status, 200);
  // Three emails per address per hour, so the form can't be used to flood an inbox.
  for (let i = 0; i < 3; i += 1) await ask('abena@example.com');
  const links = app.output().match(/#reset=/g).length;
  assert.equal(links, 3, `sent ${links} links`);
  await app.stop();
});

test('uploaded photos are encrypted on disk when a key is set, and still display', async (t) => {
  const dataDir = tempDataDir(t);
  const key = randomBytes(32).toString('base64');
  fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
  // A photo saved before encryption was turned on.
  const PNG_1PX_BYTES = Buffer.from(PNG_1PX.split(',')[1], 'base64');
  const oldName = uploadFile('old');
  fs.writeFileSync(path.join(dataDir, 'uploads', oldName), PNG_1PX_BYTES);
  seedStore(dataDir, { visualSearches: [{ id: 'VS1', ownerId: 'g_x', createdAt: new Date().toISOString(), imageUrl: `/uploads/${oldName}`, palette: [], category: '', matches: [] }] });

  const app = await startServer(t, dataDir, { STORE_ENCRYPTION_KEY: key });
  const result = await (await post(app.base, '/api/visual-search', { image: PNG_1PX, palette: ['#ffffff'], category: '' })).json();
  const newName = result.imageUrl.split('/').pop();
  await waitFor(() => !fs.readFileSync(path.join(dataDir, 'uploads', oldName)).subarray(1, 4).equals(Buffer.from('PNG')), 'the old photo to be encrypted');
  for (const name of [oldName, newName]) {
    const onDisk = fs.readFileSync(path.join(dataDir, 'uploads', name));
    assert.equal(onDisk.includes(PNG_1PX_BYTES), false, `${name} is readable on disk`);
    const served = Buffer.from(await (await fetch(`${app.base}/uploads/${name}`)).arrayBuffer());
    assert.deepEqual(served, PNG_1PX_BYTES, `${name} does not display`);
  }
  // Renaming an encrypted file on disk is detected: it no longer opens.
  fs.renameSync(path.join(dataDir, 'uploads', newName), path.join(dataDir, 'uploads', `x${newName}`));
  fs.copyFileSync(path.join(dataDir, 'uploads', oldName), path.join(dataDir, 'uploads', newName));
  assert.equal((await fetch(`${app.base}/uploads/${newName}`)).status, 404);
  await app.stop();
});

test('strict style policy: no inline styles allowed', async (t) => {
  const app = await startServer(t, tempDataDir(t));
  const csp = (await fetch(`${app.base}/src/index.html`)).headers.get('content-security-policy');
  assert.match(csp, /style-src 'self';/);
  assert.equal(/unsafe-inline/.test(csp), false);
  for (const file of ['index.html', 'js/script.js']) {
    assert.equal(/style=["']/.test(fs.readFileSync(path.join(ROOT, 'src', file), 'utf8')), false, `${file} has an inline style`);
  }
  await app.stop();
});

// A raw GET (fetch would quietly decompress), returning status, headers and the bytes sent.
function rawRequest(base, route, headers = {}, method = 'GET') {
  const http = require('node:http');
  return new Promise((resolve, reject) => {
    http.request(`${base}${route}`, { method, headers }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject).end();
  });
}

test('static files: compressed once, revalidated with ETags, and a 304 sends no body', async (t) => {
  const zlib = require('node:zlib');
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const file = fs.readFileSync(path.join(ROOT, 'src', 'js', 'script.js'));

  const br = await rawRequest(app.base, '/src/js/script.js', { 'Accept-Encoding': 'gzip, br' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.match(br.headers.vary, /Accept-Encoding/);
  assert.equal(br.headers['cache-control'], 'no-cache');
  assert.ok(zlib.brotliDecompressSync(br.body).equals(file), 'brotli body is not the file');
  assert.ok(br.body.length < file.length / 3, `only ${br.body.length} of ${file.length} bytes saved`);

  const gz = await rawRequest(app.base, '/src/js/script.js', { 'Accept-Encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.ok(zlib.gunzipSync(gz.body).equals(file));
  assert.notEqual(gz.headers.etag, br.headers.etag, 'each encoding needs its own ETag');

  const plain = await rawRequest(app.base, '/src/js/script.js', { 'Accept-Encoding': 'br;q=0, identity' });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.ok(plain.body.equals(file));

  const again = await rawRequest(app.base, '/src/js/script.js', { 'Accept-Encoding': 'br', 'If-None-Match': br.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal(again.headers.etag, br.headers.etag);
  const stale = await rawRequest(app.base, '/src/js/script.js', { 'Accept-Encoding': 'br', 'If-None-Match': '"something-else"' });
  assert.equal(stale.status, 200);

  const head = await rawRequest(app.base, '/src/index.html', { 'Accept-Encoding': 'br' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.ok(Number(head.headers['content-length']) > 0);
  await app.stop();
});

test('API: large catalog answers are compressed; sign-in answers never are', async (t) => {
  const zlib = require('node:zlib');
  const dataDir = tempDataDir(t);
  const app = await startServer(t, dataDir);
  const products = await rawRequest(app.base, '/api/products', { 'Accept-Encoding': 'br' });
  assert.equal(products.headers['content-encoding'], 'br');
  assert.equal(products.headers['cache-control'], 'no-store');
  assert.ok(JSON.parse(zlib.brotliDecompressSync(products.body)).products.length > 0);

  const cookie = await signUp(app.base, 'Akos', 'akos@example.com');
  const setup = await fetch(`${app.base}/api/auth/2fa/setup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'br, gzip', Cookie: cookie }, body: '{}',
  });
  assert.equal(setup.headers.get('content-encoding'), null, 'a two-factor secret was compressed');
  const auth = await rawRequest(app.base, '/api/auth', { 'Accept-Encoding': 'br', Cookie: cookie });
  assert.equal(auth.headers['content-encoding'], undefined);
  await app.stop();
});
