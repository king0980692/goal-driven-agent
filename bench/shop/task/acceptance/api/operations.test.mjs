import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, call, expectError, expectStatus, login, product, reset } from '../lib/api.mjs';

beforeEach(reset);

test('AC-01a GET /api/health returns status ok', async () => {
  const response = await call('GET', '/api/health');
  expectStatus(response, 200);
  assert.deepEqual(response.body, { status: 'ok' });
});

test('AC-01b reset restores stock, prices and users, and drops carts, orders and old tokens', async () => {
  const token = await login(ALICE);
  expectStatus(await call('POST', '/api/cart/items', { token, body: { productId: 1, quantity: 3 } }), 200);
  expectStatus(await call('POST', '/api/orders', { token }), 201);
  expectStatus(await call('POST', '/api/auth/register', { body: { email: 'carol@example.com', password: 'carol-pass-1', name: 'Carol' } }), 201);
  assert.equal((await product(1)).stock, 47);

  await reset();

  assert.equal((await product(1)).stock, 50, 'stock is back to the seed');
  expectError(await call('GET', '/api/me', { token }), 401, 'UNAUTHORIZED');
  expectError(await call('POST', '/api/auth/login', { body: { email: 'carol@example.com', password: 'carol-pass-1' } }), 401, 'UNAUTHORIZED');
  const fresh = await login(ALICE);
  assert.deepEqual((await call('GET', '/api/orders', { token: fresh })).body, [], 'no orders after reset');
  assert.deepEqual((await call('GET', '/api/cart', { token: fresh })).body, { items: [], total: 0 }, 'no cart after reset');
});
