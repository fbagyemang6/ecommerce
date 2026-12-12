# Tmall Homepage Clone

A visual and functional clone of the Tmall homepage. Plain HTML/CSS/JS on the frontend, a zero-dependency Node.js HTTP server on the backend, with products, accounts, carts, orders, and image-based search stored in JSON files.

## Run it

```bash
npm start
```

Open **http://localhost:3000**. No `npm install` needed — only Node.js 18+. Set `PORT=4000 npm start` to use another port.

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
- **Cart** — add items, change quantities with +/− buttons, remove items, and see live totals and free-shipping progress. Stock is enforced.
- **Checkout** — places an order, reduces stock, clears the cart, and shows it in **Order History** (top bar). Free shipping over ¥200, otherwise ¥10.
- **Find Similar** — upload or drop a photo (or click "Find similar" on any product). The browser extracts its dominant colours, the server matches them against product palettes and returns ranked matches with a match percentage. Uploads are saved locally and your recent searches are shown in Global Finds.
- **Product details** — click any product card for a larger image, description, brand, origin, stock, colour swatches, star rating, reviews, and one-click "Find similar".
- **Favorites** — tap the ♡ on any card to save a product; manage saved items from the Favorites link in the top bar.
- **Reviews & ratings** — signed-in users can post star ratings and reviews; verified-purchase badges are awarded automatically. Ratings appear on product cards.
- **Personalised picks** — "Picked for You" ranks products using your recently viewed items, favorites, cart, orders and colour preferences. A "Recently Viewed" strip lets you pick up where you left off.
- **Coupons** — apply `WELCOME20` (20% off ¥100+), `SAVE10` (¥10 off ¥50+), or `FREESHIP` in the cart before checkout.
- **Profile dashboard** — click your name in the top bar for order count, total spent, favorites, reviews, and visual-search stats.
- **Smart search** — the search box suggests products, brands and countries as you type, plus trending terms.
- **Comparison** — add up to four products with the ⇄ Compare button and view a side-by-side table of price, rating, brand, stock and colours.
- **Full checkout** — choose a saved address (or add one), pick standard/express/pickup delivery and a payment method, then place the order. Points are earned on every order.
- **Addresses & loyalty points** — manage delivery addresses in your profile and redeem points for coupon codes.
- **Admin dashboard** — provision an admin with `ADMIN_EMAIL` and `ADMIN_PASSWORD` to see store stats, manage products and stock, update order statuses, and view users. Customer supplied text is escaped before display, with browser security headers and a restrictive content security policy.

## API

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/api/products?search=&category=&origin=&brand=&global=&sort=&filter=` | Product list + facets |
| `GET` | `/api/products/:id` | Single product |
| `POST` | `/api/auth/register` | `{ name, email, password }` |
| `POST` | `/api/auth/login` | `{ email, password }` |
| `POST` | `/api/auth/logout` | End session |
| `GET` | `/api/auth` | Current user (or null) |
| `GET` | `/api/cart` | Cart with `items`, `count`, `subtotal` |
| `POST` | `/api/cart` | Add `{ id, quantity? }` |
| `PUT` | `/api/cart/:id` | Set `{ quantity }` (0 removes) |
| `DELETE` | `/api/cart/:id` | Remove item |
| `POST` | `/api/checkout` | Place order from cart |
| `GET` | `/api/orders` | Current owner's order history |
| `POST` | `/api/visual-search` | `{ image: dataURL, palette, category? }` → ranked matches |
| `GET` | `/api/visual-searches` | Recent visual searches |
| `GET` / `POST` | `/api/wishlist` | List favorites / toggle `{ id }` |
| `DELETE` | `/api/wishlist/:id` | Remove favorite |
| `GET` / `POST` | `/api/recently-viewed` | List / record `{ id }` |
| `GET` / `POST` | `/api/recommendations?limit=` | Personalised product picks |
| `GET` / `POST` | `/api/products/:id/reviews` | List / add `{ rating, title, body }` (sign-in required to add) |
| `GET` | `/api/coupons` | Available coupon codes |
| `POST` | `/api/coupons/validate` | `{ code, subtotal }` → validity + discount |
| `GET` | `/api/suggestions?q=` | Search suggestions + trending terms |
| `POST` | `/api/search` | Record a submitted search `{ term }` (feeds trending) |
| `GET` | `/api/profile` | Account stats + reviews |
| `GET` / `POST` | `/api/addresses` | List / create `{ name, phone, line1, ... }` |
| `PUT` / `DELETE` | `/api/addresses/:id` | Update / remove address |
| `GET` | `/api/rewards` | Points, rewards and redemptions |
| `POST` | `/api/rewards/redeem` | `{ rewardId }` → coupon code |
| `GET` | `/api/admin/stats` | Dashboard metrics (admin only) |
| `GET` / `POST` | `/api/admin/products` | List / create products (admin only) |
| `PUT` / `DELETE` | `/api/admin/products/:id` | Update / delete product (admin only) |
| `GET` | `/api/admin/orders?limit=&status=` | Admin only: list recent orders, optionally filtered by status (up to 100) |
| `PATCH` | `/api/admin/orders/:orderId` | Admin only: set `{ status }` to Confirmed, Processing, Shipped, Delivered, or Cancelled |
| `PATCH` | `/api/admin/products/:id` | Admin only: set `{ stock }` to a whole number from 0 to 1,000,000 |
| `GET` | `/api/admin/users` | All users (admin only) |

## Data

- `data/products.json` — seed catalog (brands, origins, colours, stock, descriptions)
- `data/store.json` — runtime state: users, sessions, carts, orders, visual searches (auto-created, gitignored, owner-only permissions)
- `data/uploads/` — uploaded search images (gitignored)

Delete `data/store.json` and `data/uploads/` while the server is stopped to reset everything. Set `DATA_DIR=/some/folder` to keep runtime state somewhere else.

Changes are saved within 1.5 seconds, in the background, and always on shutdown (Ctrl+C or `SIGTERM`).

## Security

- **Only the storefront is served**: `/index.html`, `/src/…` and `/uploads/…`. The data file, server code and anything else return 404.
- **Passwords** are hashed with scrypt (N=2^14, r=8, p=5, as recommended by OWASP) off the main thread. Hashes from older versions keep working and are upgraded automatically at the next sign-in.
- **Sessions**: the cookie holds a 256-bit random token; `store.json` keeps only its SHA-256, so a copy of the file can't be used to sign in. Expired sessions are removed automatically.
- **Sign-in throttling**: 5 free attempts, then waits of 2 s, 4 s, 8 s … up to 15 minutes (per email+IP and per IP).
- **Encryption at rest (optional)**: set `STORE_ENCRYPTION_KEY` to encrypt `store.json` with AES-256-GCM, which also detects tampering. An existing unencrypted file is encrypted on the next save.

```bash
# generate a key once and keep it safe — without it the data can't be read
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
STORE_ENCRYPTION_KEY='<that key>' npm start
```

The server refuses to start (with a clear message) if the file is encrypted and the key is missing or wrong. Uploaded images are not encrypted.
