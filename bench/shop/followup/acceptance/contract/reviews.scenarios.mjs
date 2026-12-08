// Contract scenarios for R-12 (product reviews); loaded by contract.test.mjs.
import { ALICE, addToCart, call, checkout, login } from '../lib/api.mjs';

const buyer = async () => {
  const token = await login(ALICE);
  await addToCart(token, 1, 1);
  await checkout(token);
  return token;
};
const review = (token, body = { rating: 5, comment: 'Good.' }) => call('POST', '/api/products/1/reviews', { token, body });

export default {
  'GET /api/products/{id}/reviews 200': async () => {
    await review(await buyer());
    return call('GET', '/api/products/1/reviews');
  },
  'GET /api/products/{id}/reviews 404': () => call('GET', '/api/products/999/reviews'),
  'POST /api/products/{id}/reviews 201': async () => review(await buyer()),
  'POST /api/products/{id}/reviews 400': async () => review(await buyer(), { rating: 9, comment: 'x' }),
  'POST /api/products/{id}/reviews 401': () => review(undefined),
  'POST /api/products/{id}/reviews 403': async () => review(await login(ALICE)),
  'POST /api/products/{id}/reviews 404': async () => call('POST', '/api/products/999/reviews', { token: await login(ALICE), body: { rating: 5, comment: 'x' } }),
  'POST /api/products/{id}/reviews 409': async () => {
    const token = await buyer();
    await review(token);
    return review(token);
  },
};
