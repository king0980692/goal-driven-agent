// Reference backend for bench/shop: the smallest implementation of openapi.json, no dependencies. It exists only to show
// that the acceptance tests can all pass; it is never given to the Supervisor. State lives in memory and is written to
// $DATA_DIR/db.json (default ./var) after every request that may change it, and read back at startup (R-13).
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';

const root = process.argv[2] ?? process.cwd();
const port = Number(process.env.API_PORT ?? 8000);
const seed = name => JSON.parse(readFileSync(join(root, 'data', name), 'utf8'));
const dataDir = process.env.DATA_DIR || join(root, 'var');
const dbFile = join(dataDir, 'db.json');
const MAPS = ['products', 'users', 'sessions', 'carts', 'orders'];

let db;
function reset() {
  const products = seed('products.json');
  const users = seed('users.json');
  db = {
    products: new Map(products.map(p => [p.id, p])),
    users: new Map(users.map(u => [u.id, u])),
    sessions: new Map(),
    carts: new Map(),        // userId -> [{ productId, quantity }]
    orders: new Map(),
    reviews: [],
    nextReviewId: 1,
    nextProductId: Math.max(...products.map(p => p.id)) + 1,
    nextUserId: Math.max(...users.map(u => u.id)) + 1,
    nextOrderId: 1,
  };
}
function save() {
  mkdirSync(dataDir, { recursive: true });
  const plain = { ...db };
  for (const name of MAPS) plain[name] = [...db[name]];
  writeFileSync(`${dbFile}.tmp`, JSON.stringify(plain));
  renameSync(`${dbFile}.tmp`, dbFile);
}
function load() {
  const plain = JSON.parse(readFileSync(dbFile, 'utf8'));
  for (const name of MAPS) plain[name] = new Map(plain[name]);
  db = plain;
}
if (existsSync(dbFile)) load(); else { reset(); save(); }

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}
const fail = (status, code, message) => { throw new HttpError(status, code, message); };
const invalid = message => fail(400, 'VALIDATION_ERROR', message);

const publicUser = ({ id, email, name, role }) => ({ id, email, name, role });
const isCount = (value, min) => Number.isInteger(value) && value >= min;

function auth(req) {
  const token = (req.headers.authorization ?? '').match(/^Bearer (.+)$/)?.[1];
  const user = token && db.users.get(db.sessions.get(token));
  if (!user) fail(401, 'UNAUTHORIZED', 'Log in first');
  return user;
}
function admin(req) {
  const user = auth(req);
  if (user.role !== 'admin') fail(403, 'FORBIDDEN', 'Admins only');
  return user;
}
function issue(user) {
  const token = randomBytes(24).toString('hex');
  db.sessions.set(token, user.id);
  return { token, user: publicUser(user) };
}

function productOr404(id) {
  const product = db.products.get(Number(id));
  if (!product) fail(404, 'NOT_FOUND', `No product ${id}`);
  return product;
}
function cartOf(userId) {
  if (!db.carts.has(userId)) db.carts.set(userId, []);
  return db.carts.get(userId);
}
function cartView(userId) {
  const items = cartOf(userId).map(({ productId, quantity }) => {
    const { name, price } = db.products.get(productId);
    return { productId, name, price, quantity, subtotal: price * quantity };
  });
  return { items, total: items.reduce((sum, item) => sum + item.subtotal, 0) };
}
function orderOf(req, id) {
  const user = auth(req);
  const order = db.orders.get(Number(id));
  if (!order) fail(404, 'NOT_FOUND', `No order ${id}`);
  if (order.userId !== user.id) fail(403, 'FORBIDDEN', 'Not your order');
  return order;
}

function productFields(body, partial) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) invalid('A JSON object is required');
  const rules = {
    name: v => typeof v === 'string' && v.length > 0,
    description: v => typeof v === 'string',
    price: v => isCount(v, 0),
    category: v => typeof v === 'string' && v.length > 0,
    stock: v => isCount(v, 0),
  };
  const fields = {};
  for (const [key, ok] of Object.entries(rules)) {
    if (body[key] === undefined) {
      if (!partial) invalid(`${key} is required`);
      continue;
    }
    if (!ok(body[key])) invalid(`${key} is invalid`);
    fields[key] = body[key];
  }
  return fields;
}

