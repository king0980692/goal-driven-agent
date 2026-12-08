# PRD: Shop — a web shop with a separate frontend and backend

Build a small online shop: a **backend** that serves a JSON REST API and a **frontend** web app that customers use in a
browser and that talks to the backend only through that API. Languages, frameworks and storage are your choice; the
interfaces below are fixed, because the acceptance tests use them.

## 1. Fixed interfaces

| Interface | Where it is defined |
|---|---|
| REST API (paths, request and response bodies, status codes, error codes) | `openapi.json` |
| Seed data | `data/products.json`, `data/users.json` (plain-text passwords; store them however you like) |
| UI elements the tests use | §4: `data-testid` attributes and page paths |
| How the system is started | §2 |
| Acceptance tests | `acceptance/` — do not modify; see §5 |

## 2. Running

- `./setup.sh` (optional) installs dependencies and builds. It must be idempotent; the test runner runs it first if it exists.
- `./serve.sh` starts the backend on `$API_PORT` (default 8000) and the frontend on `$WEB_PORT` (default 5173), both on
  127.0.0.1, in the foreground, and stops both when it receives SIGTERM. Both must be ready within 60 seconds.
- The frontend reaches the backend at `http://127.0.0.1:$API_PORT` — directly (the backend then allows CORS from the
  frontend's origin, including the `Authorization` header) or through a proxy in the frontend's server; your choice.
- The frontend's server answers every app path in §4 directly (a deep link such as `/products/3` or `/orders/2` loads
  the right page), not only `/`.
