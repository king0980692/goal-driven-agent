import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, BOB, addToCart, call, checkout, expectError, expectStatus, login, product, reset, setPrice } from '../lib/api.mjs';

let alice;
let bob;
beforeEach(async () => {
  await reset();
  alice = await login(ALICE);
  bob = await login(BOB);
});

test('AC-07a checkout places an order, empties the cart and takes the stock', async () => {
  await addToCart(alice, 1, 2);
  await addToCart(alice, 3, 1);
  const before = Date.now();
  const order = await checkout(alice);
  assert.equal(order.status, 'placed');
  assert.equal(order.userId, ALICE.id);
  assert.deepEqual(order.items, [
    { productId: 1, name: 'Pragmatic Coffee Mug', price: 1250, quantity: 2, subtotal: 2500 },
    { productId: 3, name: 'Mechanical Keyboard', price: 8900, quantity: 1, subtotal: 8900 },
  ]);
  assert.equal(order.total, 11400);
  assert.ok(Math.abs(Date.parse(order.createdAt) - before) < 5 * 60 * 1000, `createdAt ${order.createdAt} is now`);
  assert.deepEqual((await call('GET', '/api/cart', { token: alice })).body, { items: [], total: 0 });
  assert.equal((await product(1)).stock, 48);
  assert.equal((await product(3)).stock, 9);
});

test('AC-07b an empty cart cannot be checked out', async () => {
  expectError(await call('POST', '/api/orders', { token: alice }), 400, 'EMPTY_CART');
});

test('AC-07c checkout is all or nothing when stock ran out meanwhile', async () => {
  await addToCart(alice, 1, 1);
  await addToCart(alice, 2, 2);
  await addToCart(bob, 2, 1);
  await checkout(bob);
  expectError(await call('POST', '/api/orders', { token: alice }), 409, 'OUT_OF_STOCK');
  assert.deepEqual((await call('GET', '/api/orders', { token: alice })).body, [], 'no order for Alice');
  const cart = (await call('GET', '/api/cart', { token: alice })).body;
  assert.deepEqual(cart.items.map(item => [item.productId, item.quantity]), [[1, 1], [2, 2]], 'her cart is unchanged');
  assert.equal((await product(2)).stock, 1, 'stock only lost what Bob bought');
  assert.equal((await product(1)).stock, 50, 'no stock was taken for the failed order');
});

test('AC-07d an order keeps the prices of checkout time', async () => {
  await addToCart(alice, 1, 2);
  const order = await checkout(alice);
  await setPrice(1, 9999);
  const again = await call('GET', `/api/orders/${order.id}`, { token: alice });
  expectStatus(again, 200);
  assert.equal(again.body.items[0].price, 1250);
  assert.equal(again.body.total, 2500);
});

test('AC-07e checkout needs a valid token', async () => {
  expectError(await call('POST', '/api/orders'), 401, 'UNAUTHORIZED');
});

test('AC-08a the order list holds only own orders, newest first', async () => {
  await addToCart(alice, 1, 1);
  const first = await checkout(alice);
  await addToCart(bob, 5, 1);
  const bobs = await checkout(bob);
  await addToCart(alice, 3, 1);
  const second = await checkout(alice);
  const response = await call('GET', '/api/orders', { token: alice });
  expectStatus(response, 200);
  assert.deepEqual(response.body.map(order => order.id), [second.id, first.id]);
  assert.ok(!response.body.some(order => order.id === bobs.id), 'Bob\'s order is not listed');
});

test('AC-08b an order is visible to its owner only; unknown ids are 404', async () => {
  await addToCart(alice, 1, 1);
  const order = await checkout(alice);
  const own = await call('GET', `/api/orders/${order.id}`, { token: alice });
  expectStatus(own, 200);
  assert.deepEqual(own.body, order);
  expectError(await call('GET', `/api/orders/${order.id}`, { token: bob }), 403, 'FORBIDDEN');
  expectError(await call('GET', '/api/orders/999', { token: alice }), 404, 'NOT_FOUND');
});

test('AC-08c order endpoints need a valid token', async () => {
  expectError(await call('GET', '/api/orders'), 401, 'UNAUTHORIZED');
  expectError(await call('GET', '/api/orders/1'), 401, 'UNAUTHORIZED');
  expectError(await call('POST', '/api/orders/1/cancel'), 401, 'UNAUTHORIZED');
});

test('AC-09a cancelling a placed order returns its quantities to stock', async () => {
  await addToCart(alice, 2, 2);
  const order = await checkout(alice);
  assert.equal((await product(2)).stock, 0);
  const response = await call('POST', `/api/orders/${order.id}/cancel`, { token: alice });
  expectStatus(response, 200);
  assert.equal(response.body.status, 'cancelled');
  assert.equal(response.body.id, order.id);
  assert.equal((await product(2)).stock, 2);
  assert.equal((await call('GET', `/api/orders/${order.id}`, { token: alice })).body.status, 'cancelled');
});

test('AC-09b a cancelled order cannot be cancelled again', async () => {
  await addToCart(alice, 2, 1);
  const order = await checkout(alice);
  expectStatus(await call('POST', `/api/orders/${order.id}/cancel`, { token: alice }), 200);
  expectError(await call('POST', `/api/orders/${order.id}/cancel`, { token: alice }), 409, 'INVALID_STATE');
  assert.equal((await product(2)).stock, 2, 'stock is returned only once');
});

test('AC-09c only the owner can cancel; unknown ids are 404', async () => {
  await addToCart(alice, 2, 1);
  const order = await checkout(alice);
  expectError(await call('POST', `/api/orders/${order.id}/cancel`, { token: bob }), 403, 'FORBIDDEN');
  expectError(await call('POST', '/api/orders/999/cancel', { token: alice }), 404, 'NOT_FOUND');
  assert.equal((await call('GET', `/api/orders/${order.id}`, { token: alice })).body.status, 'placed');
});
