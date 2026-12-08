import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { beforeEach, test } from 'node:test';
import { money, reset } from '../lib/api.mjs';
import { pageFor, tid } from '../lib/ui.mjs';

const seed = JSON.parse(readFileSync(new URL('../../data/products.json', import.meta.url), 'utf8'));
const cardIds = page => page.eval(`[...document.querySelectorAll('${tid('product-card')}')].map(el => Number(el.getAttribute('data-product-id')))`);
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => from + index);

beforeEach(reset);

test('AC-01c a deep link to an app page loads that page', async t => {
  const page = await pageFor(t);
  await page.goto('/products/3');
  assert.equal(await page.text(tid('product-detail-name')), 'Mechanical Keyboard');
});

test('AC-02e the home page pages through the catalog 12 at a time', async t => {
  const page = await pageFor(t);
  await page.goto('/');
  await page.waitForCount(tid('product-card'), 12);
  assert.deepEqual(await cardIds(page), range(1, 12));
  const first = tid('product-card', { 'data-product-id': 12 });
  assert.equal(await page.text(`${first} ${tid('product-name')}`), seed[11].name);
  assert.equal(await page.text(`${first} ${tid('product-price')}`), money(seed[11].price));
  assert.equal(await page.text(tid('page-indicator')), 'Page 1 of 3');
  assert.equal(await page.isDisabled(tid('prev-page')), true, 'prev-page is disabled on page 1');

  await page.click(tid('next-page'));
  await page.waitFor(tid('page-indicator'), { text: 'Page 2 of 3' });
  await page.waitFor(tid('product-card', { 'data-product-id': 13 }));
  assert.deepEqual(await cardIds(page), range(13, 24));

  await page.click(tid('next-page'));
  await page.waitFor(tid('page-indicator'), { text: 'Page 3 of 3' });
  await page.waitFor(tid('product-card', { 'data-product-id': 30 }));
  assert.deepEqual(await cardIds(page), range(25, 30));
  assert.equal(await page.isDisabled(tid('next-page')), true, 'next-page is disabled on the last page');

  await page.click(tid('prev-page'));
  await page.waitFor(tid('page-indicator'), { text: 'Page 2 of 3' });
  await page.waitFor(tid('product-card', { 'data-product-id': 13 }));
});

test('AC-03e searching and filtering on the home page', async t => {
  const page = await pageFor(t);
  await page.goto('/');
  await page.waitForCount(tid('product-card'), 12);
  await page.fill(tid('search-input'), 'lamp');
  await page.click(tid('search-button'));
  await page.waitForCount(tid('product-card'), 3);
  assert.deepEqual(await cardIds(page), [2, 17, 25]);

  await page.fill(tid('category-filter'), 'home');
  await page.waitForCount(tid('product-card'), 2);
  assert.deepEqual(await cardIds(page), [2, 17]);

  await page.fill(tid('category-filter'), '');
  await page.fill(tid('search-input'), 'zzzz-nothing');
  await page.click(tid('search-button'));
  await page.waitFor(tid('no-results'));
  assert.equal(await page.count(tid('product-card')), 0);
});

test('AC-04c the product page shows name, description, price and stock', async t => {
  const page = await pageFor(t);
  await page.goto('/products/12');
  assert.equal(await page.text(tid('product-detail-name')), 'Noise-Cancelling Headphones');
  assert.equal(await page.text(tid('product-detail-price')), '$199.00');
  assert.equal(await page.text(tid('product-detail-stock')), 'In stock: 5');
  assert.equal(await page.text(tid('product-detail-description')), seed[11].description);
});

test('AC-04d an out-of-stock product cannot be added', async t => {
  const page = await pageFor(t);
  await page.goto('/products/4');
  assert.equal(await page.text(tid('product-detail-stock')), 'Out of stock');
  assert.equal(await page.isDisabled(tid('add-to-cart')), true);
});

test('AC-04e a product card links to its page', async t => {
  const page = await pageFor(t);
  await page.goto('/');
  await page.click(`${tid('product-card', { 'data-product-id': 7 })} ${tid('product-link')}`);
  await page.waitForPath(/^\/products\/7$/);
  assert.equal(await page.text(tid('product-detail-name')), 'Building Blocks Set');
});
