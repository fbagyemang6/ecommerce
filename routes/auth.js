'use strict';

// Sign-up, sign-in, sign-out, two-factor sign-in, password changes and resets.
// Handles /api/auth.

const { randomBytes } = require('node:crypto');
const { addCookie, json, readBody } = require('../lib/http');
const security = require('../lib/security');

module.exports = function authRoutes(app) {
  const {
    ADMIN_2FA_REQUIRED, DUMMY_PASSWORD_HASH, MAX_PASSWORD_LEN, RESET_EMAIL_LIMIT, RESET_LIMIT, RESET_TOKEN_MS,
    SIGNUP_LIMIT, TWO_FACTOR_CHALLENGE_MS, TWO_FACTOR_MAX_TRIES, TWO_FACTOR_SETUP_MS, checkSecondFactor, clearLoginAttempts,
    clientIp, deliverResetLink, getCart, logSecurityEvent, loginLockRemaining, loginThrottleKeys,
    mergeGuestInto, publicBaseUrl, publicUser, recordLoginAttempt, saveStore, secureFlag,
    startSession, store, takeActionSlot, tooMany, twoFactorChallenges, usersById,
  } = app;

  // Returns app.NOT_HANDLED when no route here matches the request.
  return async function handle({ req, res, resource, rawId, sub, id, method, ctx }) {
    /* ---- authentication ---- */

    if (resource === 'auth' && !rawId && method === 'GET') {
      return json(res, 200, { user: publicUser(ctx.user) });
    }

    /* ---- two-factor sign-in ---- */

    if (resource === 'auth' && rawId === '2fa' && !sub && method === 'GET') {
      if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
      const twoFactor = ctx.user.twoFactor;
      return json(res, 200, {
        enabled: Boolean(twoFactor),
        backupCodesLeft: twoFactor ? twoFactor.backupCodes.length : 0,
        requiredForAdmin: ctx.user.role === 'admin' && ADMIN_2FA_REQUIRED,
        thisSessionVerified: Boolean(ctx.session?.mfa),
      });
    }

    // Step 1 of turning it on: a new secret for the authenticator app (not active until confirmed).
    if (resource === 'auth' && rawId === '2fa' && sub === 'setup' && method === 'POST') {
      if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
      if (ctx.user.twoFactor) return json(res, 409, { error: 'Two-factor sign-in is already on' });
      const secret = security.newTotpSecret();
      ctx.user.twoFactorPending = { secret, createdAt: Date.now() };
      saveStore();
      return json(res, 200, { secret, otpauthUri: security.otpauthUri(secret, ctx.user.email, 'Tmall Demo') });
    }

    // Step 2: a code from the app proves it was set up correctly. Returns the backup codes, once.
    if (resource === 'auth' && rawId === '2fa' && sub === 'enable' && method === 'POST') {
      if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
      const user = ctx.user;
      const pending = user.twoFactorPending;
      if (!pending || Date.now() - pending.createdAt > TWO_FACTOR_SETUP_MS) {
        return json(res, 400, { error: 'Start the set-up again: it expired after 10 minutes' });
      }
      const { code } = await readBody(req);
      const step = security.verifyTotp(pending.secret, code);
      if (step === null) return json(res, 400, { error: 'That code is not right. Check the time on your phone and try the newest code.' });
      const backupCodes = security.newBackupCodes();
      const hashes = await Promise.all(backupCodes.map((c) => security.hashPassword(security.normalizeBackupCode(c))));
      user.twoFactor = { secret: pending.secret, enabledAt: new Date().toISOString(), lastCounter: step, backupCodes: hashes };
      delete user.twoFactorPending;
      if (ctx.session) ctx.session.mfa = true; // just proved they hold the authenticator
      logSecurityEvent(req, 'two_factor_enabled', { userId: user.id });
      return json(res, 200, { enabled: true, backupCodes });
    }

    // Turning it off needs the password and a current code (or a backup code).
    if (resource === 'auth' && rawId === '2fa' && sub === 'disable' && method === 'POST') {
      if (!ctx.user) return json(res, 401, { error: 'Sign in first' });
      const user = ctx.user;
      if (!user.twoFactor) return json(res, 400, { error: 'Two-factor sign-in is not on' });
      const { password, code } = await readBody(req);
      const throttleKeys = loginThrottleKeys(user.email, clientIp(req));
      const waitMs = loginLockRemaining(throttleKeys);
      if (waitMs > 0) {
        const seconds = Math.ceil(waitMs / 1000);
        return json(res, 429, { error: `Too many attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
      }
      recordLoginAttempt(throttleKeys);
      const passwordOk = String(password || '').length <= MAX_PASSWORD_LEN && await security.verifyPassword(String(password || ''), user.passwordHash);
      if (!passwordOk || !(await checkSecondFactor(user, code))) {
        logSecurityEvent(req, 'two_factor_disable_failed', { userId: user.id });
        return json(res, 401, { error: 'Password or code is not right' });
      }
      clearLoginAttempts(throttleKeys);
      delete user.twoFactor;
      if (ctx.session) ctx.session.mfa = false;
      logSecurityEvent(req, 'two_factor_disabled', { userId: user.id });
      return json(res, 200, { enabled: false });
    }

    // Sign-in step 2: the code from the app, or a backup code, for the challenge from step 1.
    if (resource === 'auth' && rawId === '2fa' && sub === 'verify' && method === 'POST') {
      const { challenge, code } = await readBody(req);
      const key = security.hashSessionToken(String(challenge || ''));
      const pending = twoFactorChallenges.get(key);
      if (!pending || pending.expiresAt < Date.now()) {
        twoFactorChallenges.delete(key);
        return json(res, 401, { error: 'Your sign-in timed out. Enter your email and password again.', code: 'challenge_expired' });
      }
      const user = usersById.get(pending.userId);
      if (!user?.twoFactor) {
        twoFactorChallenges.delete(key);
        return json(res, 401, { error: 'Enter your email and password again.', code: 'challenge_expired' });
      }
      const throttleKeys = loginThrottleKeys(user.email, clientIp(req));
      const waitMs = loginLockRemaining(throttleKeys);
      if (waitMs > 0) {
        const seconds = Math.ceil(waitMs / 1000);
        return json(res, 429, { error: `Too many attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
      }
      recordLoginAttempt(throttleKeys);
      pending.tries += 1;
      const method2 = await checkSecondFactor(user, code);
      if (!method2) {
        if (pending.tries >= TWO_FACTOR_MAX_TRIES) twoFactorChallenges.delete(key);
        logSecurityEvent(req, 'two_factor_failed', { userId: user.id });
        return json(res, 401, {
          error: pending.tries >= TWO_FACTOR_MAX_TRIES ? 'Too many wrong codes. Enter your email and password again.' : 'That code is not right',
          code: pending.tries >= TWO_FACTOR_MAX_TRIES ? 'challenge_expired' : undefined,
        });
      }
      twoFactorChallenges.delete(key);
      clearLoginAttempts(throttleKeys);
      startSession(res, req, user, { mfa: true });
      mergeGuestInto(user, ctx);
      logSecurityEvent(req, 'sign_in', { userId: user.id, email: user.email, secondFactor: method2 });
      return json(res, 200, {
        user: publicUser(user),
        cart: getCart(`u_${user.id}`).length,
        backupCodesLeft: user.twoFactor.backupCodes.length,
      });
    }

    /* ---- forgot password ---- */

    // Always the same answer, whether or not the email has an account, so this can't be used
    // to find out who shops here. The link goes to the account's email (see deliverResetLink).
    if (resource === 'auth' && rawId === 'forgot' && method === 'POST') {
      const { email } = await readBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 254);
      const wait = takeActionSlot(`reset:${clientIp(req)}`, RESET_LIMIT);
      if (wait) return tooMany(res, wait, 'password reset requests from your network');
      const answer = { ok: true, message: 'If an account uses that email, a reset link is on its way. It works once, for 15 minutes.' };
      const user = store.users.find((u) => u.email === cleanEmail);
      if (!user || takeActionSlot(`reset-email:${cleanEmail}`, RESET_EMAIL_LIMIT)) return json(res, 200, answer);
      // One live link per account: a new request cancels the older ones.
      Object.entries(store.passwordResets).forEach(([hash, reset]) => { if (reset.userId === user.id) delete store.passwordResets[hash]; });
      const token = security.newSessionToken();
      store.passwordResets[security.hashSessionToken(token)] = { userId: user.id, expiresAt: Date.now() + RESET_TOKEN_MS };
      logSecurityEvent(req, 'password_reset_requested', { userId: user.id });
      deliverResetLink(user, `${publicBaseUrl()}/src/index.html#reset=${token}`);
      return json(res, 200, answer);
    }

    if (resource === 'auth' && rawId === 'reset' && method === 'POST') {
      const { token, newPassword } = await readBody(req);
      const hash = security.hashSessionToken(String(token || ''));
      const reset = store.passwordResets[hash];
      if (!reset || reset.expiresAt < Date.now()) {
        if (reset) { delete store.passwordResets[hash]; saveStore(); }
        return json(res, 400, { error: 'This reset link is invalid or has expired. Ask for a new one.' });
      }
      const user = usersById.get(reset.userId);
      if (!user) return json(res, 400, { error: 'This reset link is invalid or has expired. Ask for a new one.' });
      const next = String(newPassword || '');
      if (next.length > MAX_PASSWORD_LEN) return json(res, 400, { error: `Password must be at most ${MAX_PASSWORD_LEN} characters` });
      const weak = security.passwordProblem(next, { email: user.email, name: user.name });
      if (weak) return json(res, 400, { error: weak });
      delete store.passwordResets[hash]; // used up before the await, so it can't be used twice
      user.passwordHash = await security.hashPassword(next);
      user.passwordChangedAt = new Date().toISOString();
      // Sign out everywhere. No automatic sign-in: with two-factor on, the code is still needed.
      Object.keys(store.sessions).forEach((key) => { if (store.sessions[key]?.userId === user.id) delete store.sessions[key]; });
      clearLoginAttempts(loginThrottleKeys(user.email, clientIp(req)));
      logSecurityEvent(req, 'password_reset', { userId: user.id });
      return json(res, 200, { ok: true });
    }

    if (resource === 'auth' && rawId === 'register' && method === 'POST') {
      const { name, email, password } = await readBody(req);
      const cleanName = String(name || '').trim();
      const cleanEmail = String(email || '').trim().toLowerCase();
      const cleanPassword = String(password || '');
      if (cleanName.length < 2 || cleanName.length > 40) return json(res, 400, { error: 'Name must be 2–40 characters' });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return json(res, 400, { error: 'Enter a valid email address' });
      if (cleanPassword.length > MAX_PASSWORD_LEN) return json(res, 400, { error: `Password must be at most ${MAX_PASSWORD_LEN} characters` });
      const weak = security.passwordProblem(cleanPassword, { email: cleanEmail, name: cleanName });
      if (weak) return json(res, 400, { error: weak });
      if (store.users.some((u) => u.email === cleanEmail)) return json(res, 409, { error: 'That email is already in use' });
      // Counted before hashing, so typos don't use up the allowance but parallel bursts can't exceed it.
      const signupWait = takeActionSlot(`signup:${clientIp(req)}`, SIGNUP_LIMIT);
      if (signupWait) return tooMany(res, signupWait, 'new accounts from your network');

      const passwordHash = await security.hashPassword(cleanPassword); // off the event loop
      // Re-check after the await: a parallel request may have registered this email meanwhile.
      if (store.users.some((u) => u.email === cleanEmail)) return json(res, 409, { error: 'That email is already in use' });
      const user = {
        id: `u_${Date.now().toString(36)}_${randomBytes(8).toString('hex')}`, // I4 - more entropy
        name: cleanName,
        email: cleanEmail,
        passwordHash,
        createdAt: new Date().toISOString(),
      };
      store.users.push(user);
      usersById.set(user.id, user);
      mergeGuestInto(user, ctx);
      startSession(res, req, user);
      logSecurityEvent(req, 'account_created', { userId: user.id, email: cleanEmail });
      saveStore();
      return json(res, 201, { user: publicUser(user) });
    }

    if (resource === 'auth' && rawId === 'login' && method === 'POST') {
      const { email, password } = await readBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase();
      const user = store.users.find((u) => u.email === cleanEmail);
      // Security: login throttling (S5) — policy lives in loginThrottleKeys() / lockoutMs()
      const throttleKeys = loginThrottleKeys(cleanEmail, clientIp(req));
      const waitMs = loginLockRemaining(throttleKeys);
      if (waitMs > 0) {
        const seconds = Math.ceil(waitMs / 1000);
        logSecurityEvent(req, 'sign_in_blocked', { email: cleanEmail.slice(0, 120), retryAfter: seconds });
        return json(res, 429, { error: `Too many sign-in attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
      }
      recordLoginAttempt(throttleKeys);

      // Security: same work for every email (S2): unknown emails are checked against a hash
      // precomputed at startup, and scrypt runs off the event loop, so no request can stall the server.
      const cleanPassword = String(password || '');
      const passwordOk = cleanPassword.length <= MAX_PASSWORD_LEN
        && await security.verifyPassword(cleanPassword, user ? user.passwordHash : DUMMY_PASSWORD_HASH);
      if (!user || !passwordOk) {
        logSecurityEvent(req, 'sign_in_failed', { email: cleanEmail.slice(0, 120), knownAccount: Boolean(user) });
        return json(res, 401, { error: 'Incorrect email or password' });
      }
      // Upgrade hashes made with an older format or cost, in the background (sign-in isn't delayed).
      if (security.needsRehash(user.passwordHash)) {
        security.hashPassword(cleanPassword)
          .then((upgraded) => { user.passwordHash = upgraded; saveStore(); })
          .catch((error) => console.error('Password rehash failed:', error));
      }

      // Two-factor sign-in: the password was right, but no session until the code is too.
      // The attempt counters are NOT cleared yet, so guessing codes still runs into the lockout.
      if (user.twoFactor) {
        const challenge = security.newSessionToken();
        twoFactorChallenges.set(security.hashSessionToken(challenge), {
          userId: user.id, expiresAt: Date.now() + TWO_FACTOR_CHALLENGE_MS, tries: 0,
        });
        return json(res, 200, { twoFactorRequired: true, challenge });
      }
      clearLoginAttempts(throttleKeys);

      startSession(res, req, user);
      mergeGuestInto(user, ctx);
      logSecurityEvent(req, 'sign_in', { userId: user.id, email: user.email });
      saveStore();
      return json(res, 200, { user: publicUser(user), cart: getCart(`u_${user.id}`).length });
    }

    // Change password: needs the current one, applies the new-password policy, and signs out
    // every other device by replacing all of this user's sessions with a fresh one.
    if (resource === 'auth' && rawId === 'password' && method === 'POST') {
      if (!ctx.user) return json(res, 401, { error: 'Sign in to change your password' });
      const { currentPassword, newPassword } = await readBody(req);
      const current = String(currentPassword || '');
      const next = String(newPassword || '');
      // Shares the sign-in lockout, so this route can't be used to guess the current password.
      const throttleKeys = loginThrottleKeys(ctx.user.email, clientIp(req));
      const waitMs = loginLockRemaining(throttleKeys);
      if (waitMs > 0) {
        const seconds = Math.ceil(waitMs / 1000);
        return json(res, 429, { error: `Too many attempts. Try again in ${seconds}s.`, retryAfter: seconds }, { 'Retry-After': String(seconds) });
      }
      recordLoginAttempt(throttleKeys);
      const ok = current.length <= MAX_PASSWORD_LEN && await security.verifyPassword(current, ctx.user.passwordHash);
      if (!ok) {
        logSecurityEvent(req, 'password_change_failed', { userId: ctx.user.id });
        return json(res, 401, { error: 'Your current password is incorrect' });
      }
      clearLoginAttempts(throttleKeys);
      if (next.length > MAX_PASSWORD_LEN) return json(res, 400, { error: `Password must be at most ${MAX_PASSWORD_LEN} characters` });
      const weak = security.passwordProblem(next, { email: ctx.user.email, name: ctx.user.name });
      if (weak) return json(res, 400, { error: weak });
      if (next === current) return json(res, 400, { error: 'Choose a password different from your current one' });
      const user = ctx.user;
      user.passwordHash = await security.hashPassword(next);
      user.passwordChangedAt = new Date().toISOString();
      startSession(res, req, user); // drops every session of this user, then issues a new one
      logSecurityEvent(req, 'password_changed', { userId: user.id });
      saveStore();
      return json(res, 200, { ok: true });
    }

    if (resource === 'auth' && rawId === 'logout' && method === 'POST') {
      if (ctx.sessionKey) {
        delete store.sessions[ctx.sessionKey];
        logSecurityEvent(req, 'sign_out', { userId: ctx.user?.id });
      }
      addCookie(res, `tmall_session=; Path=/; HttpOnly; SameSite=Lax${secureFlag(req)}; Max-Age=0`);
      return json(res, 200, { ok: true });
    }

    return app.NOT_HANDLED;
  };
};
