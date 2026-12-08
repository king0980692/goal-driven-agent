import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, BOB, addToCart, call, checkout, expectStatus, login, reset } from '../lib/api.mjs';
import { logInThroughUi, pageFor, tid } from '../lib/ui.mjs';

beforeEach(reset);

async function buyAndReview(user, productId, rating, comment) {
  const token = await login(user);
  await addToCart(token, productId, 1);
  await checkout(token);
  if (rating) expectStatus(await call('POST', `/api/products/${productId}/reviews`, { token, body: { rating, comment } }), 201);
}
const reviewIds = page => page.eval(`[...document.querySelectorAll('${tid('review-item')}')].map(el => Number(el.getAttribute('data-review-id')))`);

test('AC-12h the product page shows the summary and the reviews, and no form when logged out', async t => {
  const page = await pageFor(t);
  await page.goto('/products/1');
  await page.waitFor(tid('review-summary'), { text: 'No reviews yet' });
  assert.equal(await page.count(tid('review-item')), 0);
  assert.equal(await page.count(tid('review-form')), 0, 'no review-form while logged out');

  await buyAndReview(ALICE, 1, 5, 'Great mug.');
  await buyAndReview(BOB, 1, 4, 'Good mug.');
  await page.goto('/products/1');
  await page.waitFor(tid('review-summary'), { text: '4.5 out of 5 (2 reviews)' });
  await page.waitForCount(tid('review-item'), 2);
  const items = await page.eval(`[...document.querySelectorAll('${tid('review-item')}')].map(el => [
    el.querySelector('${tid('review-author')}').textContent.trim(),
    el.querySelector('${tid('review-rating')}').textContent.trim(),
    el.querySelector('${tid('review-comment')}').textContent.trim()])`);
  assert.deepEqual(items, [['Bob', '4/5', 'Good mug.'], ['Alice', '5/5', 'Great mug.']], 'newest first');
});

test('AC-12i a buyer writes a review on the product page', async t => {
  await buyAndReview(ALICE, 3);
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/products/3');
  await page.waitFor(tid('review-summary'), { text: 'No reviews yet' });
  await page.fill(tid('review-rating-input'), '4');
  await page.fill(tid('review-comment-input'), 'Clicky and solid.');
  await page.click(tid('review-submit'));
  await page.waitForCount(tid('review-item'), 1);
  await page.waitFor(`${tid('review-item')} ${tid('review-comment')}`, { text: 'Clicky and solid.' });
  assert.equal(await page.text(`${tid('review-item')} ${tid('review-rating')}`), '4/5');
  assert.equal(await page.text(`${tid('review-item')} ${tid('review-author')}`), 'Alice');
  await page.waitFor(tid('review-summary'), { text: '4.0 out of 5 (1 review)' });
  const stored = (await call('GET', '/api/products/3/reviews')).body;
  assert.deepEqual(await reviewIds(page), stored.items.map(item => item.id), 'the page shows what the backend stored');
});

test('AC-12j a user who has not bought the product sees an error', async t => {
  const page = await pageFor(t);
  await logInThroughUi(page, BOB);
  await page.goto('/products/5');
  await page.fill(tid('review-rating-input'), '5');
  await page.fill(tid('review-comment-input'), 'Never read it.');
  await page.click(tid('review-submit'));
  await page.waitFor(tid('review-error'));
  assert.notEqual(await page.text(tid('review-error')), '', 'the error has a message');
  assert.equal(await page.count(tid('review-item')), 0);
  assert.equal((await call('GET', '/api/products/5/reviews')).body.count, 0);
});
