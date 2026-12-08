// HTTP helpers for the API tests. They only describe what happened; the tests decide what is right.
import assert from 'node:assert/strict';
import { API } from './env.mjs';

export const ALICE = { email: 'alice@example.com', password: 'alice-pass-1', name: 'Alice', id: 1 };
export const BOB = { email: 'bob@example.com', password: 'bob-pass-1', name: 'Bob', id: 2 };
export const ADMIN = { email: 'admin@example.com', password: 'admin-pass-1', name: 'Admin', id: 3 };

// Sends one request. `body` is sent as JSON unless it is a string (sent as is, e.g. to test malformed input).
// Returns { status, headers, body, text } where body is the parsed JSON or undefined.
export async function call(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(API + path, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
  } catch (error) {
    throw new Error(`${method} ${path}: the backend at ${API} did not answer (${error.cause?.code ?? error.message})`);
  }
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return { status: response.status, headers: response.headers, body: parsed, text, request: `${method} ${path}` };
}

// Asserts the status, showing the request and the body when it differs.
export function expectStatus(response, status) {
  assert.equal(response.status, status,
    `${response.request} returned ${response.status}, expected ${status}; body: ${response.text.slice(0, 300)}`);
}

// Asserts an error response: the status and the error code of the envelope.
export function expectError(response, status, code) {
  expectStatus(response, status);
  assert.equal(response.body?.error?.code, code,
    `${response.request} returned error code ${response.body?.error?.code}, expected ${code}; body: ${response.text.slice(0, 300)}`);
}

export async function reset() {
  const response = await call('POST', '/api/test/reset');
  expectStatus(response, 204);
}

export async function login(user) {
  const response = await call('POST', '/api/auth/login', { body: { email: user.email, password: user.password } });
  expectStatus(response, 200);
  assert.ok(response.body?.token, `login of ${user.email} returned no token`);
  return response.body.token;
}

export async function product(id) {
  const response = await call('GET', `/api/products/${id}`);
  expectStatus(response, 200);
  return response.body;
}

export async function addToCart(token, productId, quantity) {
  const response = await call('POST', '/api/cart/items', { token, body: { productId, quantity } });
  expectStatus(response, 200);
  return response.body;
}

export async function checkout(token) {
  const response = await call('POST', '/api/orders', { token });
  expectStatus(response, 201);
  return response.body;
}

export async function setPrice(productId, price) {
  const admin = await login(ADMIN);
  expectStatus(await call('PATCH', `/api/admin/products/${productId}`, { token: admin, body: { price } }), 200);
}

// "$1234.50" for 123450 cents, as PRD.md asks the UI to show money.
export const money = cents => `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
