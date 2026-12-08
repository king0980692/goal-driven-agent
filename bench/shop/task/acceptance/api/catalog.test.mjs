import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, test } from 'node:test';
import { call, expectError, expectStatus, reset } from '../lib/api.mjs';

const seed = JSON.parse(readFileSync(new URL('../../data/products.json', import.meta.url), 'utf8'));
const ids = response => response.body.items.map(item => item.id);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

before(reset);

async function list(query = '') {
  const response = await call('GET', `/api/products${query}`);
  expectStatus(response, 200);
  return response;
}

test('AC-02a the default listing is page 1 of 12 products in id order, total 30', async () => {
  const response = await list();
  assert.deepEqual(ids(response), range(1, 12));
  assert.equal(response.body.total, 30);
  assert.equal(response.body.page, 1);
  assert.equal(response.body.pageSize, 12);
});

test('AC-02b page 3 holds products 25-30 and page 4 is empty', async () => {
  assert.deepEqual(ids(await list('?page=3')), range(25, 30));
  const beyond = await list('?page=4');
  assert.deepEqual(beyond.body.items, []);
  assert.equal(beyond.body.total, 30);
});

test('AC-02c pageSize=50 returns all products; out-of-range or non-numeric paging is rejected', async () => {
  assert.deepEqual(ids(await list('?pageSize=50')), range(1, 30));
  for (const query of ['?page=0', '?pageSize=0', '?pageSize=51', '?page=abc']) {
    expectError(await call('GET', `/api/products${query}`), 400, 'VALIDATION_ERROR');
  }
});

test('AC-02d categories are the distinct categories, sorted', async () => {
  const response = await call('GET', '/api/categories');
  expectStatus(response, 200);
  assert.deepEqual(response.body, ['books', 'electronics', 'home', 'toys']);
});

test('AC-03a q matches a case-insensitive substring of the name', async () => {
  assert.deepEqual(ids(await list('?q=lamp')), [2, 17, 25]);
  assert.deepEqual(ids(await list('?q=LAMP')), [2, 17, 25]);
});

test('AC-03b category returns exactly that category', async () => {
  const response = await list('?category=books&pageSize=50');
  assert.deepEqual(ids(response), seed.filter(p => p.category === 'books').map(p => p.id));
  assert.equal(response.body.total, 7);
});

test('AC-03c q and category combine', async () => {
  assert.deepEqual(ids(await list('?q=lamp&category=home')), [2, 17]);
});

test('AC-03d a search without matches is empty', async () => {
  const response = await list('?q=zzzz-nothing');
  assert.deepEqual(response.body.items, []);
  assert.equal(response.body.total, 0);
});

test('AC-04a a product has all fields of the seed data', async () => {
  const response = await call('GET', '/api/products/3');
  expectStatus(response, 200);
  assert.deepEqual(response.body, seed[2]);
});

test('AC-04b an unknown product is 404', async () => {
  expectError(await call('GET', '/api/products/999'), 404, 'NOT_FOUND');
});
