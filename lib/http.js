'use strict';

// HTTP plumbing: security headers, JSON responses, cookies, request bodies, and the static
// file server (allowlisted folders, compression, revalidation with ETags).

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const security = require('./security');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const MAX_BODY_BYTES = 8_000_000;

/* ---------- headers ---------- */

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
  if (origin !== '*' && typeof origin === 'string') addVary(res, 'Origin');
}

function addVary(res, field) {
  const current = String(res.getHeader('Vary') || '').split(',').map((part) => part.trim()).filter(Boolean);
  if (!current.includes(field)) res.setHeader('Vary', [...current, field].join(', '));
}

/* ---------- compression ---------- */

const COMPRESSIBLE = /^(text\/|application\/(json|javascript)|image\/svg\+xml)/;
const MIN_COMPRESS_BYTES = 1024; // below this, headers cost more than compression saves
const brotli = promisify(zlib.brotliCompress);
const gzip = promisify(zlib.gzip);

// Picks the best encoding the client accepts: brotli, then gzip, else none. Honors q=0.
function acceptedEncoding(req) {
  const offered = new Map(String((req && req.headers['accept-encoding']) || '').toLowerCase().split(',').map((part) => {
    const [name, ...params] = part.split(';').map((piece) => piece.trim());
    const q = params.find((param) => param.startsWith('q='));
    return [name, q ? Number(q.slice(2)) : 1];
  }));
  if (offered.get('br') > 0) return 'br';
  if (offered.get('gzip') > 0) return 'gzip';
  return null;
}

/* ---------- JSON responses ---------- */

// Set res.compressible = true to allow compressing a large response. Never set it on responses
// that carry secrets (sign-in, two-factor set-up): with compression, a response's size can leak
// a secret to an attacker who can also put text into it (the BREACH attack).
function json(res, status, payload, headers = {}) {
  // Security: set all security headers BEFORE writeHead (headersSent would be true otherwise)
  securityHeaders(res);
  let body = Buffer.from(JSON.stringify(payload));
  const extra = {};
  if (res.compressible && status !== 204 && body.length >= MIN_COMPRESS_BYTES) {
    addVary(res, 'Accept-Encoding');
    const encoding = acceptedEncoding(res.req);
    if (encoding === 'br') {
      // Quality 4 is fast enough to run per request and still beats gzip.
      body = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } });
      extra['Content-Encoding'] = 'br';
    } else if (encoding === 'gzip') {
      body = zlib.gzipSync(body, { level: 6 });
      extra['Content-Encoding'] = 'gzip';
    }
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    ...(status === 204 ? {} : { 'Content-Length': body.length }),
    ...extra,
    ...headers,
  });
  res.end(status === 204 ? undefined : body);
}

/* ---------- cookies and bodies ---------- */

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

function readBody(req) {
  return new Promise((resolve, reject) => {
    // Security: check Content-Length BEFORE reading body (S5)
    const contentLength = Number(req.headers['content-length']);
    if (contentLength > MAX_BODY_BYTES) {
      req.destroy();
      return reject(new Error('Payload too large (max 8 MB)'));
    }
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      // Double-check while streaming (defense in depth)
      if (total > MAX_BODY_BYTES) {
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

/* ---------- static files ---------- */

function notFound(res, message = 'Not found') {
  if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end(message);
}

// The request's If-None-Match names this version of the file (weak comparison, as HTTP asks).
function isFresh(req, etag) {
  const header = req.headers['if-none-match'];
  if (!header) return false;
  return header === '*' || header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

/**
 * Serves the storefront: the entry page, files under src/, and uploaded search photos.
 * Files are read once, compressed once (brotli and gzip, at the highest level, since the work
 * is cached) and kept in memory until they change on disk. Browsers revalidate with the ETag
 * and get "304 Not Modified" with no body when nothing changed.
 */
function createStaticServer({ root, publicDir, uploadDir, uploadKeys }) {
  const cache = new Map(); // file path -> Promise of { mtimeMs, size, type, tag, variants }

  async function build(filePath, stat) {
    const body = await fs.promises.readFile(filePath);
    const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
    const tag = createHash('sha256').update(body).digest('base64url').slice(0, 27);
    const variants = { identity: body };
    if (COMPRESSIBLE.test(type) && body.length >= MIN_COMPRESS_BYTES) {
      const [br, gz] = await Promise.all([
        brotli(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } }),
        gzip(body, { level: 9 }),
      ]);
      if (br.length < body.length) variants.br = br;
      if (gz.length < body.length) variants.gzip = gz;
    }
    return { mtimeMs: stat.mtimeMs, size: stat.size, type, tag, variants };
  }

  async function asset(filePath) {
    const stat = await fs.promises.stat(filePath);
    if (!stat.isFile()) return null;
    const hit = cache.get(filePath);
    if (hit) {
      const entry = await hit.catch(() => null);
      if (entry && entry.mtimeMs === stat.mtimeMs && entry.size === stat.size) return entry;
    }
    const pending = build(filePath, stat);
    cache.set(filePath, pending); // concurrent first requests share one read and compression
    return pending;
  }

  function sendAsset(req, res, entry) {
    const compressible = entry.variants.br || entry.variants.gzip;
    const wanted = compressible ? acceptedEncoding(req) : null;
    const encoding = wanted && entry.variants[wanted] ? wanted : 'identity';
    const etag = encoding === 'identity' ? `"${entry.tag}"` : `"${entry.tag}-${encoding}"`;
    securityHeaders(res);
    const headers = {
      'Content-Type': entry.type,
      'Cache-Control': 'no-cache', // file names have no version in them: always revalidate (cheap, see 304)
      ETag: etag,
    };
    if (compressible) addVary(res, 'Accept-Encoding');
    if (isFresh(req, etag)) {
      res.writeHead(304, headers).end();
      return;
    }
    const body = entry.variants[encoding];
    if (encoding !== 'identity') headers['Content-Encoding'] = encoding;
    headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // Photos are at most 2 MB, so they are read whole and decrypted in memory when encrypted.
  function serveUpload(req, res, filePath, name) {
    fs.promises.readFile(filePath).then((buffer) => {
      let body = buffer;
      if (security.isEncryptedFile(buffer)) {
        try { body = security.decryptFile(buffer, uploadKeys(), name).plain; }
        catch { notFound(res); return; }
      }
      securityHeaders(res);
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'private, max-age=3600',
        'Content-Length': body.length,
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    }).catch(() => notFound(res));
  }

  return function serveStatic(req, res, url) {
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
      base = root;
      relative = 'index.html';
    } else if (pathname.startsWith('/src/')) {
      base = publicDir;
      relative = pathname.slice('/src/'.length);
    } else if (pathname.startsWith('/uploads/')) {
      base = uploadDir;
      relative = pathname.slice('/uploads/'.length);
    } else {
      notFound(res);
      return;
    }
    const filePath = path.resolve(base, relative);
    // Refuse anything that resolves outside its folder (e.g. /src/..%2f..%2fdata/store.db)
    if (!filePath.startsWith(base + path.sep)) {
      res.writeHead(403).end('Forbidden');
      return;
    }

    if (base === uploadDir) {
      serveUpload(req, res, filePath, path.basename(filePath));
      return;
    }
    asset(filePath)
      .then((entry) => (entry ? sendAsset(req, res, entry) : notFound(res)))
      .catch(() => notFound(res, 'File not available'));
  };
}

module.exports = {
  MIME,
  securityHeaders,
  addVary,
  acceptedEncoding,
  json,
  addCookie,
  parseCookies,
  readBody,
  createStaticServer,
};
