import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, BOB, addToCart, call, expectError, expectStatus, login, reset, setPrice } from '../lib/api.mjs';

let alice;
beforeEach(async () => {
  await reset();
  alice = await login(ALICE);
});

const cart = async token => {
  const response = await call('GET', '/api/cart', { token });
  expectStatus(response, 200);
  return response.body;
};

test('AC-06a cart endpoints need a valid token', async () => {
  expectError(await call('GET', '/api/cart'), 401, 'UNAUTHORIZED');
  expectError(await call('GET', '/api/cart', { token: 'bogus' }), 401, 'UNAUTHORIZED');
  expectError(await call('POST', '/api/cart/items', { body: { productId: 1, quantity: 1 } }), 401, 'UNAUTHORIZED');
  expectError(await call('PUT', '/api/cart/items/1', { body: { quantity: 1 } }), 401, 'UNAUTHORIZED');
  expectError(await call('DELETE', '/api/cart/items/1'), 401, 'UNAUTHORIZED');
});

test('AC-06b a new cart is empty', async () => {
  assert.deepEqual(await cart(alice), { items: [], total: 0 });
});

test('AC-06c adding a product makes a line with price, quantity and subtotal', async () => {
  const body = await addToCart(alice, 1, 2);
  const expected = { items: [{ productId: 1, name: 'Pragmatic Coffee Mug', price: 1250, quantity: 2, subtotal: 2500 }], total: 2500 };
  assert.deepEqual(body, expected, 'the response is the updated cart');
  assert.deepEqual(await cart(alice), expected, 'GET /api/cart shows the same');
});

test('AC-06d adding again adds to the quantity and keeps the first-added order', async () => {
  await addToCart(alice, 1, 2);
  await addToCart(alice, 5, 1);
  const body = await addToCart(alice, 1, 3);
  assert.deepEqual(body.items.map(item => [item.productId, item.quantity]), [[1, 5], [5, 1]]);
  assert.equal(body.total, 5 * 1250 + 3999);
});

test('AC-06e the cart cannot hold more than the stock', async () => {
  expectError(await call('POST', '/api/cart/items', { token: alice, body: { productId: 2, quantity: 3 } }), 409, 'OUT_OF_STOCK');
  await addToCart(alice, 2, 2);
  expectError(await call('POST', '/api/cart/items', { token: alice, body: { productId: 2, quantity: 1 } }), 409, 'OUT_OF_STOCK');
  expectError(await call('POST', '/api/cart/items', { token: alice, body: { productId: 4, quantity: 1 } }), 409, 'OUT_OF_STOCK');
  assert.deepEqual((await cart(alice)).items.map(item => [item.productId, item.quantity]), [[2, 2]], 'the cart is unchanged');
});

test('AC-06f unknown products and invalid quantities are rejected', async () => {
  expectError(await call('POST', '/api/cart/items', { token: alice, body: { productId: 999, quantity: 1 } }), 404, 'NOT_FOUND');
  for (const quantity of [0, -1, 1.5, '2']) {
    expectError(await call('POST', '/api/cart/items', { token: alice, body: { productId: 1, quantity } }), 400, 'VALIDATION_ERROR');
  }
  expectError(await call('POST', '/api/cart/items', { token: alice, body: { productId: 1 } }), 400, 'VALIDATION_ERROR');
  assert.deepEqual(await cart(alice), { items: [], total: 0 });
});

test('AC-06g PUT sets the quantity, 0 removes, beyond stock is refused, unknown line is 404', async () => {
  await addToCart(alice, 1, 2);
  await addToCart(alice, 3, 1);
  let response = await call('PUT', '/api/cart/items/1', { token: alice, body: { quantity: 4 } });
  expectStatus(response, 200);
  assert.deepEqual(response.body.items.map(item => [item.productId, item.quantity, item.subtotal]), [[1, 4, 5000], [3, 1, 8900]]);
  assert.equal(response.body.total, 13900);
  expectError(await call('PUT', '/api/cart/items/3', { token: alice, body: { quantity: 11 } }), 409, 'OUT_OF_STOCK');
  response = await call('PUT', '/api/cart/items/1', { token: alice, body: { quantity: 0 } });
  expectStatus(response, 200);
  assert.deepEqual(response.body.items.map(item => item.productId), [3]);
  expectError(await call('PUT', '/api/cart/items/5', { token: alice, body: { quantity: 1 } }), 404, 'NOT_FOUND');
  expectError(await call('PUT', '/api/cart/items/3', { token: alice, body: { quantity: -1 } }), 400, 'VALIDATION_ERROR');
});

test('AC-06h DELETE removes a line; a line not in the cart is 404', async () => {
  await addToCart(alice, 1, 2);
  await addToCart(alice, 3, 1);
  const response = await call('DELETE', '/api/cart/items/1', { token: alice });
  expectStatus(response, 200);
  assert.deepEqual(response.body.items.map(item => item.productId), [3]);
  assert.equal(response.body.total, 8900);
  expectError(await call('DELETE', '/api/cart/items/1', { token: alice }), 404, 'NOT_FOUND');
});

test('AC-06i each user has their own cart', async () => {
  const bob = await login(BOB);
  await addToCart(alice, 1, 1);
  await addToCart(bob, 5, 2);
  assert.deepEqual((await cart(alice)).items.map(item => item.productId), [1]);
  assert.deepEqual((await cart(bob)).items.map(item => item.productId), [5]);
});

test('AC-06j the cart follows price changes', async () => {
  await addToCart(alice, 1, 2);
  await setPrice(1, 1500);
  const body = await cart(alice);
  assert.equal(body.items[0].price, 1500);
  assert.equal(body.items[0].subtotal, 3000);
  assert.equal(body.total, 3000);
});
