'use strict';

// My Account: profile, saved addresses and reward points.
// Handles /api/profile, /api/addresses, /api/rewards.

const { json, readBody } = require('../lib/http');

module.exports = function accountRoutes(app) {
  const {
    ADDRESS_FIELD_MAX, MAX_ADDRESSES, REWARDS, addressesFor, personalCouponCode, pointsFor,
    publicUser, saveStore, store, wishlistFor,
  } = app;

  // Returns app.NOT_HANDLED when no route here matches the request.
  return async function handle({ req, res, resource, rawId, id, method, ctx }) {
    if (resource === 'profile' && method === 'GET') {
      const orders = store.orders.filter((order) => order.ownerId === ctx.ownerId);
      const reviews = store.reviews.filter((review) => review.ownerId === ctx.ownerId);
      return json(res, 200, {
        user: publicUser(ctx.user),
        stats: {
          orders: orders.length,
          spent: Number(orders.reduce((sum, order) => sum + order.total, 0).toFixed(2)),
          reviews: reviews.length,
          wishlist: wishlistFor(ctx.ownerId).length,
          visualSearches: store.visualSearches.filter((s) => s.ownerId === ctx.ownerId).length,
          points: pointsFor(ctx.ownerId),
          addresses: addressesFor(ctx.ownerId).length,
        },
        reviews,
      });
    }

    /* ---- addresses ---- */

    if (resource === 'addresses' && method === 'GET') {
      const addresses = addressesFor(ctx.ownerId);
      return json(res, 200, {
        addresses,
        defaultId: addresses.find((a) => a.isDefault)?.id || addresses[0]?.id || null,
      });
    }

    if (resource === 'addresses' && method === 'POST') {
      const body = await readBody(req);
      const address = {
        id: Date.now(),
        name: String(body.name || '').trim(),
        phone: String(body.phone || '').trim(),
        line1: String(body.line1 || '').trim(),
        line2: String(body.line2 || '').trim(),
        city: String(body.city || '').trim(),
        region: String(body.region || '').trim(),
        postal: String(body.postal || '').trim(),
        isDefault: Boolean(body.isDefault),
      };
      if (!address.name || !address.phone || !address.line1) {
        return json(res, 400, { error: 'Name, phone and street address are required' });
      }
      if (['name', 'phone', 'line1', 'line2', 'city', 'region', 'postal'].some((field) => address[field].length > ADDRESS_FIELD_MAX)) {
        return json(res, 400, { error: `Each address field can be at most ${ADDRESS_FIELD_MAX} characters` });
      }
      const addresses = addressesFor(ctx.ownerId);
      if (addresses.length >= MAX_ADDRESSES) return json(res, 400, { error: `You can save up to ${MAX_ADDRESSES} addresses` });
      if (address.isDefault || !addresses.length) addresses.forEach((a) => { a.isDefault = false; });
      if (!addresses.length) address.isDefault = true;
      addresses.push(address);
      saveStore();
      return json(res, 201, address);
    }

    if (resource === 'addresses' && id !== null && method === 'PUT') {
      const address = addressesFor(ctx.ownerId).find((a) => a.id === id);
      if (!address) return json(res, 404, { error: 'Address not found' });
      const body = await readBody(req);
      ['name', 'phone', 'line1', 'line2', 'city', 'region', 'postal'].forEach((key) => {
        if (body[key] !== undefined) address[key] = String(body[key]).trim();
      });
      if (body.isDefault) addressesFor(ctx.ownerId).forEach((a) => { a.isDefault = a.id === id; });
      saveStore();
      return json(res, 200, address);
    }

    if (resource === 'addresses' && id !== null && method === 'DELETE') {
      const addresses = addressesFor(ctx.ownerId);
      const before = addresses.length;
      store.addresses[ctx.ownerId] = addresses.filter((a) => a.id !== id);
      if (store.addresses[ctx.ownerId].length === before) return json(res, 404, { error: 'Address not found' });
      if (!store.addresses[ctx.ownerId].some((a) => a.isDefault) && store.addresses[ctx.ownerId].length) {
        store.addresses[ctx.ownerId][0].isDefault = true;
      }
      saveStore();
      return json(res, 200, { addresses: store.addresses[ctx.ownerId] });
    }

    /* ---- loyalty points ---- */

    if (resource === 'rewards' && method === 'GET') {
      return json(res, 200, {
        points: pointsFor(ctx.ownerId),
        rewards: REWARDS,
        redeemed: store.redemptions[ctx.ownerId] || [],
      });
    }

    if (resource === 'rewards' && rawId === 'redeem' && method === 'POST') {
      if (!ctx.user) return json(res, 401, { error: 'Sign in to redeem points' });
      const body = await readBody(req);
      const reward = REWARDS.find((r) => r.id === body.rewardId);
      if (!reward) return json(res, 404, { error: 'Reward not found' });
      if (pointsFor(ctx.ownerId) < reward.cost) {
        return json(res, 400, { error: `You need ${reward.cost} points — you have ${pointsFor(ctx.ownerId)}` });
      }
      store.points[ctx.ownerId] -= reward.cost;
      const redeemed = store.redemptions[ctx.ownerId] || (store.redemptions[ctx.ownerId] = []);
      // A personal single-use code: worthless to anyone else, and spent once used at checkout.
      const entry = {
        id: reward.id,
        template: reward.code,
        code: personalCouponCode(reward.code),
        label: reward.label,
        createdAt: new Date().toISOString(),
        usedAt: null,
      };
      redeemed.unshift(entry);
      saveStore();
      return json(res, 200, { code: entry.code, label: entry.label, points: store.points[ctx.ownerId] });
    }

    return app.NOT_HANDLED;
  };
};
