import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, call, expectError, expectStatus, reset } from '../lib/api.mjs';

beforeEach(reset);

const noPassword = (value, where) =>
  assert.ok(!JSON.stringify(value).toLowerCase().includes('password'), `${where} must not contain a password: ${JSON.stringify(value)}`);

test('AC-05a registering returns a token and a customer without a password; the token works', async () => {
  const response = await call('POST', '/api/auth/register', { body: { email: 'carol@example.com', password: 'carol-pass-1', name: 'Carol' } });
  expectStatus(response, 201);
  assert.ok(response.body.token, 'a token');
  assert.equal(response.body.user.email, 'carol@example.com');
  assert.equal(response.body.user.name, 'Carol');
  assert.equal(response.body.user.role, 'customer');
  noPassword(response.body, 'the register response');
  const me = await call('GET', '/api/me', { token: response.body.token });
  expectStatus(me, 200);
  assert.equal(me.body.email, 'carol@example.com');
  assert.equal(me.body.id, response.body.user.id);
  noPassword(me.body, 'GET /api/me');
});

test('AC-05b an existing email, in any letter case, is taken', async () => {
  expectError(await call('POST', '/api/auth/register', { body: { email: 'ALICE@example.com', password: 'another-pass', name: 'Alice 2' } }), 409, 'EMAIL_TAKEN');
});

test('AC-05c invalid registrations are rejected', async () => {
  for (const body of [
    { email: 'no-at-sign', password: 'long-enough', name: 'X' },
    { email: 'short@example.com', password: 'short', name: 'X' },
    { email: 'noname@example.com', password: 'long-enough', name: '' },
    { email: 'missing@example.com', name: 'X' },
  ]) {
    expectError(await call('POST', '/api/auth/register', { body }), 400, 'VALIDATION_ERROR');
  }
});

test('AC-05d login works for a seeded user and fails for a wrong password or unknown email', async () => {
  const response = await call('POST', '/api/auth/login', { body: { email: ALICE.email, password: ALICE.password } });
  expectStatus(response, 200);
  assert.ok(response.body.token);
  assert.equal(response.body.user.name, 'Alice');
  noPassword(response.body, 'the login response');
  expectError(await call('POST', '/api/auth/login', { body: { email: ALICE.email, password: 'wrong-pass' } }), 401, 'UNAUTHORIZED');
  expectError(await call('POST', '/api/auth/login', { body: { email: 'nobody@example.com', password: 'whatever1' } }), 401, 'UNAUTHORIZED');
});

test('AC-05e /api/me needs a valid token', async () => {
  expectError(await call('GET', '/api/me'), 401, 'UNAUTHORIZED');
  expectError(await call('GET', '/api/me', { token: 'not-a-real-token' }), 401, 'UNAUTHORIZED');
});
