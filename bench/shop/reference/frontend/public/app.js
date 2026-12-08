// Reference frontend: one script, one render function per page, chosen by location.pathname.
const app = document.getElementById('app');
const nav = document.getElementById('nav');
const money = cents => `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
const token = () => localStorage.getItem('token');

function el(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'disabled') node.disabled = !!value;
    else if (key === 'value') node.value = value;
    else node.setAttribute(key === 'testid' ? 'data-testid' : key, value);
  }
  for (const child of children.flat()) if (child !== null && child !== undefined) node.append(child);
  return node;
}

async function api(method, path, body) {
  const headers = {};
  if (token()) headers.Authorization = `Bearer ${token()}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(window.API_BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    const error = new Error(data?.error?.message ?? `HTTP ${response.status}`);
    error.code = data?.error?.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

function go(path) {
  location.assign(path);
}

let user = null;
async function renderNav() {
  nav.replaceChildren(
    el('a', { testid: 'nav-home', href: '/' }, 'Shop'),
    el('a', { testid: 'nav-cart', href: '/cart' }, 'Cart'),
    el('a', { testid: 'nav-orders', href: '/orders' }, 'Orders'),
  );
  if (!user) {
    nav.append(el('a', { testid: 'nav-login', href: '/login' }, 'Log in'), el('a', { testid: 'nav-register', href: '/register' }, 'Register'));
    return;
  }
  const cart = await api('GET', '/api/cart');
  nav.append(
    el('span', { testid: 'nav-user' }, user.name),
    el('span', {}, 'Items: ', el('span', { testid: 'nav-cart-count' }, String(cart.items.reduce((n, i) => n + i.quantity, 0)))),
    el('button', { testid: 'nav-logout', onclick: async () => { localStorage.removeItem('token'); user = null; await renderNav(); } }, 'Log out'),
  );
}

function flash(container, text) {
  container.replaceChildren(el('div', { testid: 'flash-message', class: 'flash' }, text));
}

// ---- pages

async function catalogPage() {
  const categories = await api('GET', '/api/categories');
  const state = { q: '', category: '', page: 1 };
  const search = el('input', { testid: 'search-input', placeholder: 'Search' });
  const filter = el('select', { testid: 'category-filter', onchange: () => { state.category = filter.value; state.page = 1; load(); } },
    el('option', { value: '' }, 'All'), ...categories.map(c => el('option', { value: c }, c)));
  const results = el('div');
  app.replaceChildren(
    el('form', { onsubmit: event => { event.preventDefault(); state.q = search.value; state.page = 1; load(); } },
      search, el('button', { testid: 'search-button', type: 'submit' }, 'Search'), filter),
    results,
  );
  async function load() {
    const params = new URLSearchParams({ page: state.page, pageSize: 12 });
    if (state.q) params.set('q', state.q);
    if (state.category) params.set('category', state.category);
    const data = await api('GET', `/api/products?${params}`);
    const pages = Math.max(1, Math.ceil(data.total / data.pageSize));
    if (!data.items.length) {
      results.replaceChildren(el('p', { testid: 'no-results' }, 'No products found.'));
      return;
    }
    results.replaceChildren(
      el('div', { class: 'grid' }, data.items.map(p => el('div', { class: 'card', testid: 'product-card', 'data-product-id': p.id },
        el('a', { testid: 'product-link', href: `/products/${p.id}` }, el('span', { testid: 'product-name' }, p.name)),
        el('div', { testid: 'product-price' }, money(p.price))))),
      el('p', {},
        el('button', { testid: 'prev-page', disabled: state.page <= 1, onclick: () => { state.page--; load(); } }, 'Previous'),
        el('span', { testid: 'page-indicator' }, `Page ${state.page} of ${pages}`),
        el('button', { testid: 'next-page', disabled: state.page >= pages, onclick: () => { state.page++; load(); } }, 'Next')),
    );
  }
  await load();
}

async function productPage(id) {
  let product;
  try {
    product = await api('GET', `/api/products/${id}`);
  } catch {
    app.replaceChildren(el('p', {}, 'Product not found.'));
    return;
  }
  const quantity = el('input', { testid: 'quantity-input', type: 'number', min: '1', value: '1' });
  const messages = el('div');
  const reviews = el('section');
  app.replaceChildren(
    el('h1', { testid: 'product-detail-name' }, product.name),
    el('p', { testid: 'product-detail-description' }, product.description),
    el('p', { testid: 'product-detail-price' }, money(product.price)),
    el('p', { testid: 'product-detail-stock' }, product.stock > 0 ? `In stock: ${product.stock}` : 'Out of stock'),
    quantity,
    el('button', {
      testid: 'add-to-cart', disabled: product.stock === 0, onclick: async () => {
        if (!user) return go('/login');
        try {
          await api('POST', '/api/cart/items', { productId: product.id, quantity: Number(quantity.value) });
          flash(messages, 'Added to cart');
          await renderNav();
        } catch (error) {
          flash(messages, error.code === 'OUT_OF_STOCK' ? 'Not enough stock' : error.message);
        }
      },
    }, 'Add to cart'),
    messages,
    reviews,
  );
  await renderReviews(product.id, reviews);
}

async function renderReviews(productId, container) {
  const data = await api('GET', `/api/products/${productId}/reviews`);
  const summary = data.count
    ? `${data.average.toFixed(1)} out of 5 (${data.count} review${data.count === 1 ? '' : 's'})`
    : 'No reviews yet';
  const error = el('div');
  const rating = el('select', { testid: 'review-rating-input' }, [5, 4, 3, 2, 1].map(n => el('option', { value: String(n) }, String(n))));
  const comment = el('textarea', { testid: 'review-comment-input' });
  container.replaceChildren(
    el('h2', {}, 'Reviews'),
    el('p', { testid: 'review-summary' }, summary),
    ...data.items.map(r => el('div', { testid: 'review-item', 'data-review-id': r.id, class: 'card' },
      el('strong', { testid: 'review-author' }, r.author), ' ',
      el('span', { testid: 'review-rating' }, `${r.rating}/5`),
      el('p', { testid: 'review-comment' }, r.comment))),
    user ? el('div', { testid: 'review-form' }, rating, comment, el('button', {
      testid: 'review-submit', onclick: async () => {
        try {
          await api('POST', `/api/products/${productId}/reviews`, { rating: Number(rating.value), comment: comment.value });
          await renderReviews(productId, container);
        } catch (failure) {
          error.replaceChildren(el('p', { testid: 'review-error', class: 'error' }, failure.message));
        }
      },
    }, 'Submit review'), error) : null,
  );
}

function credentialsPage(kind) {
  const fields = kind === 'login' ? ['email', 'password'] : ['name', 'email', 'password'];
  const inputs = Object.fromEntries(fields.map(f => [f, el('input', { testid: `${kind}-${f}`, name: f, type: f === 'password' ? 'password' : 'text', placeholder: f })]));
  const error = el('div');
  app.replaceChildren(el('form', {
    onsubmit: async event => {
      event.preventDefault();
      const body = Object.fromEntries(fields.map(f => [f, inputs[f].value]));
      try {
        const result = await api('POST', `/api/auth/${kind}`, body);
        localStorage.setItem('token', result.token);
        go('/');
      } catch (failure) {
        error.replaceChildren(el('p', { testid: 'form-error', class: 'error' }, failure.message));
      }
    },
  }, el('h1', {}, kind === 'login' ? 'Log in' : 'Register'), ...fields.map(f => el('p', {}, inputs[f])),
  el('button', { testid: `${kind}-submit`, type: 'submit' }, kind === 'login' ? 'Log in' : 'Register'), error));
}

async function cartPage() {
  const messages = el('div');
  const render = cart => {
    if (!cart.items.length) {
      app.replaceChildren(el('h1', {}, 'Cart'), el('p', { testid: 'cart-empty' }, 'Your cart is empty.'), messages);
      return;
    }
    app.replaceChildren(el('h1', {}, 'Cart'), ...cart.items.map(item => {
      const quantity = el('input', { testid: 'cart-item-quantity', type: 'number', min: '0', value: String(item.quantity) });
      return el('div', { testid: 'cart-item', 'data-product-id': item.productId, class: 'card' },
        el('span', { testid: 'cart-item-name' }, item.name), ' ',
        el('span', { testid: 'cart-item-price' }, money(item.price)), ' × ', quantity,
        el('button', { testid: 'cart-item-update', onclick: () => change(() => api('PUT', `/api/cart/items/${item.productId}`, { quantity: Number(quantity.value) })) }, 'Update'),
        el('button', { testid: 'cart-item-remove', onclick: () => change(() => api('DELETE', `/api/cart/items/${item.productId}`)) }, 'Remove'), ' ',
        el('span', { testid: 'cart-item-subtotal' }, money(item.subtotal)));
    }),
    el('p', {}, 'Total: ', el('span', { testid: 'cart-total' }, money(cart.total))),
    el('button', {
      testid: 'checkout-button', onclick: async () => {
        try {
          const order = await api('POST', '/api/orders');
          go(`/orders/${order.id}`);
        } catch (error) {
          flash(messages, error.code === 'OUT_OF_STOCK' ? 'Not enough stock' : error.message);
        }
      },
    }, 'Check out'), messages);
  };
  async function change(request) {
    try {
      render(await request());
      await renderNav();
    } catch (error) {
      flash(messages, error.code === 'OUT_OF_STOCK' ? 'Not enough stock' : error.message);
    }
  }
  render(await api('GET', '/api/cart'));
}

async function ordersPage() {
  const orders = await api('GET', '/api/orders');
  app.replaceChildren(el('h1', {}, 'Orders'), orders.length
    ? el('div', {}, orders.map(order => el('div', { testid: 'order-row', 'data-order-id': order.id, class: 'card' },
        el('a', { testid: 'order-link', href: `/orders/${order.id}` }, `Order #${order.id}`), ' ',
        el('span', { testid: 'order-status' }, order.status), ' ',
        el('span', { testid: 'order-total' }, money(order.total)))))
    : el('p', { testid: 'orders-empty' }, 'You have no orders yet.'));
}

async function orderPage(id) {
  const render = order => app.replaceChildren(
    el('h1', { testid: 'order-detail-id' }, `Order #${order.id}`),
    el('p', {}, 'Status: ', el('span', { testid: 'order-detail-status' }, order.status)),
    ...order.items.map(item => el('div', { testid: 'order-item', 'data-product-id': item.productId },
      el('span', { testid: 'order-item-name' }, item.name), ' × ',
      el('span', { testid: 'order-item-quantity' }, String(item.quantity)), ' ',
      el('span', { testid: 'order-item-subtotal' }, money(item.subtotal)))),
    el('p', {}, 'Total: ', el('span', { testid: 'order-total' }, money(order.total))),
    order.status === 'placed'
      ? el('button', { testid: 'cancel-order', onclick: async () => render(await api('POST', `/api/orders/${order.id}/cancel`)) }, 'Cancel order')
      : null,
  );
  try {
    render(await api('GET', `/api/orders/${id}`));
  } catch (error) {
    app.replaceChildren(el('p', {}, error.message));
  }
}

// ---- routing

async function main() {
  if (token()) {
    try {
      user = await api('GET', '/api/me');
    } catch {
      localStorage.removeItem('token');
    }
  }
  await renderNav();
  const path = location.pathname;
  const needsLogin = /^\/(cart|orders)(\/|$)/.test(path);
  if (needsLogin && !user) return go('/login');
  let match;
  if (path === '/') await catalogPage();
  else if ((match = path.match(/^\/products\/(\d+)$/))) await productPage(match[1]);
  else if (path === '/login') credentialsPage('login');
  else if (path === '/register') credentialsPage('register');
  else if (path === '/cart') await cartPage();
  else if (path === '/orders') await ordersPage();
  else if ((match = path.match(/^\/orders\/(\d+)$/))) await orderPage(match[1]);
  else app.replaceChildren(el('p', {}, 'Page not found.'));
}
main();
