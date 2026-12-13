'use strict';

// Cart, favorites, coupons, checkout and order history.
// Handles /api/cart, /api/wishlist, /api/coupons, /api/checkout, /api/orders.

const { randomBytes } = require('node:crypto');
const { json, readBody } = require('../lib/http');

module.exports = function cartRoutes(app) {
  const {
    DELIVERY, MAX_CART_LINES, addressesFor, cartSummary, couponFor, decorate,
    getCart, liveCartLines, markCouponUsed, pointsFor, productsIndex, resolveCoupon,
    saveStore, store, wishlistFor,
  } = app;

  // Returns app.NOT_HANDLED when no route here matches the request.
  return async function handle({ req, res, resource, rawId, id, method, ctx }) {
    /* ---- cart ---- */

    if (resource === 'cart' && id === null && method === 'GET') {
      return json(res, 200, cartSummary(ctx.ownerId));
    }

    if (resource === 'cart' && id === null && method === 'POST') {
      const body = await readBody(req);
      const product = store.products.find((p) => p.id === Number(body.id));
      if (!product) return json(res, 404, { error: 'Product not found' });
      const quantity = Math.max(1, Math.min(99, Number(body.quantity) || 1));
      const cart = getCart(ctx.ownerId);
      const line = cart.find((item) => item.id === product.id);
      const next = (line ? line.quantity : 0) + quantity;
      if (next > product.stock) return json(res, 400, { error: `Only ${product.stock} left in stock` });
      if (!line && cart.length >= MAX_CART_LINES) return json(res, 400, { error: `Your cart can hold up to ${MAX_CART_LINES} different products` });
      if (line) line.quantity = next;
      else cart.push({ id: product.id, name: product.name, price: product.price, img: product.img, tag: product.tag, quantity: next });
      saveStore();
      return json(res, 200, cartSummary(ctx.ownerId));
    }

    if (resource === 'cart' && id !== null && (method === 'PUT' || method === 'PATCH')) {
      const body = await readBody(req);
      const cart = getCart(ctx.ownerId);
      const line = cart.find((item) => item.id === id);
      if (!line) return json(res, 404, { error: 'Cart item not found' });
      const quantity = Number(body.quantity);
      if (!Number.isInteger(quantity) || quantity < 0) return json(res, 400, { error: 'Quantity must be a whole number' });
      if (quantity === 0) store.carts[ctx.ownerId] = cart.filter((item) => item.id !== id);
      else {
        const product = store.products.find((p) => p.id === id);
        if (quantity > (product?.stock ?? quantity)) return json(res, 400, { error: `Only ${product.stock} left in stock` });
        line.quantity = quantity;
      }
      saveStore();
      return json(res, 200, cartSummary(ctx.ownerId));
    }

    if (resource === 'cart' && id !== null && method === 'DELETE') {
      const cart = getCart(ctx.ownerId);
      const before = cart.length;
      store.carts[ctx.ownerId] = cart.filter((item) => item.id !== id);
      if (store.carts[ctx.ownerId].length === before) return json(res, 404, { error: 'Cart item not found' });
      saveStore();
      return json(res, 200, cartSummary(ctx.ownerId));
    }

    if (resource === 'checkout' && method === 'POST') {
      const body = await readBody(req);
      const items = liveCartLines(ctx.ownerId); // charged at today's prices, not the add-to-cart price
      if (!items.length) return json(res, 400, { error: 'Your cart is empty' });

      // Security: verify stock at checkout (I1 - prevents oversold orders)
      for (const item of items) {
        const product = productsIndex.get(item.id);
        if (item.quantity > product.stock) return json(res, 400, { error: `Only ${product.stock} of ${product.name} left` });
      }

      const subtotal = Number(items.reduce((sum, item) => sum + item.price * item.quantity, 0).toFixed(2));
      let discount = 0;
      let coupon = null;
      let couponCheck = null;
      if (body.code) {
        couponCheck = resolveCoupon(body.code, subtotal, ctx);
        if (couponCheck.error) return json(res, 400, { error: couponCheck.error });
        coupon = couponCheck.code;
        discount = couponCheck.discount;
      }
      const deliveryKey = DELIVERY[body.delivery] ? body.delivery : 'standard';
      const deliveryFee = deliveryKey === 'standard' ? (subtotal >= 200 ? 0 : DELIVERY.standard.fee) : DELIVERY[deliveryKey].fee;
      const shipping = couponCheck?.rule.type === 'shipping' ? 0 : deliveryFee;
      const savedAddress = body.addressId ? addressesFor(ctx.ownerId).find((a) => a.id === Number(body.addressId)) : null;
      const address = savedAddress || {
        name: String(body.address?.name || ctx.user?.name || 'Guest'),
        phone: String(body.address?.phone || ''),
        line1: String(body.address?.line1 || 'Address provided at checkout'),
        city: String(body.address?.city || ''),
      };
      const total = Number((subtotal - discount + shipping).toFixed(2));
      const pointsEarned = Math.floor(total);
      pointsFor(ctx.ownerId);
      store.points[ctx.ownerId] += pointsEarned;

      const order = {
        id: `TM${Date.now().toString(36).toUpperCase()}-${randomBytes(4).toString('hex')}`,
        ownerId: ctx.ownerId,
        ownerName: ctx.user?.name || 'Guest',
        createdAt: new Date().toISOString(),
        items,
        subtotal,
        coupon,
        discount,
        shippingAddress: address,
        delivery: { key: deliveryKey, label: DELIVERY[deliveryKey].label, fee: shipping },
        payment: String(body.payment || 'Card'),
        pointsEarned,
        shipping,
        total,
        status: 'Confirmed',
      };
      items.forEach((item) => {
        const product = productsIndex.get(item.id);
        if (product) product.stock = Math.max(0, product.stock - item.quantity);
      });
      if (couponCheck) markCouponUsed(couponCheck, ctx, order.id); // same tick as the check: no double spend
      store.orders.unshift(order);
      store.carts[ctx.ownerId] = [];
      saveStore();
      return json(res, 201, order);
    }

    if (resource === 'orders' && method === 'GET') {
      const orders = store.orders.filter((order) => order.ownerId === ctx.ownerId);
      // I5: compare string IDs (order.id is string, `id` from path is Number)
      if (id !== null) {
        const order = orders.find((o) => String(o.id) === String(id));
        return order ? json(res, 200, order) : json(res, 404, { error: 'Order not found' });
      }
      return json(res, 200, { orders, count: orders.length });
    }

    /* ---- wishlist ---- */

    if (resource === 'wishlist' && method === 'GET') {
      const ids = wishlistFor(ctx.ownerId);
      return json(res, 200, {
        ids,
        count: ids.length,
        products: ids.map((pid) => productsIndex.get(pid)).filter(Boolean).map(decorate),
      });
    }

    if (resource === 'wishlist' && method === 'POST') {
      const body = await readBody(req);
      const product = store.products.find((p) => p.id === Number(body.id));
      if (!product) return json(res, 404, { error: 'Product not found' });
      const ids = wishlistFor(ctx.ownerId);
      const index = ids.indexOf(product.id);
      if (index === -1) ids.push(product.id); else ids.splice(index, 1);
      saveStore();
      return json(res, 200, { saved: index === -1, count: ids.length, ids });
    }

    if (resource === 'wishlist' && id !== null && method === 'DELETE') {
      store.wishlists[ctx.ownerId] = wishlistFor(ctx.ownerId).filter((pid) => pid !== id);
      saveStore();
      return json(res, 200, { ids: store.wishlists[ctx.ownerId], count: store.wishlists[ctx.ownerId].length });
    }

    /* ---- coupons ---- */

    // Public codes for everyone, plus the shopper's own unused reward codes. Reward rules stay private.
    if (resource === 'coupons' && method === 'GET') {
      return json(res, 200, {
        coupons: store.coupons.filter((c) => c.public),
        mine: (store.redemptions[ctx.ownerId] || []).filter((r) => !r.usedAt).map(({ code, label }) => ({ code, label })),
      });
    }

    if (resource === 'coupons' && rawId === 'validate' && method === 'POST') {
      const body = await readBody(req);
      return json(res, 200, couponFor(body.code, Number(body.subtotal) || 0, ctx));
    }

    return app.NOT_HANDLED;
  };
};