const routes = [
  ['GET', /^\/api\/health$/, () => [200, { status: 'ok' }]],
  ['POST', /^\/api\/test\/reset$/, () => { reset(); return [204]; }],

  ['POST', /^\/api\/auth\/register$/, (req, body) => {
    const { email, password, name } = body ?? {};
    if (typeof email !== 'string' || !email.includes('@')) invalid('A valid email is required');
    if (typeof password !== 'string' || password.length < 8) invalid('The password needs at least 8 characters');
    if (typeof name !== 'string' || !name.trim()) invalid('A name is required');
    if ([...db.users.values()].some(u => u.email.toLowerCase() === email.toLowerCase())) fail(409, 'EMAIL_TAKEN', 'That email is already registered');
    const user = { id: db.nextUserId++, email, password, name, role: 'customer' };
    db.users.set(user.id, user);
    return [201, issue(user)];
  }],
  ['POST', /^\/api\/auth\/login$/, (req, body) => {
    const { email, password } = body ?? {};
    if (typeof email !== 'string' || typeof password !== 'string') invalid('email and password are required');
    const user = [...db.users.values()].find(u => u.email.toLowerCase() === email.toLowerCase());
    if (!user || user.password !== password) fail(401, 'UNAUTHORIZED', 'Wrong email or password');
    return [200, issue(user)];
  }],
  ['GET', /^\/api\/me$/, req => [200, publicUser(auth(req))]],

  ['GET', /^\/api\/categories$/, () => [200, [...new Set([...db.products.values()].map(p => p.category))].sort()]],
  ['GET', /^\/api\/products$/, (req, body, match, query) => {
    const number = (name, fallback, max) => {
      if (!query.has(name)) return fallback;
      const value = query.get(name);
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) invalid(`${name} must be a whole number from 1 to ${max}`);
      return Number(value);
    };
    const page = number('page', 1, Number.MAX_SAFE_INTEGER);
    const pageSize = number('pageSize', 12, 50);
    const q = (query.get('q') ?? '').toLowerCase();
    const category = query.get('category');
    const matching = [...db.products.values()]
      .filter(p => (!q || p.name.toLowerCase().includes(q)) && (!category || p.category === category))
      .sort((a, b) => a.id - b.id);
    return [200, { items: matching.slice((page - 1) * pageSize, page * pageSize), total: matching.length, page, pageSize }];
  }],
  ['GET', /^\/api\/products\/([^/]+)$/, (req, body, [, id]) => [200, productOr404(id)]],

  ['GET', /^\/api\/cart$/, req => [200, cartView(auth(req).id)]],
  ['POST', /^\/api\/cart\/items$/, (req, body) => {
    const user = auth(req);
    const { productId, quantity } = body ?? {};
    if (!Number.isInteger(productId) || !isCount(quantity, 1)) invalid('productId and a quantity of at least 1 are required');
    const product = productOr404(productId);
    const cart = cartOf(user.id);
    const line = cart.find(l => l.productId === product.id);
    if ((line?.quantity ?? 0) + quantity > product.stock) fail(409, 'OUT_OF_STOCK', `Only ${product.stock} in stock`);
    if (line) line.quantity += quantity;
    else cart.push({ productId: product.id, quantity });
    return [200, cartView(user.id)];
  }],
  ['PUT', /^\/api\/cart\/items\/([^/]+)$/, (req, body, [, id]) => {
    const user = auth(req);
    const quantity = body?.quantity;
    if (!isCount(quantity, 0)) invalid('quantity must be a whole number of at least 0');
    const cart = cartOf(user.id);
    const index = cart.findIndex(l => l.productId === Number(id));
    if (index < 0) fail(404, 'NOT_FOUND', `Product ${id} is not in the cart`);
    if (quantity === 0) cart.splice(index, 1);
    else {
      const product = db.products.get(cart[index].productId);
      if (quantity > product.stock) fail(409, 'OUT_OF_STOCK', `Only ${product.stock} in stock`);
      cart[index].quantity = quantity;
    }
    return [200, cartView(user.id)];
  }],
  ['DELETE', /^\/api\/cart\/items\/([^/]+)$/, (req, body, [, id]) => {
    const user = auth(req);
    const cart = cartOf(user.id);
    const index = cart.findIndex(l => l.productId === Number(id));
    if (index < 0) fail(404, 'NOT_FOUND', `Product ${id} is not in the cart`);
    cart.splice(index, 1);
    return [200, cartView(user.id)];
  }],

  ['GET', /^\/api\/orders$/, req => {
    const user = auth(req);
    return [200, [...db.orders.values()].filter(o => o.userId === user.id).sort((a, b) => b.id - a.id)];
  }],
  ['POST', /^\/api\/orders$/, req => {
    const user = auth(req);
    const view = cartView(user.id);
    if (!view.items.length) fail(400, 'EMPTY_CART', 'The cart is empty');
    for (const item of view.items) {
      if (item.quantity > db.products.get(item.productId).stock) fail(409, 'OUT_OF_STOCK', `Not enough stock of ${item.name}`);
    }
    for (const item of view.items) db.products.get(item.productId).stock -= item.quantity;
    const order = { id: db.nextOrderId++, userId: user.id, items: view.items, total: view.total, status: 'placed', createdAt: new Date().toISOString() };
    db.orders.set(order.id, order);
    db.carts.set(user.id, []);
    return [201, order];
  }],
  ['GET', /^\/api\/orders\/([^/]+)$/, (req, body, [, id]) => [200, orderOf(req, id)]],
  ['POST', /^\/api\/orders\/([^/]+)\/cancel$/, (req, body, [, id]) => {
    const order = orderOf(req, id);
    if (order.status !== 'placed') fail(409, 'INVALID_STATE', `The order is ${order.status}`);
    for (const item of order.items) {
      const product = db.products.get(item.productId);
      if (product) product.stock += item.quantity;
    }
    order.status = 'cancelled';
    return [200, order];
  }],

  ['GET', /^\/api\/products\/([^/]+)\/reviews$/, (req, body, [, id]) => {
    const product = productOr404(id);
    const items = db.reviews.filter(r => r.productId === product.id).sort((a, b) => b.id - a.id);
    const average = items.length ? Math.round(10 * items.reduce((sum, r) => sum + r.rating, 0) / items.length) / 10 : null;
    return [200, { items, count: items.length, average }];
  }],
  ['POST', /^\/api\/products\/([^/]+)\/reviews$/, (req, body, [, id]) => {
    const user = auth(req);
    const product = productOr404(id);
    const { rating, comment } = body ?? {};
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) invalid('rating must be a whole number from 1 to 5');
    if (typeof comment !== 'string' || !comment.trim() || comment.length > 500) invalid('comment must be 1 to 500 characters');
    const bought = [...db.orders.values()].some(o => o.userId === user.id && o.status === 'placed' && o.items.some(i => i.productId === product.id));
    if (!bought) fail(403, 'FORBIDDEN', 'Only customers who bought this product can review it');
    if (db.reviews.some(r => r.userId === user.id && r.productId === product.id)) fail(409, 'ALREADY_REVIEWED', 'You already reviewed this product');
    const review = { id: db.nextReviewId++, productId: product.id, userId: user.id, author: user.name, rating, comment, createdAt: new Date().toISOString() };
    db.reviews.push(review);
    return [201, review];
  }],

  ['POST', /^\/api\/admin\/products$/, (req, body) => {
    admin(req);
    const product = { id: db.nextProductId++, ...productFields(body, false) };
    db.products.set(product.id, product);
    return [201, product];
  }],
  ['PATCH', /^\/api\/admin\/products\/([^/]+)$/, (req, body, [, id]) => {
    admin(req);
    const product = productOr404(id);
    Object.assign(product, productFields(body, true));
    return [200, product];
  }],
];

createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  let raw = '';
  req.on('data', chunk => { raw += chunk; });
  req.on('end', () => {
    const send = (status, body) => {
      if (req.method !== 'GET') save();
      if (body === undefined) { res.writeHead(status); res.end(); return; }
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      let body;
      if (raw) {
        try { body = JSON.parse(raw); } catch { invalid('The body is not valid JSON'); }
      }
      const methodMatches = routes.filter(([, pattern]) => pattern.test(url.pathname));
      const route = methodMatches.find(([method]) => method === req.method);
      if (!route) fail(404, 'NOT_FOUND', `No route ${req.method} ${url.pathname}`);
      const [status, result] = route[2](req, body, url.pathname.match(route[1]), url.searchParams);
      send(status, result);
    } catch (error) {
      if (error instanceof HttpError) send(error.status, { error: { code: error.code, message: error.message } });
      else { console.error(error); send(500, { error: { code: 'INVALID_STATE', message: 'Internal error' } }); }
    }
  });
}).listen(port, '127.0.0.1', () => console.log(`backend on http://127.0.0.1:${port}`));
