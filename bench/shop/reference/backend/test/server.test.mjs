// Unit-level checks of the backend's business rules, against a server started on a free port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { after, before, test } from 'node:test';

let base;
let server;
before(async () => {
  const port = await new Promise(resolve => { const s = createServer().listen(0, () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  server = spawn(process.execPath, [new URL('../server.mjs', import.meta.url).pathname, new URL('../..', import.meta.url).pathname], { env: { ...process.env, API_PORT: String(port) }, stdio: 'ignore' });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${base}/api/health`); return; } catch { await new Promise(r => setTimeout(r, 100)); } }
});
after(() => server.kill());

const call = async (method, path, token, body) => {
  const response = await fetch(base + path, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const login = async () => (await call('POST', '/api/auth/login', null, { email: 'alice@example.com', password: 'alice-pass-1' })).body.token;

test('the cart total is the sum of price × quantity', async () => {
  await call('POST', '/api/test/reset');
  const token = await login();
  await call('POST', '/api/cart/items', token, { productId: 1, quantity: 2 });
  const cart = (await call('POST', '/api/cart/items', token, { productId: 3, quantity: 1 })).body;
  assert.equal(cart.total, 2 * 1250 + 8900);
});

test('checkout takes stock and a cancel gives it back', async () => {
  await call('POST', '/api/test/reset');
  const token = await login();
  await call('POST', '/api/cart/items', token, { productId: 2, quantity: 2 });
  const order = (await call('POST', '/api/orders', token)).body;
  assert.equal((await call('GET', '/api/products/2')).body.stock, 0);
  await call('POST', `/api/orders/${order.id}/cancel`, token);
  assert.equal((await call('GET', '/api/products/2')).body.stock, 2);
});
