// Shared steps for the end-to-end tests.
import { openPage, tid } from './browser.mjs';

// A fresh page for one test, closed when the test ends.
export async function pageFor(t) {
  const page = await openPage();
  t.after(() => page.close());
  return page;
}

// Logs in through /login and waits until the app shows the user as logged in on /.
export async function logInThroughUi(page, user) {
  await page.goto('/login');
  await page.fill(tid('login-email'), user.email);
  await page.fill(tid('login-password'), user.password);
  await page.click(tid('login-submit'));
  await page.waitForPath(/^\/$/);
  await page.waitFor(tid('nav-user'), { text: user.name });
}

export { tid };
