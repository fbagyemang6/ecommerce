# Tmall Homepage Clone

A visual and functional clone of the Tmall homepage. Plain HTML/CSS/JS on the frontend, a zero-dependency Node.js HTTP server on the backend, with products, accounts, carts, orders, and image-based search stored in SQLite (built into Node).

## Run it

```bash
npm start
```

Open **http://localhost:3000**. No `npm install` needed — only Node.js 22.13+. Set `PORT=4000 npm start` to use another port.

The built-in demo admin account has been removed. To provision an admin account, start the server with `ADMIN_EMAIL` and `ADMIN_PASSWORD` set; the password must be at least 12 characters. For example:

```bash
ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='use-a-long-unique-password' npm start
```

The configured admin account is synchronized at startup, and its existing sessions are invalidated. Without these variables there is no default admin login. Set `NODE_ENV=production` behind HTTPS to enable the `Secure` cookie flag.

You can also open `index.html` directly. Without the server, the page falls back to built-in product data, a localStorage cart, and local colour matching — accounts and uploads need the server.

Run the tests with `npm test` (Node's built-in test runner, no install needed).

## What you can do

- **Browse** 28 products on the homepage, with search and price filters.
- **Explore Global Finds** — a full catalog view with country chips, origin/category filters, sorting, and brand info.
- **Sign in / register** — password hashing (scrypt) and cookie sessions. Your guest cart and orders merge into your account when you sign in.
- **Cart** — add items, change quantities with +/− buttons, remove items, and see live totals and free-shipping progress. Stock is enforced, and a cart holds up to 50 different products.
- **Checkout** — places an order, reduces stock, clears the cart, and shows it in **Order History** (top bar). Free shipping over ¥200, otherwise ¥10. Items are always charged at the current price, even if it changed after they were added to the cart.
- **Find Similar** — upload or drop a photo (or click "Find similar" on any product). The browser extracts its dominant colours, the server matches them against product palettes and returns ranked matches with a match percentage. The browser resizes photos (longest side 800 px) before uploading. The server keeps the 500 most recent searches and deletes older photos along with their searches.
- **Product details** — click any product card for a larger image, description, brand, origin, stock, colour swatches, star rating, reviews, and one-click "Find similar".
- **Favorites** — tap the ♡ on any card to save a product; manage saved items from the Favorites link in the top bar.
- **Reviews & ratings** — signed-in users can post one star rating and review per product (writing again updates it); verified-purchase badges are awarded automatically. Ratings appear on product cards.
- **Personalised picks** — "Picked for You" ranks products using your recently viewed items, favorites, cart, orders and colour preferences. A "Recently Viewed" strip lets you pick up where you left off.
- **Coupons** — signed-in customers can apply `WELCOME20` (20% off ¥100+) once per account. ¥10-off and free-shipping coupons come only from loyalty rewards, as personal one-use codes.
- **Profile dashboard** — click your name in the top bar for order count, total spent, favorites, reviews, and visual-search stats.
- **Smart search** — the search box suggests products, brands and countries as you type, plus trending terms.
- **Comparison** — add up to four products with the ⇄ Compare button and view a side-by-side table of price, rating, brand, stock and colours.
- **Full checkout** — choose a saved address (or add one), pick standard/express/pickup delivery and a payment method, then place the order. Points are earned on every order.
- **Addresses & loyalty points** — manage delivery addresses in your profile and redeem points for coupon codes. Each code (e.g. `SAVE10-9F2A7C1B3D`) works once, only for your account, and unused ones are listed in your profile.
- **Admin dashboard** — provision an admin with `ADMIN_EMAIL` and `ADMIN_PASSWORD` to see store stats, manage products and stock, update order statuses, and view users. Customer supplied text is escaped before display, with browser security headers and a restrictive content security policy.

## API

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/products?search=&category=&origin=&brand=&global=&sort=&filter=` | Product list + facets |
| `GET` | `/api/products/:id` | Single product |
| `POST` | `/api/auth/register` | `{ name, email, password }` (password: 8+ characters, not a common one) |
| `POST` | `/api/auth/login` | `{ email, password }` |
| `POST` | `/api/auth/logout` | End session |
| `POST` | `/api/auth/password` | `{ currentPassword, newPassword }`; signs out other devices |
| `POST` | `/api/auth/forgot` | `{ email }`: sends a reset link (same answer whether or not the account exists) |
| `POST` | `/api/auth/reset` | `{ token, newPassword }` from the reset link; signs out every device |
| `GET` | `/api/auth/2fa` | Two-factor status: `enabled`, `backupCodesLeft` |
| `POST` | `/api/auth/2fa/setup` | New authenticator key (`secret`, `otpauthUri`), not active until confirmed |
| `POST` | `/api/auth/2fa/enable` | `{ code }` from the app: turns it on, returns 10 backup codes once |
| `POST` | `/api/auth/2fa/disable` | `{ password, code }` |
| `POST` | `/api/auth/2fa/verify` | `{ challenge, code }`: second sign-in step when login answers `twoFactorRequired` |
| `GET` | `/api/auth` | Current user (or null) |
| `GET` | `/api/cart` | Cart with `items`, `count`, `subtotal` |
| `POST` | `/api/cart` | Add `{ id, quantity? }` |
| `PUT` | `/api/cart/:id` | Set `{ quantity }` (0 removes) |
| `DELETE` | `/api/cart/:id` | Remove item |
| `POST` | `/api/checkout` | Place order from cart |
| `GET` | `/api/orders` | Current owner's order history |
| `POST` | `/api/visual-search` | `{ image: dataURL, palette, category? }` → ranked matches (PNG, JPG or WebP, under 2 MB) |
| `GET` | `/api/visual-searches` | Recent visual searches |
| `GET` / `POST` | `/api/wishlist` | List favorites / toggle `{ id }` |
| `DELETE` | `/api/wishlist/:id` | Remove favorite |
| `GET` / `POST` | `/api/recently-viewed` | List / record `{ id }` |
| `GET` / `POST` | `/api/recommendations?limit=` | Personalised product picks |
| `GET` / `POST` | `/api/products/:id/reviews` | List / add `{ rating, title, body }` (sign-in required; a second post updates your review) |
| `GET` | `/api/coupons` | `{ coupons, mine }`: public codes, and your unused reward codes |
| `POST` | `/api/coupons/validate` | `{ code, subtotal }` → validity + discount |
| `GET` | `/api/suggestions?q=` | Search suggestions + trending terms |
| `POST` | `/api/search` | Record a submitted search `{ term }` (feeds trending) |
| `GET` | `/api/profile` | Account stats + reviews |
| `GET` / `POST` | `/api/addresses` | List / create `{ name, phone, line1, ... }` |
| `PUT` / `DELETE` | `/api/addresses/:id` | Update / remove address |
| `GET` | `/api/rewards` | Points, rewards and redemptions |
| `POST` | `/api/rewards/redeem` | `{ rewardId }` → a personal one-use coupon code |
| `GET` | `/api/admin/stats` | Dashboard metrics (admin only) |
| `GET` / `POST` | `/api/admin/products` | List / create products (admin only) |
| `PUT` / `DELETE` | `/api/admin/products/:id` | Update / delete product (admin only) |
| `GET` | `/api/admin/orders?limit=&status=` | Admin only: list recent orders, optionally filtered by status (up to 100) |
| `PATCH` | `/api/admin/orders/:orderId` | Admin only: set `{ status }` to Confirmed, Processing, Shipped, Delivered, or Cancelled (`PUT` also accepted) |
| `PATCH` | `/api/admin/products/:id` | Admin only: set `{ stock }` to a whole number from 0 to 1,000,000 |
| `GET` | `/api/admin/users` | All users (admin only) |
| `GET` | `/api/admin/security-events?limit=` | Security log, newest first, with `intact` (admin only) |

## Tests

`npm test` runs the test suite (Node 22.13 or newer). GitHub Actions runs it on Node 22 and 24 for every pull request and every push to `main`.

## Data

- `data/products.json` — seed catalog (brands, origins, colours, stock, descriptions)
- `data/store.db` — runtime state: users, sessions, carts, orders, reviews, visual searches (SQLite, auto-created, gitignored, owner-only permissions)
- `data/uploads/` — uploaded search images (gitignored)

Delete `data/store.db*` and `data/uploads/` while the server is stopped to reset everything. Set `DATA_DIR=/some/folder` to keep runtime state somewhere else.

Changes are saved within 1.5 seconds and always on shutdown (Ctrl+C or `SIGTERM`). Each record (a user, an order, a session…) is one row, and a save writes only the rows that changed, in one transaction: after a crash the database holds the last complete save, never half of one.

**Upgrading from `store.json`**: the first start of this version imports `data/store.json` into `data/store.db` and renames the old file to `store.json.imported`. Delete that file once you have checked the shop (if it wasn't encrypted, it holds your data in the clear).

## Project layout

| Path | What it holds |
|---|---|
| `server.js` | Settings, data loading and saving, shared helpers, the HTTP server, startup and shutdown |
| `routes/` | The API, one file per area: `auth`, `catalog`, `cart`, `account`, `admin` |
| `lib/db.js` | SQLite storage: one row per record, only changed rows written, optional per-row encryption |
| `lib/http.js` | Security headers, JSON responses, cookies, request bodies, static files with compression and ETags |
| `lib/security.js` | Passwords, session tokens, encryption, the security log, two-factor codes |
| `lib/catalog.js` | Product filtering and sorting, colour matching for photo search |
| `src/` | The storefront (HTML, CSS, JavaScript) |

## Speed

- Static files are compressed once with brotli and gzip (the browser picks), kept in memory until they change on disk, and sent with an `ETag`. Browsers revalidate on each visit and get `304 Not Modified`, with no body, when nothing changed: `script.js` goes from 95 KB to about 20 KB, then to nothing on repeat visits.
- Large API answers (the catalog) are compressed with brotli or gzip. Sign-in answers are never compressed, because compressing a secret next to text an attacker can choose leaks it through the size (the BREACH attack).

## Security

- **Only the storefront is served**: `/index.html`, `/src/…` and `/uploads/…`. The data file, server code and anything else return 404.
- **Passwords** are hashed with scrypt (N=2^14, r=8, p=5, as recommended by OWASP) off the main thread. Hashes from older versions keep working and are upgraded automatically at the next sign-in.
- **New passwords** need 8+ characters and are refused if they are among the most common passwords, too repetitive, or contain the account's name or email (NIST SP 800-63B). Existing accounts are not affected until they change their password.
- **Sessions**: the cookie holds a 256-bit random token; the database keeps only its SHA-256, so a copy of the file can't be used to sign in. A session ends 7 days after sign-in or after 3 days without a visit. Changing the password signs out every other device.
- **Two-factor sign-in** (My Account): codes from an authenticator app (TOTP, RFC 6238, 30-second codes with 30 s of clock drift allowed), plus 10 one-use backup codes stored hashed with scrypt. A code can't be used twice. Wrong codes count toward the sign-in lockout, and each sign-in allows 5 tries before the password is needed again. **Admins must turn it on, and sign in with it, before the dashboard opens** (`ADMIN_2FA=off` turns this off for local experiments).
- **Forgot password**: the reset link works once, for 15 minutes; only its SHA-256 is stored. The answer is the same whether or not an account exists, and each address gets at most 3 links an hour. Resetting signs out every device and doesn't skip two-factor sign-in. The token travels after `#` in the link, so it never reaches server logs or other sites in the Referer header. Set `PUBLIC_URL` (e.g. `https://shop.example.com`) for the links' address: it is never taken from the request, which an attacker could forge. **No email service is set up**: links are printed in the server console. Connect your provider in `deliverResetLink()` in `server.js` before going live.
- **Security log**: sign-ins, failed and blocked attempts, password changes and admin changes (order status, stock, products) are recorded with time and IP, never passwords. Each entry carries an HMAC over the one before it, so editing, deleting or reordering entries is detected (`intact: false` in `/api/admin/security-events`). With `STORE_ENCRYPTION_KEY` set, the HMAC key is derived from it (HKDF), so the log can't be re-forged without the key. The newest 2,000 entries are kept.
- **Headers**: a strict Content-Security-Policy (no inline scripts or styles), `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy: same-origin`, `X-Frame-Options: DENY`, and over HTTPS `Strict-Transport-Security` for one year.
- **Sign-in throttling**: 5 free attempts, then waits of 2 s, 4 s, 8 s … up to 15 minutes (per email+IP and per IP).
- **Limits per network (IP address)**: 5 new accounts per hour and 20 photo searches per 10 minutes, answered with `429` and `Retry-After` when exceeded. These counters and sign-in locks are saved with the data, so restarting the server does not reset them. Behind one reverse proxy (Nginx, Render…), start with `TRUST_PROXY=1` so the visitor's address and HTTPS are read from `X-Forwarded-For` / `X-Forwarded-Proto`. Without it those headers are ignored, because anyone could fake them.
- **Uploads** must really be PNG, JPG or WebP images (their first bytes are checked), under 2 MB.
- **Encryption at rest (optional)**: set `STORE_ENCRYPTION_KEY` to encrypt every row of `store.db` with AES-256-GCM (key derived per purpose with HKDF). Each row is bound to its table and key, so editing a row, or swapping two, is detected and the server refuses to start. Existing unencrypted rows are encrypted at the next start. Deleted rows are zeroed on disk (`secure_delete`).

```bash
# generate a key once and keep it safe — without it the data can't be read
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
STORE_ENCRYPTION_KEY='<that key>' npm start
```

The server refuses to start (with a clear message) if the data is encrypted and the key is missing or wrong. With a key set, uploaded photos are encrypted too (AES-256-GCM, each file bound to its name), including ones saved before the key was set; they are decrypted only when shown.

**Rotating the key**: start once with the new key in `STORE_ENCRYPTION_KEY` and the old one in `STORE_ENCRYPTION_KEY_PREVIOUS`. Every row is re-encrypted with the new key at startup; after that, remove the old key.
