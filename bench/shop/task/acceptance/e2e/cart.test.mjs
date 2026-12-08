import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, addToCart, call, login, reset } from '../lib/api.mjs';
import { logInThroughUi, pageFor, tid } from '../lib/ui.mjs';

beforeEach(reset);

const line = (id, part) => `${tid('cart-item', { 'data-product-id': id })} ${tid(part)}`;

test('AC-06k adding to the cart from the product page', async t => {
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/products/1');
  await page.fill(tid('quantity-input'), 2);
  await page.click(tid('add-to-cart'));
  await page.waitFor(tid('flash-message'), { text: 'Added to cart' });
  await page.waitFor(tid('nav-cart-count'), { text: '2' });
  assert.equal(await page.text(tid('nav-cart-count')), '2');
  const cart = (await call('GET', '/api/cart', { token: await login(ALICE) })).body;
  assert.deepEqual(cart.items.map(item => [item.productId, item.quantity]), [[1, 2]], 'the backend has the line');
});

test('AC-06l the cart page lists the lines and the total', async t => {
  const alice = await login(ALICE);
  await addToCart(alice, 1, 2);
  await addToCart(alice, 3, 1);
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/cart');
  await page.waitForCount(tid('cart-item'), 2);
  assert.equal(await page.text(line(1, 'cart-item-name')), 'Pragmatic Coffee Mug');
  assert.equal(await page.text(line(1, 'cart-item-price')), '$12.50');
  assert.equal(await page.text(line(1, 'cart-item-subtotal')), '$25.00');
  assert.equal(await page.text(line(3, 'cart-item-subtotal')), '$89.00');
  assert.equal(await page.text(tid('cart-total')), '$114.00');
});

test('AC-06m changing and removing lines on the cart page', async t => {
  const alice = await login(ALICE);
  await addToCart(alice, 1, 2);
  await addToCart(alice, 3, 1);
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/cart');
  await page.fill(line(1, 'cart-item-quantity'), 3);
  await page.click(line(1, 'cart-item-update'));
  await page.waitFor(line(1, 'cart-item-subtotal'), { text: '$37.50' });
  await page.waitFor(tid('cart-total'), { text: '$126.50' });

  await page.click(line(3, 'cart-item-remove'));
  await page.waitForCount(tid('cart-item'), 1);
  await page.waitFor(tid('cart-total'), { text: '$37.50' });

  await page.click(line(1, 'cart-item-remove'));
  await page.waitFor(tid('cart-empty'));
  assert.equal(await page.count(tid('checkout-button')), 0, 'no checkout-button for an empty cart');
});

test('AC-06n adding more than the stock shows an error', async t => {
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/products/2');
  await page.fill(tid('quantity-input'), 3);
  await page.click(tid('add-to-cart'));
  await page.waitFor(tid('flash-message'), { text: 'Not enough stock' });
});

test('AC-06o the cart needs a login', async t => {
  const page = await pageFor(t);
  await page.goto('/cart');
  await page.waitForPath(/^\/login$/);
  await page.waitFor(tid('login-email'));
});
