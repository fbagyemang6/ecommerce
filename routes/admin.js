'use strict';

// Admin dashboard: products, stock, orders, users and the security log. Admins only.
// Handles /api/admin.

const { json, readBody } = require('../lib/http');
const security = require('../lib/security');

module.exports = function adminRoutes(app) {
  const {
    AUDIT_KEY, ORDER_STATUSES, adminDenied, decorate, logSecurityEvent, productsIndex,
    publicUser, reviewStatsMap, saveStore, store,
  } = app;

  // Returns app.NOT_HANDLED when no route here matches the request.
  return async function handle({ req, res, url, resource, rawId, sub, id, method, ctx }) {
    /* ---- checkout + orders ---- */

    /* ---- admin order and inventory management ---- */

    if (resource === 'admin' && rawId === 'orders' && method === 'GET') {
      const denied = adminDenied(ctx);
      if (denied) return json(res, ...denied);
      const requestedLimit = Number(url.searchParams.get('limit')) || 50;
      const limit = Math.max(1, Math.min(100, requestedLimit));
      const status = url.searchParams.get('status');
      const orders = store.orders.filter((order) => !status || order.status === status).slice(0, limit);
      return json(res, 200, { orders, count: orders.length });
    }

    if (resource === 'admin' && rawId === 'orders' && sub && (method === 'PATCH' || method === 'PUT')) {
      const denied = adminDenied(ctx);
      if (denied) return json(res, ...denied);
      const body = await readBody(req);
      const status = String(body.status || '');
      if (!ORDER_STATUSES.has(status)) {
        return json(res, 400, { error: `Status must be one of: ${[...ORDER_STATUSES].join(', ')}` });
      }
      const order = store.orders.find((candidate) => candidate.id === sub);
      if (!order) return json(res, 404, { error: 'Order not found' });
      const from = order.status;
      order.status = status;
      logSecurityEvent(req, 'admin_order_status', { userId: ctx.user.id, orderId: order.id, from, to: status });
      return json(res, 200, order);
    }

    if (resource === 'admin' && rawId === 'products' && sub && method === 'PATCH') {
      const denied = adminDenied(ctx);
      if (denied) return json(res, ...denied);
      const productId = Number(sub);
      const product = store.products.find((candidate) => candidate.id === productId);
      if (!product) return json(res, 404, { error: 'Product not found' });
      const body = await readBody(req);
      if (!Number.isSafeInteger(body.stock) || body.stock < 0 || body.stock > 1_000_000) {
        return json(res, 400, { error: 'Stock must be a whole number from 0 to 1,000,000' });
      }
      const from = product.stock;
      product.stock = body.stock;
      logSecurityEvent(req, 'admin_stock', { userId: ctx.user.id, productId, from, to: body.stock });
      return json(res, 200, { product });
    }

    /* ---- admin dashboard ---- */

    if (resource === 'admin') {
      const denied = adminDenied(ctx);
      if (denied) return json(res, ...denied);
    }

    if (resource === 'admin' && rawId === 'stats' && method === 'GET') {
      const revenue = Number(store.orders.reduce((sum, o) => sum + o.total, 0).toFixed(2));
      const rated = store.products.map(decorate).filter((p) => p.reviewCount);
      const avgRating = rated.length ? Number((rated.reduce((sum, p) => sum + p.rating, 0) / rated.length).toFixed(1)) : 0;
      return json(res, 200, {
        users: store.users.length,
        orders: store.orders.length,
        revenue,
        products: store.products.length,
        lowStock: store.products.filter((p) => p.stock < 10).length,
        reviews: store.reviews.length,
        avgRating,
        recentOrders: store.orders.slice(0, 6),
        topProducts: rated.sort((a, b) => b.rating - a.rating).slice(0, 5),
      });
    }

    if (resource === 'admin' && rawId === 'products' && method === 'GET') {
      return json(res, 200, { products: store.products.map(decorate) });
    }

    if (resource === 'admin' && rawId === 'products' && method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '').trim();
      const price = Number(body.price);
      if (!name || !Number.isFinite(price) || price < 0) {
        return json(res, 400, { error: 'A name and a valid price are required' });
      }
      const product = {
        id: Math.max(0, ...store.products.map((p) => p.id)) + 1,
        name,
        price,
        tag: String(body.tag || 'General'),
        origin: String(body.origin || 'China'),
        brand: String(body.brand || 'Tmall'),
        stock: Math.max(0, Number(body.stock) || 0),
        new: Boolean(body.new),
        global: Boolean(body.global),
        colors: Array.isArray(body.colors) && body.colors.length ? body.colors.slice(0, 3).map(String) : ['#cccccc'],
        description: String(body.description || 'A quality pick from Tmall.'),
        img: String(body.img || 'https://images.unsplash.com/photo-1523275335684-37898b6baf30?w=460&h=460&fit=crop'),
      };
      store.products.unshift(product);
      productsIndex.set(product.id, product);
      saveStore();
      logSecurityEvent(req, 'admin_product_created', { userId: ctx.user.id, productId: product.id });
      return json(res, 201, decorate(product));
    }

    if (resource === 'admin' && rawId === 'products' && sub && (method === 'PUT' || method === 'DELETE')) {
      const targetId = Number(sub);
      const index = store.products.findIndex((p) => p.id === targetId);
      if (index === -1) return json(res, 404, { error: 'Product not found' });
      if (method === 'DELETE') {
        store.products.splice(index, 1);
        productsIndex.delete(targetId);
        reviewStatsMap.delete(targetId);
        logSecurityEvent(req, 'admin_product_deleted', { userId: ctx.user.id, productId: targetId });
        return json(res, 200, { ok: true });
      }
      const body = await readBody(req);
      ['name', 'tag', 'origin', 'brand', 'description', 'img'].forEach((key) => {
        if (body[key] !== undefined) store.products[index][key] = String(body[key]);
      });
      if (body.price !== undefined) store.products[index].price = Math.max(0, Number(body.price) || 0);
      if (body.stock !== undefined) store.products[index].stock = Math.max(0, Number(body.stock) || 0);
      if (body.new !== undefined) store.products[index].new = Boolean(body.new);
      if (body.global !== undefined) store.products[index].global = Boolean(body.global);
      if (Array.isArray(body.colors)) store.products[index].colors = body.colors.slice(0, 3).map(String);
      logSecurityEvent(req, 'admin_product_updated', { userId: ctx.user.id, productId: targetId });
      return json(res, 200, decorate(store.products[index]));
    }

    if (resource === 'admin' && rawId === 'security-events' && method === 'GET') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
      const { intact, brokenAt } = security.verifyEventChain(store.securityEvents, AUDIT_KEY);
      return json(res, 200, {
        intact,
        brokenAt,
        total: store.securityEvents.length,
        events: store.securityEvents.slice(-limit).reverse().map(({ prev, mac, ...event }) => event),
      });
    }

    if (resource === 'admin' && rawId === 'users' && method === 'GET') {
      const users = store.users.map((user) => {
        const ownerId = `u_${user.id}`;
        const orders = store.orders.filter((o) => o.ownerId === ownerId);
        return {
          ...publicUser(user),
          joined: user.createdAt,
          orders: orders.length,
          spent: Number(orders.reduce((sum, o) => sum + o.total, 0).toFixed(2)),
          points: store.points[ownerId] || 0,
        };
      });
      return json(res, 200, { users });
    }

    return app.NOT_HANDLED;
  };
};
