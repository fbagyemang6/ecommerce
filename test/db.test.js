'use strict';

// Unit tests for the SQLite storage layer (lib/db.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const storage = require('../lib/db');

function tempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmall-db-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'store.db');
}

function sample(orderCount = 3) {
  return {
    users: [{ id: 'u1', name: 'Ama' }, { id: 'u2', name: 'Kofi' }],
    orders: Array.from({ length: orderCount }, (_, i) => ({ id: `TM${i}`, total: i, status: 'Confirmed' })),
    sessions: { abc: { userId: 'u1' }, def: { userId: 'u2' } },
    searchHistory: { phone: [1, 2, 3] },
    sessionKeyFormat: 'sha256',
    coupons: [{ code: 'SAVE10', amount: 10 }],
    emptyList: [],
  };
}

test('round trip: lists keep their order, maps and plain values come back unchanged', (t) => {
  const file = tempDb(t);
  let db = storage.open(file);
  assert.equal(db.load(), null, 'a new database is empty');
  const data = sample();
  data.orders.unshift({ id: 'TM-new', total: 99, status: 'Confirmed' }); // newest first, like the shop
  db.save(data);
  db.close();

  db = storage.open(file);
  assert.deepEqual(db.load(), data);
  db.close();
});

test('saves only what changed, and deletes what is gone', (t) => {
  const file = tempDb(t);
  const db = storage.open(file);
  const data = sample(5000);
  assert.ok(db.save(data) > 5000, 'first save writes everything');
  assert.equal(db.save(data), 0, 'nothing changed, nothing written');

  data.orders[1234].status = 'Shipped';
  assert.equal(db.save(data), 1, 'one changed order is one row');

  data.orders.unshift({ id: 'TM-new', total: 1, status: 'Confirmed' });
  assert.equal(db.save(data), 2, 'a new order is its row plus the list order');

  delete data.sessions.abc;
  assert.equal(db.save(data), 1, 'a removed session is one delete');
  db.close();

  const reopened = storage.open(file);
  const saved = reopened.load();
  assert.equal(saved.orders.length, 5001);
  assert.equal(saved.orders[0].id, 'TM-new');
  assert.equal(saved.orders[1235].status, 'Shipped');
  assert.deepEqual(Object.keys(saved.sessions), ['def']);
  assert.equal(reopened.save(saved), 0, 'loading remembers what is on disk');
  reopened.close();
});

test('encrypted rows: nothing readable on disk, a wrong key is refused, swapped rows are detected', (t) => {
  const file = tempDb(t);
  const key = randomBytes(32);
  let db = storage.open(file, { key });
  db.save(sample());
  db.close();
  const bytes = fs.readFileSync(file).toString('latin1');
  assert.equal(bytes.includes('Kofi'), false, 'a name is readable in the file');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');

  assert.throws(() => storage.open(file).load(), /is encrypted: set STORE_ENCRYPTION_KEY/);
  assert.throws(() => storage.open(file, { key: randomBytes(32) }).load(), /not the key/);

  // Move Ama's encrypted row into Kofi's place: each row is bound to its own place.
  const { DatabaseSync } = require('node:sqlite');
  const raw = new DatabaseSync(file);
  const ama = raw.prepare("SELECT data FROM records WHERE collection = 'users' AND key = 'u1'").get().data;
  raw.prepare("UPDATE records SET data = ? WHERE collection = 'users' AND key = 'u2'").run(ama);
  raw.close();
  db = storage.open(file, { key });
  assert.throws(() => db.load(), /altered or damaged \(row users\/u2/);
  db.close();
});

test('changing the key: rows saved with the previous key are rewritten with the new one', (t) => {
  const file = tempDb(t);
  const oldKey = randomBytes(32);
  const newKey = randomBytes(32);
  let db = storage.open(file, { key: oldKey });
  db.save(sample());
  db.close();

  db = storage.open(file, { key: newKey, previousKey: oldKey });
  const data = db.load();
  assert.ok(db.save(data) > 0, 'old-key rows were not rewritten');
  db.close();
  assert.deepEqual(storage.open(file, { key: newKey }).load(), sample());
  assert.throws(() => storage.open(file, { key: oldKey }).load(), /not the key/);
});
