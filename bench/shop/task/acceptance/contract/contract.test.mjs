// One test per documented response in openapi.json: a request that should produce it, then the status, the
// Content-Type and the body are checked against the contract.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { ADMIN, ALICE, BOB, addToCart, call, checkout, login, reset } from '../lib/api.mjs';
import { contractMismatches, documentedResponses } from '../lib/schema.mjs';

const product = { name: 'Garden Hose', description: 'Twenty metres.', price: 2999, category: 'garden', stock: 4 };
const placedOrder = async () => {
  const alice = await login(ALICE);
  await addToCart(alice, 1, 1);
  return { alice, order: await checkout(alice) };
};

// "METHOD /path/template status" -> a request expected to get that response.
const scenarios = {
  'GET /api/health 200': () => call('GET', '/api/health'),
  'POST /api/test/reset 204': () => call('POST', '/api/test/reset'),
  'POST /api/auth/register 201': () => call('POST', '/api/auth/register', { body: { email: 'carol@example.com', password: 'carol-pass-1', name: 'Carol' } }),
  'POST /api/auth/register 400': () => call('POST', '/api/auth/register', { body: { email: 'carol', password: 'x', name: '' } }),
  'POST /api/auth/register 409': () => call('POST', '/api/auth/register', { body: { email: ALICE.email, password: 'another-pass', name: 'A' } }),
  'POST /api/auth/login 200': () => call('POST', '/api/auth/login', { body: { email: ALICE.email, password: ALICE.password } }),
  'POST /api/auth/login 400': () => call('POST', '/api/auth/login', { body: { email: ALICE.email } }),
  'POST /api/auth/login 401': () => call('POST', '/api/auth/login', { body: { email: ALICE.email, password: 'wrong-pass' } }),
  'GET /api/me 200': async () => call('GET', '/api/me', { token: await login(ALICE) }),
  'GET /api/me 401': () => call('GET', '/api/me'),
  'GET /api/categories 200': () => call('GET', '/api/categories'),
  'GET /api/products 200': () => call('GET', '/api/products?q=a&page=1&pageSize=5'),
  'GET /api/products 400': () => call('GET', '/api/products?page=0'),
  'GET /api/products/{id} 200': () => call('GET', '/api/products/1'),
  'GET /api/products/{id} 404': () => call('GET', '/api/products/999'),
  'GET /api/cart 200': async () => {
    const token = await login(ALICE);
    await addToCart(token, 1, 2);
    return call('GET', '/api/cart', { token });
  },
  'GET /api/cart 401': () => call('GET', '/api/cart'),
  'POST /api/cart/items 200': async () => call('POST', '/api/cart/items', { token: await login(ALICE), body: { productId: 1, quantity: 1 } }),
  'POST /api/cart/items 400': async () => call('POST', '/api/cart/items', { token: await login(ALICE), body: { productId: 1, quantity: 0 } }),
  'POST /api/cart/items 401': () => call('POST', '/api/cart/items', { body: { productId: 1, quantity: 1 } }),
  'POST /api/cart/items 404': async () => call('POST', '/api/cart/items', { token: await login(ALICE), body: { productId: 999, quantity: 1 } }),
  'POST /api/cart/items 409': async () => call('POST', '/api/cart/items', { token: await login(ALICE), body: { productId: 4, quantity: 1 } }),
  'PUT /api/cart/items/{productId} 200': async () => {
    const token = await login(ALICE);
    await addToCart(token, 1, 1);
    return call('PUT', '/api/cart/items/1', { token, body: { quantity: 3 } });
  },
  'PUT /api/cart/items/{productId} 400': async () => {
    const token = await login(ALICE);
    await addToCart(token, 1, 1);
    return call('PUT', '/api/cart/items/1', { token, body: { quantity: -1 } });
  },
  'PUT /api/cart/items/{productId} 401': () => call('PUT', '/api/cart/items/1', { body: { quantity: 1 } }),
  'PUT /api/cart/items/{productId} 404': async () => call('PUT', '/api/cart/items/1', { token: await login(ALICE), body: { quantity: 1 } }),
  'PUT /api/cart/items/{productId} 409': async () => {
    const token = await login(ALICE);
    await addToCart(token, 2, 1);
    return call('PUT', '/api/cart/items/2', { token, body: { quantity: 3 } });
  },
  'DELETE /api/cart/items/{productId} 200': async () => {
    const token = await login(ALICE);
    await addToCart(token, 1, 1);
    return call('DELETE', '/api/cart/items/1', { token });
  },
  'DELETE /api/cart/items/{productId} 401': () => call('DELETE', '/api/cart/items/1'),
  'DELETE /api/cart/items/{productId} 404': async () => call('DELETE', '/api/cart/items/1', { token: await login(ALICE) }),
  'GET /api/orders 200': async () => {
    const { alice } = await placedOrder();
    return call('GET', '/api/orders', { token: alice });
  },
  'GET /api/orders 401': () => call('GET', '/api/orders'),
  'POST /api/orders 201': async () => {
    const token = await login(ALICE);
    await addToCart(token, 1, 2);
    return call('POST', '/api/orders', { token });
  },
  'POST /api/orders 400': async () => call('POST', '/api/orders', { token: await login(ALICE) }),
  'POST /api/orders 401': () => call('POST', '/api/orders'),
  'POST /api/orders 409': async () => {
    const alice = await login(ALICE);
    const bob = await login(BOB);
    await addToCart(alice, 2, 2);
    await addToCart(bob, 2, 1);
    await checkout(bob);
    return call('POST', '/api/orders', { token: alice });
  },
  'GET /api/orders/{id} 200': async () => {
    const { alice, order } = await placedOrder();
    return call('GET', `/api/orders/${order.id}`, { token: alice });
  },
  'GET /api/orders/{id} 401': () => call('GET', '/api/orders/1'),
  'GET /api/orders/{id} 403': async () => {
    const { order } = await placedOrder();
    return call('GET', `/api/orders/${order.id}`, { token: await login(BOB) });
  },
  'GET /api/orders/{id} 404': async () => call('GET', '/api/orders/999', { token: await login(ALICE) }),
  'POST /api/orders/{id}/cancel 200': async () => {
    const { alice, order } = await placedOrder();
    return call('POST', `/api/orders/${order.id}/cancel`, { token: alice });
  },
  'POST /api/orders/{id}/cancel 401': () => call('POST', '/api/orders/1/cancel'),
  'POST /api/orders/{id}/cancel 403': async () => {
    const { order } = await placedOrder();
    return call('POST', `/api/orders/${order.id}/cancel`, { token: await login(BOB) });
  },
  'POST /api/orders/{id}/cancel 404': async () => call('POST', '/api/orders/999/cancel', { token: await login(ALICE) }),
  'POST /api/orders/{id}/cancel 409': async () => {
    const { alice, order } = await placedOrder();
    await call('POST', `/api/orders/${order.id}/cancel`, { token: alice });
    return call('POST', `/api/orders/${order.id}/cancel`, { token: alice });
  },
  'POST /api/admin/products 201': async () => call('POST', '/api/admin/products', { token: await login(ADMIN), body: product }),
  'POST /api/admin/products 400': async () => call('POST', '/api/admin/products', { token: await login(ADMIN), body: { ...product, price: -1 } }),
  'POST /api/admin/products 401': () => call('POST', '/api/admin/products', { body: product }),
  'POST /api/admin/products 403': async () => call('POST', '/api/admin/products', { token: await login(ALICE), body: product }),
  'PATCH /api/admin/products/{id} 200': async () => call('PATCH', '/api/admin/products/1', { token: await login(ADMIN), body: { stock: 3 } }),
  'PATCH /api/admin/products/{id} 400': async () => call('PATCH', '/api/admin/products/1', { token: await login(ADMIN), body: { price: -1 } }),
  'PATCH /api/admin/products/{id} 401': () => call('PATCH', '/api/admin/products/1', { body: { stock: 3 } }),
  'PATCH /api/admin/products/{id} 403': async () => call('PATCH', '/api/admin/products/1', { token: await login(ALICE), body: { stock: 3 } }),
  'PATCH /api/admin/products/{id} 404': async () => call('PATCH', '/api/admin/products/999', { token: await login(ADMIN), body: { stock: 3 } }),
};