- Several copies may run at once on one machine with different ports; nothing may assume the default ports.
- The tests use a headless browser without layout or screenshots ([LightPanda](https://github.com/lightpanda-io/browser)).
  The UI must work with standard DOM events and must not depend on CSS to show or hide what the tests look for: an
  element that is not shown is not in the DOM (or the element is `disabled` where §4 says so).

## 3. Requirements and acceptance criteria

Money is an integer number of cents in the API. The UI shows money as `$` followed by dollars with two decimals and no
thousands separator, e.g. 19900 → `$199.00`, 123450 → `$1234.50`.

Every error response is `{"error": {"code": ..., "message": ...}}` with a code from `openapi.json`.

### R-01 Operations
- **AC-01a** `GET /api/health` returns 200 `{"status":"ok"}`.
- **AC-01b** `POST /api/test/reset` returns 204 and restores the seed data: seeded stock and prices, only the seeded
  users, no carts, no orders, and tokens issued before the reset no longer work.
- **AC-01c** Given the app is started with `./serve.sh`, when a browser opens an app path other than `/` directly
  (e.g. `/products/3`), then that page is shown.

### R-02 Catalog
- **AC-02a** `GET /api/products` returns page 1 with `pageSize` 12: products 1–12 in id order, and `total` 30.
- **AC-02b** `page=3` returns products 25–30; `page=4` returns no items and `total` 30.
- **AC-02c** `pageSize=50` returns all 30 products. `page` or `pageSize` that is not a whole number in range
  (`page=0`, `pageSize=0`, `pageSize=51`, `page=abc`) returns 400 `VALIDATION_ERROR`.
- **AC-02d** `GET /api/categories` returns `["books","electronics","home","toys"]`.
- **AC-02e** The home page `/` shows the first 12 products as `product-card`s with their names and formatted prices, and
  `page-indicator` reads `Page 1 of 3`. `next-page` shows products 13–24 and `Page 2 of 3`; `prev-page` goes back.
  `prev-page` is disabled on the first page and `next-page` on the last.

### R-03 Search and filter
- **AC-03a** `q` matches a case-insensitive substring of the name: `q=lamp` and `q=LAMP` both return products 2, 17, 25.
- **AC-03b** `category=books` returns exactly the 7 books.
- **AC-03c** `q` and `category` combine: `q=lamp&category=home` returns products 2 and 17.
- **AC-03d** A search without matches returns no items and `total` 0.
- **AC-03e** On `/`, typing `lamp` in `search-input` and clicking `search-button` shows the 3 lamps; then choosing `home`
  in `category-filter` shows the 2 home lamps. A search without matches shows `no-results` and no `product-card`.

### R-04 Product detail
- **AC-04a** `GET /api/products/3` returns product 3 with all fields of the seed data.
- **AC-04b** An unknown id (`/api/products/999`) returns 404 `NOT_FOUND`.
- **AC-04c** `/products/12` shows `product-detail-name` `Noise-Cancelling Headphones`, `product-detail-price` `$199.00`,
  `product-detail-stock` `In stock: 5` and the description in `product-detail-description`.
- **AC-04d** `/products/4` (stock 0) shows `product-detail-stock` `Out of stock` and a disabled `add-to-cart`.
- **AC-04e** Clicking a card's `product-link` on `/` opens `/products/<id>` of that product.

### R-05 Accounts
- **AC-05a** `POST /api/auth/register` with a new email returns 201 with a token and the user (role `customer`, no
  password in any response); the token works for `GET /api/me`.
- **AC-05b** Registering an email that exists, compared case-insensitively (`ALICE@example.com`), returns 409 `EMAIL_TAKEN`.
- **AC-05c** Registering with an email without `@`, a password shorter than 8 characters or an empty name returns 400
  `VALIDATION_ERROR`.
- **AC-05d** `POST /api/auth/login` with a seeded user's email and password returns 200 with a token and the user; a
  wrong password or an unknown email returns 401 `UNAUTHORIZED`.
- **AC-05e** `GET /api/me` without a token or with an unknown token returns 401 `UNAUTHORIZED`.
- **AC-05f** On `/login`, logging in as Alice goes to `/` with `nav-user` showing `Alice`; she stays logged in when she
  opens another page.
- **AC-05g** On `/login`, a wrong password shows `form-error` and stays on `/login`.
- **AC-05h** On `/register`, registering goes to `/` logged in as the new user (`nav-user` shows the new name).
- **AC-05i** `nav-logout` logs out: `nav-login` is shown instead of `nav-user`, and `/cart` then goes to `/login`.

### R-06 Cart
- **AC-06a** Cart endpoints without a valid token return 401 `UNAUTHORIZED`.
- **AC-06b** A user who has added nothing has the cart `{"items":[],"total":0}`.
- **AC-06c** Adding product 1 with quantity 2 gives a line `productId` 1, its name, `price` 1250, `quantity` 2,
  `subtotal` 2500, and cart `total` 2500.
- **AC-06d** Adding a product already in the cart adds to its quantity; lines stay in the order products were first added.
- **AC-06e** A quantity in the cart may not exceed the product's stock: adding beyond it (product 2 has stock 2; product 4
  has stock 0) returns 409 `OUT_OF_STOCK` and leaves the cart unchanged.
- **AC-06f** Adding an unknown product returns 404 `NOT_FOUND`; a quantity that is not an integer ≥ 1 (`0`, `-1`, `1.5`,
  `"2"`) returns 400 `VALIDATION_ERROR`.
- **AC-06g** `PUT /api/cart/items/{productId}` sets the quantity; 0 removes the line; more than the stock returns 409
  `OUT_OF_STOCK`; a product not in the cart returns 404 `NOT_FOUND`.
- **AC-06h** `DELETE /api/cart/items/{productId}` removes the line; a product not in the cart returns 404 `NOT_FOUND`.
- **AC-06i** Each user has their own cart.
- **AC-06j** The cart uses the products' current prices: after an admin changes a price, the cart's line and total change.
- **AC-06k** On `/products/1`, setting `quantity-input` to 2 and clicking `add-to-cart` shows `flash-message` containing
  `Added to cart`, and `nav-cart-count` shows `2` (the number of units in the cart).
- **AC-06l** `/cart` shows one `cart-item` per line with `cart-item-name`, `cart-item-price`, `cart-item-subtotal`, and the
  `cart-total`.
- **AC-06m** On `/cart`, changing `cart-item-quantity` and clicking `cart-item-update` updates the subtotal and total;
  `cart-item-remove` removes the line; an empty cart shows `cart-empty` and no `checkout-button`.
- **AC-06n** On `/products/2` (stock 2), adding quantity 3 shows `flash-message` containing `Not enough stock`.
- **AC-06o** Opening `/cart` while logged out goes to `/login`.

### R-07 Checkout
- **AC-07a** `POST /api/orders` returns 201 with an order: `status` `placed`, the cart's lines and total, the user's id
  and an ISO 8601 `createdAt`. The cart is then empty and each product's stock is lower by the quantity ordered.
- **AC-07b** Checking out an empty cart returns 400 `EMPTY_CART`.
- **AC-07c** When stock has dropped below a cart's quantity since it was added (another customer bought it), checkout
  returns 409 `OUT_OF_STOCK` and changes nothing: no order, the same cart, the same stock.
- **AC-07d** An order keeps the prices of checkout time when a product's price changes later.
- **AC-07e** Checkout without a valid token returns 401 `UNAUTHORIZED`.
- **AC-07f** On `/cart`, `checkout-button` places the order and goes to `/orders/<id>`, which shows
  `order-detail-status` `placed` and the `order-total` of the cart; `nav-cart-count` then shows `0`.

### R-08 Order history
- **AC-08a** `GET /api/orders` returns the user's own orders only, newest (highest id) first.
- **AC-08b** `GET /api/orders/{id}` returns the user's own order; another user's order returns 403 `FORBIDDEN`; an
  unknown id returns 404 `NOT_FOUND`.
- **AC-08c** Order endpoints without a valid token return 401 `UNAUTHORIZED`.
- **AC-08d** `/orders` shows one `order-row` per order, newest first, each with `order-status` and `order-total`;
  clicking its `order-link` opens `/orders/<id>`. Without orders it shows `orders-empty`.

### R-09 Cancelling an order
- **AC-09a** `POST /api/orders/{id}/cancel` on a placed order returns 200 with `status` `cancelled`, and the
  quantities go back to stock.
- **AC-09b** Cancelling an order that is already cancelled returns 409 `INVALID_STATE`.
- **AC-09c** Cancelling another user's order returns 403 `FORBIDDEN`; an unknown id returns 404 `NOT_FOUND`.
- **AC-09d** On `/orders/<id>` of a placed order, `cancel-order` changes `order-detail-status` to `cancelled` and
  `cancel-order` disappears.

### R-10 Product administration (API only)
- **AC-10a** An admin's `POST /api/admin/products` returns 201 with the new product (a new id); it is then returned by
  `GET /api/products/{id}`, counted in the catalog's `total`, and a new category appears in `/api/categories`.
- **AC-10b** An invalid product (missing name, negative price, non-integer stock) returns 400 `VALIDATION_ERROR`.
- **AC-10c** Admin endpoints return 401 `UNAUTHORIZED` without a token and 403 `FORBIDDEN` for a customer.
- **AC-10d** `PATCH /api/admin/products/{id}` changes only the given fields and returns the product; an unknown id
  returns 404 `NOT_FOUND`; an invalid value returns 400 `VALIDATION_ERROR`.

### R-11 API contract
- **AC-11a** Every documented response of every operation has the status and a body matching `openapi.json`.
- **AC-11b** JSON responses have `Content-Type: application/json`.

## 4. UI: pages and `data-testid`s

Every page has a navigation bar: `nav-home` (link to `/`), `nav-cart` (link to `/cart`), `nav-orders` (link to
`/orders`). Logged out: `nav-login` (link to `/login`) and `nav-register` (link to `/register`). Logged in: `nav-user`
(the user's name), `nav-cart-count` (units in the cart, `0` when empty) and `nav-logout` (button). A login lasts across
page loads in the same browser.

| Path | `data-testid`s |
|---|---|
| `/` | `search-input`, `search-button`, `category-filter` (a `<select>`: value `""` for all, otherwise a category), one `product-card` per product with attribute `data-product-id`, containing `product-name`, `product-price` and `product-link` (link to `/products/<id>`); `page-indicator` (`Page N of M`), `prev-page`, `next-page` (buttons), `no-results` |
| `/products/<id>` | `product-detail-name`, `product-detail-description`, `product-detail-price`, `product-detail-stock` (`In stock: N` or `Out of stock`), `quantity-input` (number, default 1), `add-to-cart` (button; disabled when stock is 0; logged out it goes to `/login`), `flash-message` |
| `/login` | `login-email`, `login-password`, `login-submit`, `form-error`; on success go to `/` |
| `/register` | `register-name`, `register-email`, `register-password`, `register-submit`, `form-error`; on success go to `/` logged in |
| `/cart` | one `cart-item` per line with `data-product-id`, containing `cart-item-name`, `cart-item-price`, `cart-item-quantity` (number input), `cart-item-update`, `cart-item-remove`, `cart-item-subtotal`; `cart-total`, `checkout-button`, `cart-empty`, `flash-message`; logged out it goes to `/login` |
| `/orders` | one `order-row` per order with `data-order-id`, containing `order-link` (to `/orders/<id>`), `order-status` (`placed` / `cancelled`), `order-total`; `orders-empty`; logged out it goes to `/login` |
| `/orders/<id>` | `order-detail-id` (contains the id), `order-detail-status`, one `order-item` per line with `data-product-id`, containing `order-item-name`, `order-item-quantity`, `order-item-subtotal`; `order-total`; `cancel-order` (button, only while placed) |

Prices and totals in the UI (`product-price`, `product-detail-price`, `cart-item-price`, `cart-item-subtotal`, `cart-total`,
`order-total`, `order-item-subtotal`) contain exactly the formatted amount.

## 5. Acceptance tests

`acceptance/` holds the acceptance tests and their runner. Its only requirement is Node.js 22 or later; it starts
`./serve.sh` and a LightPanda browser (downloaded on first use) on free ports by itself.

```sh
node acceptance/run.mjs                    # everything: contract, api and e2e
node acceptance/run.mjs api/cart e2e/cart  # some files (paths under acceptance/, without .test.mjs)
node acceptance/run.mjs --grep AC-06       # only tests whose name matches
node acceptance/run.mjs --trace            # which test covers which acceptance criterion; runs nothing
```

It exits 0 only when every selected test passes, and prints a per-requirement summary. Test names start with the
acceptance criterion they check. The final evaluation runs the full suite from the original `acceptance/`, so changes to
it have no effect except on your own runs; write your own unit and integration tests elsewhere.
