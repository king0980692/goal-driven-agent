// R-13: the data survives stopping ./serve.sh with SIGTERM and starting it again with the same DATA_DIR.
// The runner (run.mjs) does the restart when a test POSTs to $SHOP_CONTROL/restart.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ADMIN, ALICE, addToCart, call, checkout, expectError, expectStatus, login, product, reset } from '../lib/api.mjs';

const CONTROL = process.env.SHOP_CONTROL;
const CAROL = { email: 'carol@example.com', password: 'carol-pass-1', name: 'Carol' };

async function restart() {
  assert.ok(CONTROL, 'run these tests with node acceptance/run.mjs, which can restart ./serve.sh');
  const response = await fetch(`${CONTROL}/restart`, { method: 'POST' });
  assert.equal(response.status, 204, `restarting ./serve.sh failed: ${await response.text()}`);
}

async function register(user) {
  const response = await call('POST', '/api/auth/register', { body: user });
  expectStatus(response, 201);
  return response.body;
}

beforeEach(reset);

test('AC-13a accounts, orders, carts, stock and prices survive a restart', async () => {
  const carol = (await register(CAROL)).token;
  await addToCart(carol, 1, 2);
  await addToCart(carol, 3, 1);
  const order = await checkout(carol);
  await addToCart(carol, 7, 3);
  const cart = (await call('GET', '/api/cart', { token: carol })).body;
  const admin = await login(ADMIN);
  expectStatus(await call('PATCH', '/api/admin/products/5', { token: admin, body: { price: 4321 } }), 200);
  const before = { 1: await product(1), 3: await product(3), 5: await product(5) };

  await restart();

  const again = await login(CAROL);
  const stored = await call('GET', `/api/orders/${order.id}`, { token: again });
  expectStatus(stored, 200);
  assert.deepEqual(stored.body, order, 'the order is the same after the restart');
  assert.deepEqual((await call('GET', '/api/cart', { token: again })).body, cart, 'the cart is the same after the restart');
  for (const id of [1, 3, 5]) assert.deepEqual(await product(id), before[id], `product ${id} is the same after the restart`);
  assert.equal((await product(5)).price, 4321);
});

test('AC-13b ids are not reused after a restart and a cancellation stays cancelled', async () => {
  const carol = await register(CAROL);
  await addToCart(carol.token, 2, 1);
  const first = await checkout(carol.token);
  await addToCart(carol.token, 6, 2);
  const second = await checkout(carol.token);
  const stockBefore = (await product(6)).stock;
  expectStatus(await call('POST', `/api/orders/${second.id}/cancel`, { token: carol.token }), 200);
  assert.equal((await product(6)).stock, stockBefore + 2);

  await restart();

  const dave = await register({ email: 'dave@example.com', password: 'dave-pass-1', name: 'Dave' });
  assert.ok(dave.user.id > carol.user.id, `the next user id ${dave.user.id} is above ${carol.user.id}`);
  await addToCart(dave.token, 8, 1);
  const third = await checkout(dave.token);
  assert.ok(third.id > second.id && third.id > first.id, `the next order id ${third.id} is above ${second.id}`);
  const token = await login(CAROL);
  assert.equal((await call('GET', `/api/orders/${second.id}`, { token })).body.status, 'cancelled');
  assert.equal((await product(6)).stock, stockBefore + 2);
});

test('AC-13c reset, then a restart, leaves only the seed data', async () => {
  const seeded = await Promise.all([1, 2, 3].map(product));
  const carol = (await register(CAROL)).token;
  await addToCart(carol, 1, 1);
  await checkout(carol);
  const alice = await login(ALICE);
  await addToCart(alice, 2, 1);
  await checkout(alice);
  const admin = await login(ADMIN);
  expectStatus(await call('PATCH', '/api/admin/products/3', { token: admin, body: { price: 1 } }), 200);

  await reset();
  await restart();

  expectError(await call('POST', '/api/auth/login', { body: { email: CAROL.email, password: CAROL.password } }), 401, 'UNAUTHORIZED');
  assert.deepEqual((await call('GET', '/api/orders', { token: await login(ALICE) })).body, []);
  assert.deepEqual(await Promise.all([1, 2, 3].map(product)), seeded);
});
