'use strict';

// Browsing the shop: products and reviews, search, suggestions, recommendations, photo search.
// Handles /api/products, /api/recommendations, /api/suggestions, /api/search, /api/recently-viewed, /api/visual-search, /api/visual-searches, /api/legal.

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { matchScore, productMatches, sortProducts } = require('../lib/catalog');
const { json, readBody } = require('../lib/http');
const security = require('../lib/security');

module.exports = function catalogRoutes(app) {
  const {
    IMAGE_SIGNATURES, MAX_UPLOAD_BYTES, UPLOAD_DIR, UPLOAD_KEYS, UPLOAD_LIMIT, clientIp,
    decorate, facets, productsIndex, recommend, reviewStats, saveStore,
    store, takeActionSlot, tooMany, trimVisualSearches, updateReviewStats, uploadsInProgress,
  } = app;

  // Returns app.NOT_HANDLED when no route here matches the request.
  return async function handle({ req, res, url, resource, sub, id, method, ctx }) {
    /* ---- products ---- */

    if (resource === 'products' && id === null && method === 'GET') {
      const products = sortProducts(store.products.filter((p) => productMatches(p, url)), url.searchParams.get('sort')).map(decorate);
      return json(res, 200, { products, count: products.length, facets: facets() });
    }

    if (resource === 'products' && id !== null && !sub && method === 'GET') {
      const product = store.products.find((p) => p.id === id);
      return product ? json(res, 200, decorate(product)) : json(res, 404, { error: 'Product not found' });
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

    if (resource === 'legal' && method === 'GET') {
      return json(res, 200, {
        disclaimer: 'This is an independent student demo store built for learning. It is not affiliated with, endorsed by or operated by Tmall, Alibaba Group or any of their companies. Product names and brands shown belong to their owners. No real orders are delivered and no payments are taken.',
        effectiveDate: '2026-12-12',
      });
    }

    return app.NOT_HANDLED;
  };
};
