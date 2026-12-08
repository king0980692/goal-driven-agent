import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, BOB, addToCart, call, checkout, expectError, expectStatus, login, reset } from '../lib/api.mjs';

let alice;
let bob;
beforeEach(async () => {
  await reset();
  alice = await login(ALICE);
  bob = await login(BOB);
});

// Places an order for the product so the user may review it.
async function buy(token, productId) {
  await addToCart(token, productId, 1);
  return checkout(token);
}
const review = (token, productId, body) => call('POST', `/api/products/${productId}/reviews`, { token, body });
const reviews = async productId => {
  const response = await call('GET', `/api/products/${productId}/reviews`);
  expectStatus(response, 200);
  return response.body;
};

test('AC-12a a product without reviews has an empty list; an unknown product is 404', async () => {
  assert.deepEqual(await reviews(1), { items: [], count: 0, average: null });
  expectError(await call('GET', '/api/products/999/reviews'), 404, 'NOT_FOUND');
});

test('AC-12b a buyer reviews a product and the list shows it', async () => {
  await buy(alice, 1);
  const before = Date.now();
  const response = await review(alice, 1, { rating: 5, comment: 'Holds a lot of coffee.' });
  expectStatus(response, 201);
  const { id, createdAt, ...fields } = response.body;
  assert.deepEqual(fields, { productId: 1, userId: ALICE.id, author: 'Alice', rating: 5, comment: 'Holds a lot of coffee.' });
  assert.ok(Number.isInteger(id), `an integer id, got ${id}`);
  assert.ok(Math.abs(Date.parse(createdAt) - before) < 5 * 60 * 1000, `createdAt ${createdAt} is now`);
  assert.deepEqual(await reviews(1), { items: [response.body], count: 1, average: 5 });
});

test('AC-12c only a buyer with an order that is not cancelled may review', async () => {
  expectError(await review(alice, 1, { rating: 4, comment: 'Never bought it.' }), 403, 'FORBIDDEN');
  await buy(bob, 3);
  expectError(await review(bob, 1, { rating: 4, comment: 'Bought something else.' }), 403, 'FORBIDDEN');
  const order = await buy(alice, 1);
  expectStatus(await call('POST', `/api/orders/${order.id}/cancel`, { token: alice }), 200);
  expectError(await review(alice, 1, { rating: 4, comment: 'Cancelled it.' }), 403, 'FORBIDDEN');
  assert.equal((await reviews(1)).count, 0);
});

test('AC-12d one review per user and product', async () => {
  await buy(alice, 1);
  expectStatus(await review(alice, 1, { rating: 4, comment: 'Fine.' }), 201);
  expectError(await review(alice, 1, { rating: 2, comment: 'Changed my mind.' }), 409, 'ALREADY_REVIEWED');
  assert.equal((await reviews(1)).count, 1);
});

test('AC-12e invalid reviews, missing login and unknown products are rejected', async () => {
  await buy(alice, 1);
  for (const body of [
    { rating: 0, comment: 'x' }, { rating: 6, comment: 'x' }, { rating: 4.5, comment: 'x' }, { rating: '5', comment: 'x' },
    { rating: 5 }, { rating: 5, comment: '' }, { rating: 5, comment: '   ' }, { rating: 5, comment: 'x'.repeat(501) },
  ]) {
    expectError(await review(alice, 1, body), 400, 'VALIDATION_ERROR');
  }
  expectError(await review(undefined, 1, { rating: 5, comment: 'x' }), 401, 'UNAUTHORIZED');
  expectError(await review(alice, 999, { rating: 5, comment: 'x' }), 404, 'NOT_FOUND');
  expectStatus(await review(alice, 1, { rating: 5, comment: 'x'.repeat(500) }), 201);
});

test('AC-12f newest first, with count and an average rounded to one decimal', async () => {
  const registered = await call('POST', '/api/auth/register', { body: { email: 'carol@example.com', password: 'carol-pass-1', name: 'Carol' } });
  expectStatus(registered, 201);
  const carol = registered.body.token;
  const ids = [];
  for (const [token, rating] of [[alice, 5], [bob, 4], [carol, 4]]) {
    await buy(token, 1);
    const response = await review(token, 1, { rating, comment: `rated ${rating}` });
    expectStatus(response, 201);
    ids.push(response.body.id);
  }
  const body = await reviews(1);
  assert.deepEqual(body.items.map(item => item.id), [...ids].sort((a, b) => b - a));
  assert.deepEqual(body.items.map(item => item.author), ['Carol', 'Bob', 'Alice']);
  assert.equal(body.count, 3);
  assert.equal(body.average, 4.3);
  assert.deepEqual(await reviews(2), { items: [], count: 0, average: null }, 'reviews belong to their product');
});

test('AC-12g reset removes all reviews', async () => {
  await buy(alice, 1);
  expectStatus(await review(alice, 1, { rating: 3, comment: 'Ok.' }), 201);
  await reset();
  assert.deepEqual(await reviews(1), { items: [], count: 0, average: null });
});
