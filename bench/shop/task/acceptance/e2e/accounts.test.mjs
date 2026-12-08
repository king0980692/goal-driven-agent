import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { ALICE, reset } from '../lib/api.mjs';
import { logInThroughUi, pageFor, tid } from '../lib/ui.mjs';

beforeEach(reset);

test('AC-05f logging in shows the user, across page loads', async t => {
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.goto('/products/1');
  await page.waitFor(tid('nav-user'), { text: 'Alice' });
  assert.equal(await page.count(tid('nav-login')), 0, 'nav-login is not shown while logged in');
});

test('AC-05g a wrong password shows an error and stays on /login', async t => {
  const page = await pageFor(t);
  await page.goto('/login');
  await page.fill(tid('login-email'), ALICE.email);
  await page.fill(tid('login-password'), 'wrong-pass');
  await page.click(tid('login-submit'));
  await page.waitFor(tid('form-error'));
  assert.notEqual(await page.text(tid('form-error')), '', 'the error has a message');
  assert.equal(await page.path(), '/login');
  assert.equal(await page.count(tid('nav-user')), 0);
});

test('AC-05h registering logs the new user in', async t => {
  const page = await pageFor(t);
  await page.goto('/register');
  await page.fill(tid('register-name'), 'Carol');
  await page.fill(tid('register-email'), 'carol@example.com');
  await page.fill(tid('register-password'), 'carol-pass-1');
  await page.click(tid('register-submit'));
  await page.waitForPath(/^\/$/);
  await page.waitFor(tid('nav-user'), { text: 'Carol' });
});

test('AC-05i logging out', async t => {
  const page = await pageFor(t);
  await logInThroughUi(page, ALICE);
  await page.click(tid('nav-logout'));
  await page.waitFor(tid('nav-login'));
  assert.equal(await page.count(tid('nav-user')), 0);
  await page.goto('/cart');
  await page.waitForPath(/^\/login$/);
  await page.waitFor(tid('login-email'));
});
