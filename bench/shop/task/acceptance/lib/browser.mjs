// A small Chrome DevTools Protocol client for the end-to-end tests. It drives LightPanda (or any CDP browser) through
// Node's built-in WebSocket, so the tests need no npm packages. Elements are found by data-testid (see PRD.md).
import { CDP, STEP_TIMEOUT_MS, WEB } from './env.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The CSS selector of the elements with this data-testid, optionally narrowed by more attributes:
// tid('cart-item', { 'data-product-id': 3 }) -> [data-testid="cart-item"][data-product-id="3"]
export function tid(name, attributes = {}) {
  return `[data-testid="${name}"]` + Object.entries(attributes).map(([key, value]) => `[${key}="${value}"]`).join('');
}

class Connection {
  static async open() {
    let version;
    try {
      version = await (await fetch(`${CDP}/json/version`)).json();
    } catch (error) {
      throw new Error(`no browser answers at ${CDP} (run the tests through acceptance/run.mjs): ${error.message}`);
    }
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error(`cannot open the browser's WebSocket ${version.webSocketDebuggerUrl}`));
    });
    return new Connection(ws);
  }

  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.onmessage = event => {
      const message = JSON.parse(event.data);
      const waiter = message.id !== undefined && this.pending.get(message.id);
      if (waiter) {
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(`${waiter.method}: ${message.error.message}`));
        else waiter.resolve(message.result);
      } else {
        for (const listener of this.listeners) listener(message);
      }
    };
    ws.onclose = () => {
      for (const waiter of this.pending.values()) waiter.reject(new Error('the browser closed the connection'));
      this.pending.clear();
    };
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject, method }));
  }

  close() {
    this.ws.close();
  }
}

// A fresh browser context (its own cookies and storage) with one page. Close it when the test ends.
export async function openPage() {
  const connection = await Connection.open();
  const { browserContextId } = await connection.send('Target.createBrowserContext');
  const { targetId } = await connection.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await connection.send('Target.attachToTarget', { targetId, flatten: true });
  const page = new Page(connection, sessionId, browserContextId);
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  return page;
}

class Page {
  constructor(connection, sessionId, browserContextId) {
    Object.assign(this, { connection, sessionId, browserContextId });
  }

  send(method, params) {
    return this.connection.send(method, params, this.sessionId);
  }

  // Resolves with the next event of this name on this page, or rejects after the step timeout.
  nextEvent(method) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.connection.listeners.delete(listener);
        reject(new Error(`timed out after ${STEP_TIMEOUT_MS} ms waiting for ${method}`));
      }, STEP_TIMEOUT_MS);
      const listener = message => {
        if (message.method !== method || (message.sessionId && message.sessionId !== this.sessionId)) return;
        clearTimeout(timer);
        this.connection.listeners.delete(listener);
        resolve(message.params);
      };
      this.connection.listeners.add(listener);
    });
  }

  // Opens a path of the web app (or a full URL) and waits for the page's load event.
  async goto(path) {
    const url = new URL(path, WEB).href;
    const loaded = this.nextEvent('Page.loadEventFired');
    const result = await this.send('Page.navigate', { url });
    if (result?.errorText) throw new Error(`cannot open ${url}: ${result.errorText}`);
    await loaded;
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value;
  }

  // Polls a JavaScript expression until it is truthy. A navigation in progress makes evaluation fail for a moment; that
  // is retried, not reported.
  async waitUntil(expression, what) {
    const end = Date.now() + STEP_TIMEOUT_MS;
    let lastError;
    while (Date.now() < end) {
      try {
        const value = await this.eval(expression);
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await sleep(100);
    }
    const where = await this.describe().catch(() => 'the page could not be read');
    throw new Error(`timed out after ${STEP_TIMEOUT_MS} ms waiting for ${what}${lastError ? ` (last error: ${lastError.message})` : ''}; ${where}`);
  }

  // Where the browser is and the start of what it shows, for failure messages.
  async describe() {
    return this.eval(`'at ' + location.pathname + location.search + ', page text: ' +
      JSON.stringify((document.body ? document.body.textContent : '').replace(/\\s+/g, ' ').trim().slice(0, 300))`);
  }

  // Waits until an element matching the selector exists; with `text`, until its text contains it.
  async waitFor(selector, { text } = {}) {
    const check = text === undefined
      ? `!!document.querySelector(${JSON.stringify(selector)})`
      : `[...document.querySelectorAll(${JSON.stringify(selector)})].some(el => el.textContent.includes(${JSON.stringify(text)}))`;
    await this.waitUntil(check, text === undefined ? selector : `${selector} containing ${JSON.stringify(text)}`);
  }

  // Waits until location.pathname matches the regular expression; returns the pathname.
  async waitForPath(pattern) {
    return this.waitUntil(`${pattern}.test(location.pathname) && location.pathname`, `a page whose path matches ${pattern}`);
  }

  // Waits until exactly `count` elements match.
  async waitForCount(selector, count) {
    await this.waitUntil(`document.querySelectorAll(${JSON.stringify(selector)}).length === ${count}`, `${count} × ${selector}`);
  }

  // The trimmed text of the first matching element (waits for it to exist).
  async text(selector) {
    await this.waitFor(selector);
    return this.eval(`document.querySelector(${JSON.stringify(selector)}).textContent.replace(/\\s+/g, ' ').trim()`);
  }

  // The trimmed texts of all matching elements, in document order (no waiting).
  async texts(selector) {
    return this.eval(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(el => el.textContent.replace(/\\s+/g, ' ').trim())`);
  }

  async count(selector) {
    return this.eval(`document.querySelectorAll(${JSON.stringify(selector)}).length`);
  }

  async attribute(selector, name) {
    await this.waitFor(selector);
    return this.eval(`document.querySelector(${JSON.stringify(selector)}).getAttribute(${JSON.stringify(name)})`);
  }

  async isDisabled(selector) {
    await this.waitFor(selector);
    return this.eval(`document.querySelector(${JSON.stringify(selector)}).disabled === true`);
  }

  async path() {
    return this.eval('location.pathname');
  }

  // Clicks the first matching element once it exists.
  async click(selector) {
    await this.waitFor(selector);
    await this.eval(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }

  // Sets an input's, textarea's or select's value the way typing does: through the element's native value setter (so
  // frameworks that track the value see the change), then input and change events.
  async fill(selector, value) {
    await this.waitFor(selector);
    await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
        : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(String(value))});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
  }

  async close() {
    await this.connection.send('Target.disposeBrowserContext', { browserContextId: this.browserContextId }).catch(() => {});
    this.connection.close();
  }
}