// A change request adds the scenarios of its new responses in contract/<name>.scenarios.mjs (default export: the same
// kind of map as above).
for (const file of readdirSync(new URL('.', import.meta.url)).filter(name => name.endsWith('.scenarios.mjs')).sort()) {
  Object.assign(scenarios, (await import(new URL(file, import.meta.url))).default);
}

beforeEach(reset);

test('AC-11a every documented response has a contract scenario', () => {
  assert.deepEqual(documentedResponses().filter(key => !scenarios[key]), [], 'responses in openapi.json without a scenario here');
});

for (const [key, run] of Object.entries(scenarios)) {
  const [method, path, status] = key.split(' ');
  test(`AC-11a ${method} ${path} → ${status} matches openapi.json`, async () => {
    const response = await run();
    assert.equal(response.status, Number(status), `${response.request} returned ${response.status}, expected ${status}; body: ${response.text.slice(0, 300)}`);
    const problems = contractMismatches(`${method} ${path}`, response, { contentType: false });
    assert.deepEqual(problems, [], `${response.request} does not match openapi.json`);
  });
}

test('AC-11b JSON responses are sent as application/json', async () => {
  const wrong = [];
  for (const [key, run] of Object.entries(scenarios)) {
    await reset();
    const response = await run();
    if (response.text && !/^application\/json\b/.test(response.headers.get('content-type') ?? '')) {
      wrong.push(`${key}: ${response.headers.get('content-type')}`);
    }
  }
  assert.deepEqual(wrong, [], 'responses with a JSON body but another Content-Type');
});
