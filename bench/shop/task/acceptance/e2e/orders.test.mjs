import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, addToCart, call, checkout, login, product, reset } from '../lib/api.mjs';
import { logInThroughUi, pageFor, tid } from '../lib/ui.mjs';

beforeEach(reset);

test('AC-07f checking out from the cart page', async t => {
  const alice = await login(ALICE);
  await addToCart(alice, 1, 2);
  await addToCart(alice, 3, 1);
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/cart');
  await page.click(tid('checkout-button'));
  const path = await page.waitForPath(/^\/orders\/\d+$/);
  await page.waitFor(tid('order-detail-status'), { text: 'placed' });
  assert.equal(await page.text(tid('order-total')), '$114.00');
  await page.waitFor(tid('nav-cart-count'), { text: '0' });
  const orders = (await call('GET', '/api/orders', { token: await login(ALICE) })).body;
  assert.equal(`/orders/${orders[0]?.id}`, path, 'the page is the order the backend placed');
  assert.equal((await product(1)).stock, 48);
});

test('AC-08d the order history lists orders newest first and links to them', async t => {
  const alice = await login(ALICE);
  await addToCart(alice, 1, 1);
  const first = await checkout(alice);
  await addToCart(alice, 3, 1);
  const second = await checkout(alice);
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/orders');
  await page.waitForCount(tid('order-row'), 2);
  const ids = await page.eval(`[...document.querySelectorAll('${tid('order-row')}')].map(el => Number(el.getAttribute('data-order-id')))`);
  assert.deepEqual(ids, [second.id, first.id]);
  const row = tid('order-row', { 'data-order-id': first.id });
  assert.equal(await page.text(`${row} ${tid('order-status')}`), 'placed');
  assert.equal(await page.text(`${row} ${tid('order-total')}`), '$12.50');
  await page.click(`${row} ${tid('order-link')}`);
  await page.waitForPath(new RegExp(`^/orders/${first.id}$`));
  await page.waitFor(tid('order-detail-id'), { text: String(first.id) });
  await page.waitFor(`${tid('order-item', { 'data-product-id': 1 })} ${tid('order-item-name')}`, { text: 'Pragmatic Coffee Mug' });
});

test('AC-08d without orders the history says so', async t => {
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/orders');
  await page.waitFor(tid('orders-empty'));
  assert.equal(await page.count(tid('order-row')), 0);
});

test('AC-09d cancelling an order from its page', async t => {
  const alice = await login(ALICE);
  await addToCart(alice, 2, 2);
  const order = await checkout(alice);
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto(`/orders/${order.id}`);
  await page.waitFor(tid('order-detail-status'), { text: 'placed' });
  await page.click(tid('cancel-order'));
  await page.waitFor(tid('order-detail-status'), { text: 'cancelled' });
  await page.waitUntil(`!document.querySelector('${tid('cancel-order')}')`, 'cancel-order to disappear');
  assert.equal((await product(2)).stock, 2, 'the stock is back');
});
