'use strict';

// SQLite storage for the server's in-memory data.
//
// Each record (a user, an order, a session...) is one row, so a save rewrites only the rows
// that changed instead of the whole data set. With a key, every row is encrypted on its own
// (AES-256-GCM) and bound to its place, so rows can't be swapped or moved between tables.
//
// The data keeps its shape: lists of records with an id, maps (objects keyed by id or token),
// and plain values. That shape is all this file knows about the shop.

const fs = require('fs');
const { hkdfSync } = require('crypto');
const security = require('./security');

// node:sqlite ships with Node (22.13+) but still prints an "experimental" notice when loaded.
// Silence that one notice only; every other warning still shows.
function loadSqlite() {
  const emit = process.emitWarning;
  process.emitWarning = (warning, ...rest) => {
    if (String(warning && warning.message ? warning.message : warning).includes('SQLite')) return;
    emit.call(process, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = emit;
  }
}

// One key per purpose: rows use a key derived from STORE_ENCRYPTION_KEY, never the key itself.
function recordKey(storeKey) {
  return storeKey ? Buffer.from(hkdfSync('sha256', storeKey, Buffer.alloc(0), 'tmall-records/v1', 32)) : null;
}

// Lists are stored row by row when every item has a unique key in one of these fields.
const KEY_FIELDS = ['id', 'mac', 'code'];
const KIND = '_kind';   // collection -> 'list' | 'map' | 'value'
const ORDER = '_order'; // list -> its keys in order
const VALUE = '_value'; // field -> a plain value

function listKeyField(list) {
  for (const field of KEY_FIELDS) {
    const keys = new Set();
    const usable = list.every((item) => {
      if (!item || typeof item !== 'object' || item[field] === undefined || item[field] === null) return false;
      const key = String(item[field]);
      if (keys.has(key)) return false;
      keys.add(key);
      return true;
    });
    if (usable) return field;
  }
  return null;
}

function kindOf(value) {
  if (Array.isArray(value)) return value.length && listKeyField(value) ? 'list' : 'value';
  if (value && typeof value === 'object') return 'map';
  return 'value';
}

const rowId = (collection, key) => `${collection}\u0000${key}`;

/**
 * open(file, { key, previousKey }) -> { load(), save(data), close(), file }
 *   key / previousKey: STORE_ENCRYPTION_KEY and, during a rotation, the previous one (Buffers or null).
 */
function open(file, { key = null, previousKey = null } = {}) {
  const { DatabaseSync } = loadSqlite();
  const existed = fs.existsSync(file);
  if (!existed) fs.closeSync(fs.openSync(file, 'a', 0o600)); // owner-only from the start
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;      -- readers never wait for a write; commits are cheap
    PRAGMA synchronous = NORMAL;    -- safe with WAL: a crash can lose the last commit, never corrupt
    PRAGMA secure_delete = ON;      -- deleted rows (old sessions, reset tokens) are zeroed on disk
    CREATE TABLE IF NOT EXISTS records (
      collection TEXT NOT NULL,
      key        TEXT NOT NULL,
      data       BLOB NOT NULL,
      PRIMARY KEY (collection, key)
    ) WITHOUT ROWID;
  `);
  const writeKey = recordKey(key);
  const readKeys = [writeKey, recordKey(previousKey)].filter(Boolean);

  const upsert = db.prepare(`
    INSERT INTO records (collection, key, data) VALUES (?, ?, ?)
    ON CONFLICT (collection, key) DO UPDATE SET data = excluded.data`);
  const remove = db.prepare('DELETE FROM records WHERE collection = ? AND key = ?');

  // What each row holds on disk now (as plain JSON), so a save can skip unchanged rows.
  const written = new Map();
  let permissionsFixed = false;
  let closed = false;

  function encode(collection, rowKey, text) {
    return writeKey ? security.encryptFile(Buffer.from(text), writeKey, rowId(collection, rowKey)) : text;
  }

  // Returns { text, current } where current says the row is stored the way it would be written now.
  function decode(collection, rowKey, data) {
    if (typeof data === 'string') return { text: data, current: !writeKey };
    const buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    if (!security.isEncryptedFile(buffer)) return { text: buffer.toString('utf8'), current: !writeKey };
    if (!readKeys.length) throw new Error(`${file} is encrypted: set STORE_ENCRYPTION_KEY to the key it was saved with.`);
    let opened;
    try {
      opened = security.decryptFile(buffer, readKeys, rowId(collection, rowKey));
    } catch (error) {
      if (error.message === 'No key for this file') {
        const which = readKeys.length > 1 ? 'Neither STORE_ENCRYPTION_KEY nor STORE_ENCRYPTION_KEY_PREVIOUS is' : 'STORE_ENCRYPTION_KEY is not';
        throw new Error(`${which} the key ${file} was encrypted with.`);
      }
      throw new Error(`${file} was altered or damaged (row ${collection}/${rowKey} failed its integrity check).`);
    }
    return { text: opened.plain.toString('utf8'), current: opened.key === writeKey };
  }

  // Returns the saved data, or null when the database is empty.
  function load() {
    const rows = db.prepare('SELECT collection, key, data FROM records').all();
    if (!rows.length) return null;
    const kinds = new Map();
    const orders = new Map();
    const values = new Map();
    const groups = new Map();
    for (const row of rows) {
      const { text, current } = decode(row.collection, row.key, row.data);
      if (current) written.set(rowId(row.collection, row.key), text); // stale rows get rewritten
      const value = JSON.parse(text);
      if (row.collection === KIND) kinds.set(row.key, value);
      else if (row.collection === ORDER) orders.set(row.key, value);
      else if (row.collection === VALUE) values.set(row.key, value);
      else {
        if (!groups.has(row.collection)) groups.set(row.collection, new Map());
        groups.get(row.collection).set(row.key, value);
      }
    }
    const data = {};
    for (const [field, kind] of kinds) {
      const group = groups.get(field) || new Map();
      if (kind === 'list') {
        const order = orders.get(field) || [];
        const listed = order.filter((k) => group.has(k)).map((k) => group.get(k));
        const extra = [...group.keys()].filter((k) => !order.includes(k)).map((k) => group.get(k));
        data[field] = listed.concat(extra);
      } else if (kind === 'map') {
        data[field] = Object.fromEntries(group);
      } else {
        data[field] = values.get(field);
      }
    }
    return data;
  }

  // Writes the rows that differ from what is on disk, and deletes rows that are gone, in one
  // transaction: after a crash the database holds either the previous save or this one.
  // Returns the number of rows written or deleted.
  function save(data) {
    const changes = [];
    const seen = new Set();
    const queue = (collection, rowKey, value) => {
      const text = JSON.stringify(value);
      if (text === undefined) return;
      const id = rowId(collection, rowKey);
      seen.add(id);
      if (written.get(id) !== text) changes.push([collection, rowKey, text]);
    };
    for (const [field, value] of Object.entries(data)) {
      if (value === undefined) continue;
      const kind = kindOf(value);
      queue(KIND, field, kind);
      if (kind === 'list') {
        const keyField = listKeyField(value);
        value.forEach((item) => queue(field, String(item[keyField]), item));
        queue(ORDER, field, value.map((item) => String(item[keyField])));
      } else if (kind === 'map') {
        for (const [k, v] of Object.entries(value)) queue(field, k, v);
      } else {
        queue(VALUE, field, value);
      }
    }
    const gone = [...written.keys()].filter((id) => !seen.has(id));
    if (!changes.length && !gone.length) return 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [collection, rowKey, text] of changes) upsert.run(collection, rowKey, encode(collection, rowKey, text));
      for (const id of gone) remove.run(...id.split('\u0000'));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    for (const [collection, rowKey, text] of changes) written.set(rowId(collection, rowKey), text);
    for (const id of gone) written.delete(id);

    if (!permissionsFixed) {
      // SQLite creates its -wal/-shm side files with default permissions; keep them owner-only too.
      for (const side of [file, `${file}-wal`, `${file}-shm`]) {
        try { fs.chmodSync(side, 0o600); } catch { /* not created yet */ }
      }
      permissionsFixed = true;
    }
    return changes.length + gone.length;
  }

  function close() {
    if (closed) return;
    closed = true;
    db.close(); // folds the WAL back into the main file
  }

  return { file, load, save, close };
}

module.exports = { open, recordKey };
