import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ADMIN, ALICE, call, expectError, expectStatus, login, product, reset } from '../lib/api.mjs';

let admin;
beforeEach(async () => {
  await reset();
  admin = await login(ADMIN);
});

const garden = { name: 'Garden Hose', description: 'Twenty metres.', price: 2999, category: 'garden', stock: 4 };

test('AC-10a an admin creates a product that the catalog then shows', async () => {
  const response = await call('POST', '/api/admin/products', { token: admin, body: garden });
  expectStatus(response, 201);
  const { id, ...fields } = response.body;
  assert.deepEqual(fields, garden);
  assert.ok(Number.isInteger(id) && id > 30, `a new id, got ${id}`);
  assert.deepEqual(await product(id), response.body);
  assert.equal((await call('GET', '/api/products')).body.total, 31);
  assert.deepEqual((await call('GET', '/api/categories')).body, ['books', 'electronics', 'garden', 'home', 'toys']);
});

test('AC-10b invalid products are rejected', async () => {
  for (const body of [
    { ...garden, name: undefined },
    { ...garden, name: '' },
    { ...garden, price: -1 },
    { ...garden, price: 10.5 },
    { ...garden, stock: 1.5 },
    { ...garden, stock: '3' },
  ]) {
    expectError(await call('POST', '/api/admin/products', { token: admin, body }), 400, 'VALIDATION_ERROR');
  }
  assert.equal((await call('GET', '/api/products')).body.total, 30, 'nothing was created');
});

test('AC-10c admin endpoints need an admin', async () => {
  const alice = await login(ALICE);
  expectError(await call('POST', '/api/admin/products', { body: garden }), 401, 'UNAUTHORIZED');
  expectError(await call('POST', '/api/admin/products', { token: alice, body: garden }), 403, 'FORBIDDEN');
  expectError(await call('PATCH', '/api/admin/products/1', { body: { price: 1 } }), 401, 'UNAUTHORIZED');
  expectError(await call('PATCH', '/api/admin/products/1', { token: alice, body: { price: 1 } }), 403, 'FORBIDDEN');
  assert.equal((await product(1)).price, 1250);
});

test('AC-10d PATCH changes only the given fields', async () => {
  const before = await product(5);
  const response = await call('PATCH', '/api/admin/products/5', { token: admin, body: { price: 3500, stock: 7 } });
  expectStatus(response, 200);
  assert.deepEqual(response.body, { ...before, price: 3500, stock: 7 });
  assert.deepEqual(await product(5), response.body);
  expectError(await call('PATCH', '/api/admin/products/999', { token: admin, body: { price: 1 } }), 404, 'NOT_FOUND');
  expectError(await call('PATCH', '/api/admin/products/5', { token: admin, body: { price: -5 } }), 400, 'VALIDATION_ERROR');
  expectError(await call('PATCH', '/api/admin/products/5', { token: admin, body: { name: '' } }), 400, 'VALIDATION_ERROR');
  assert.deepEqual(await product(5), response.body, 'rejected patches change nothing');
});
