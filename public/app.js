'use strict';
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = n => 'Rs ' + Number(n || 0).toLocaleString('en-PK', { maximumFractionDigits: 2 });
let token = localStorage.getItem('posToken') || '';
let user = JSON.parse(localStorage.getItem('posUser') || 'null');
let products = [], cart = new Map(), customers = [];

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

/* ---------- auth ---------- */
$('loginForm').addEventListener('submit', async e => {
  e.preventDefault();
  try {
    const data = await api('POST', '/api/login', { username: $('loginUser').value, password: $('loginPass').value });
    token = data.token; user = data.user;
    localStorage.setItem('posToken', token);
    localStorage.setItem('posUser', JSON.stringify(user));
    enterApp();
  } catch (err) { $('loginError').textContent = err.message; }
});
$('logoutBtn').addEventListener('click', async () => {
  try { await api('POST', '/api/logout'); } catch {}
  token = ''; user = null; localStorage.clear(); location.reload();
});

async function enterApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  $('userInfo').textContent = `${user.name} • ${user.role}`;
  document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', user.role !== 'admin'));
  const [catData, custData] = await Promise.all([api('GET', '/api/categories'), api('GET', '/api/customers')]);
  $('categoryFilter').innerHTML = '<option value="">All categories</option>' +
    catData.categories.map(c => `<option>${esc(c.name)}</option>`).join('');
  customers = custData.customers;
  $('customerSelect').innerHTML = '<option value="">Walk-in customer</option>' +
    customers.map(c => `<option value="${c.id}">${esc(c.name)}${c.udhaar_balance > 0 ? ' (udhaar ' + rs(c.udhaar_balance) + ')' : ''}</option>`).join('');
  await loadProducts();
  await refreshHeldCount();
  $('productSearch').focus();
}

/* ---------- navigation ---------- */
document.querySelectorAll('#mainNav button').forEach(btn => {
  btn.addEventListener('click', () => showView(btn.dataset.view));
});
function showView(view) {
  document.querySelectorAll('#mainNav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('hidden', v.id !== 'view-' + view));
  if (view === 'dashboard') loadDashboard();
  if (view === 'inventory') loadInventory();
  if (view === 'customers') loadCustomers();
  if (view === 'ai') loadAI();
  if (view === 'sales') loadSales();
  if (view === 'audit') loadAudit();
  if (view === 'pos') $('productSearch').focus();
}
document.addEventListener('keydown', e => {
  if (e.key === 'F2') { e.preventDefault(); showView('pos'); }
  if (e.key === 'F9') { e.preventDefault(); checkout(); }
});

/* ---------- POS ---------- */
async function loadProducts(q = '') {
  const data = await api('GET', '/api/products' + (q ? '?q=' + encodeURIComponent(q) : ''));
  products = data.products;
  renderProducts();
}
function renderProducts() {
  const cat = $('categoryFilter').value;
  const list = products.filter(p => !cat || p.category === cat);
  $('productGrid').innerHTML = list.map(p => `
    <div class="product-card ${p.stock <= 0 ? 'out' : p.stock <= p.reorder_level ? 'low' : ''}" data-id="${p.id}">
      <div class="name">${esc(p.name)}</div>
      <div class="muted small">${esc(p.category || '')} • ${esc(p.sku)}</div>
      <div class="price">${rs(p.price)}</div>
      <div class="stock">Stock: ${p.stock} ${esc(p.unit)}
        ${p.stock <= 0 ? '<span class="badge out">OUT</span>' : p.stock <= p.reorder_level ? '<span class="badge low">LOW</span>' : ''}
      </div>
    </div>`).join('') || '<p class="muted">No products found.</p>';
  document.querySelectorAll('.product-card').forEach(card =>
    card.addEventListener('click', () => addToCart(Number(card.dataset.id))));
}
let searchTimer;
$('productSearch').addEventListener('input', e => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadProducts(e.target.value), 180);
});
$('productSearch').addEventListener('keydown', async e => {
  if (e.key !== 'Enter') return;
  const code = e.target.value.trim();
  if (!code) return;
  try {
    const { product } = await api('GET', '/api/products/barcode/' + encodeURIComponent(code));
    addToCart(product.id, product);
    e.target.value = ''; loadProducts();
  } catch { /* not a barcode — ranked search already showing results */ }
});
$('categoryFilter').addEventListener('change', renderProducts);

function addToCart(id, known) {
  const product = known || products.find(p => p.id === id);
  if (!product) return;
  if (product.stock <= 0) { $('checkoutMsg').textContent = product.name + ' is out of stock'; return; }
  const line = cart.get(id) || { product, qty: 0 };
  line.qty += 1;
  cart.set(id, line);
  renderCart();
}
function renderCart() {
  const lines = [...cart.values()];
  $('cartItems').innerHTML = lines.length ? lines.map(({ product, qty }) => `
    <div class="cart-line">
      <div><strong>${esc(product.name)}</strong><div class="muted small">${rs(product.price)} × ${qty}</div></div>
      <div class="qty-ctl">
        <button data-act="dec" data-id="${product.id}">−</button><span>${qty}</span>
        <button data-act="inc" data-id="${product.id}">+</button>
      </div>
      <strong>${rs(product.price * qty)}</strong>
    </div>`).join('')
    : '<p class="muted">Cart is empty — click a product or scan a barcode.</p>';
  document.querySelectorAll('.qty-ctl button').forEach(btn => btn.addEventListener('click', () => {
    const line = cart.get(Number(btn.dataset.id));
    if (!line) return;
    line.qty += btn.dataset.act === 'inc' ? 1 : -1;
    if (line.qty <= 0) cart.delete(Number(btn.dataset.id));
    renderCart();
  }));
  renderTotals();
}
function totals() {
  const subtotal = [...cart.values()].reduce((a, l) => a + l.product.price * l.qty, 0);
  const discount = subtotal * (Number($('discountPct').value || 0) / 100);
  const tax = (subtotal - discount) * (Number($('taxPct').value || 0) / 100);
  return { subtotal, discount, tax, total: subtotal - discount + tax };
}
function paidAmount() {
  return ['payCash', 'payCard', 'payJazz', 'payEasy', 'payUdhaar']
    .reduce((a, id) => a + Number($(id).value || 0), 0);
}
function renderTotals() {
  const t = totals();
  $('cartTotals').innerHTML = `
    <div class="row"><span>Subtotal</span><span>${rs(t.subtotal)}</span></div>
    <div class="row"><span>Discount</span><span>− ${rs(t.discount)}</span></div>
    <div class="row"><span>Tax</span><span>${rs(t.tax)}</span></div>
    <div class="row grand"><span>Total</span><span>${rs(t.total)}</span></div>`;
  const paid = paidAmount();
  $('changeLine').textContent = paid > 0
    ? (paid >= t.total ? 'Change to return: ' + rs(paid - t.total) : 'Remaining: ' + rs(t.total - paid)) : '';
}
['discountPct', 'taxPct', 'payCash', 'payCard', 'payJazz', 'payEasy', 'payUdhaar']
  .forEach(id => $(id).addEventListener('input', renderTotals));
$('clearCartBtn').addEventListener('click', () => { cart.clear(); renderCart(); });

async function checkout() {
  $('checkoutMsg').textContent = '';
  if (!cart.size) { $('checkoutMsg').textContent = 'Cart is empty'; return; }
  const t = totals();
  let payments = [
    { method: 'cash', amount: Number($('payCash').value || 0) },
    { method: 'card', amount: Number($('payCard').value || 0) },
    { method: 'jazzcash', amount: Number($('payJazz').value || 0) },
    { method: 'easypaisa', amount: Number($('payEasy').value || 0) },
    { method: 'udhaar', amount: Number($('payUdhaar').value || 0) },
  ].filter(p => p.amount > 0);
  if (!payments.length) payments = [{ method: 'cash', amount: t.total }];
  try {
    const result = await api('POST', '/api/sales', {
      items: [...cart.values()].map(l => ({ productId: l.product.id, qty: l.qty })),
      discountPct: Number($('discountPct').value || 0),
      taxPct: Number($('taxPct').value || 0),
      customerId: $('customerSelect').value ? Number($('customerSelect').value) : null,
      payments,
    });
    printReceipt(result);
    cart.clear();
    ['payCash', 'payCard', 'payJazz', 'payEasy', 'payUdhaar', 'discountPct', 'taxPct'].forEach(id => $(id).value = id.includes('Pct') ? 0 : '');
    renderCart(); loadProducts();
    $('checkoutMsg').style.color = 'var(--green)';
    $('checkoutMsg').textContent = `✅ ${result.invoiceNo} done — total ${rs(result.total)}, change ${rs(result.change)}`;
    setTimeout(() => { $('checkoutMsg').textContent = ''; $('checkoutMsg').style.color = ''; }, 6000);
  } catch (err) { $('checkoutMsg').textContent = err.message; }
}
$('checkoutBtn').addEventListener('click', checkout);

function printReceipt(result) {
  const lines = [...cart.values()].map(l =>
    `<tr><td>${esc(l.product.name)}</td><td>${l.qty}</td><td>${rs(l.product.price * l.qty)}</td></tr>`).join('');
  $('receipt').innerHTML = `
    <h2 style="text-align:center">Micro X Smart POS</h2>
    <p style="text-align:center">Invoice ${esc(result.invoiceNo)}<br>${new Date().toLocaleString()}</p>
    <table style="width:100%">${lines}</table><hr>
    <p>Subtotal: ${rs(result.subtotal)}<br>Discount: ${rs(result.discount)}<br>Tax: ${rs(result.tax)}<br>
    <strong>Total: ${rs(result.total)}</strong><br>Paid: ${rs(result.paid)}<br>Change: ${rs(result.change)}</p>
    <p style="text-align:center">Thank you! Shukriya!</p>`;
  // receipt stays in DOM for Ctrl+P printing; no auto-print popup during rush hours
}

/* hold / resume */
$('holdBtn').addEventListener('click', async () => {
  if (!cart.size) return;
  await api('POST', '/api/held-sales', {
    label: 'Held ' + new Date().toLocaleTimeString(),
    cart: [...cart.values()].map(l => ({ productId: l.product.id, qty: l.qty })),
  });
  cart.clear(); renderCart(); refreshHeldCount();
});
async function refreshHeldCount() {
  const { held } = await api('GET', '/api/held-sales');
  $('heldCount').textContent = held.length;
}
$('heldBtn').addEventListener('click', async () => {
  const { held } = await api('GET', '/api/held-sales');
  openModal('<h2>Held sales</h2>' + (held.map(h => `
    <div class="list-row"><span>${esc(h.label)} — ${JSON.parse(h.cart_json).length} items</span>
    <button class="btn small" data-resume="${h.id}">Resume</button></div>`).join('') || '<p class="muted">None</p>'));
  document.querySelectorAll('[data-resume]').forEach(btn => btn.addEventListener('click', async () => {
    const h = held.find(x => x.id === Number(btn.dataset.resume));
    cart.clear();
    for (const item of JSON.parse(h.cart_json)) {
      const product = products.find(p => p.id === item.productId);
      if (product) cart.set(product.id, { product, qty: item.qty });
    }
    await api('DELETE', '/api/held-sales/' + h.id);
    closeModal(); renderCart(); refreshHeldCount();
  }));
});

/* ---------- dashboard ---------- */
async function loadDashboard() {
  const d = await api('GET', '/api/dashboard');
  $('dashCards').innerHTML = `
    <div class="stat"><div class="label">Today's revenue</div><div class="value gold">${rs(d.today.revenue)}</div></div>
    <div class="stat"><div class="label">Today's profit</div><div class="value green">${rs(d.today.profit)}</div></div>
    <div class="stat"><div class="label">Orders today</div><div class="value teal">${d.today.orders}</div></div>
    <div class="stat"><div class="label">Udhaar outstanding</div><div class="value">${rs(d.udhaarTotal)}</div></div>
    <div class="stat"><div class="label">Stock value (cost)</div><div class="value">${rs(d.stockValue)}</div></div>`;
  const max = Math.max(1, ...d.hourly.map(h => h.revenue));
  $('hourlyChart').innerHTML = d.hourly.length
    ? d.hourly.map(h => `<div class="bar" style="height:${Math.max(4, h.revenue / max * 100)}%" title="${rs(h.revenue)}"><span>${h.hour}:00</span></div>`).join('')
    : '<p class="muted">No sales yet today.</p>';
  $('paymentMix').innerHTML = d.paymentMix.map(p =>
    `<div class="list-row"><span>${esc(p.method)}</span><strong>${rs(p.amount)}</strong></div>`).join('') || '<p class="muted">—</p>';
  $('topProducts').innerHTML = d.topProducts.map(p =>
    `<div class="list-row"><span>${esc(p.name)} × ${p.qty}</span><strong>${rs(p.revenue)}</strong></div>`).join('') || '<p class="muted">—</p>';
}

/* ---------- inventory ---------- */
async function loadInventory(q = '') {
  const data = await api('GET', '/api/products' + (q ? '?q=' + encodeURIComponent(q) : ''));
  $('invTable').innerHTML = `<tr><th>Product</th><th>SKU / Barcode</th><th>Category</th><th>Price</th><th>Cost</th><th>Stock</th><th></th></tr>` +
    data.products.map(p => `<tr>
      <td><strong>${esc(p.name)}</strong></td><td class="muted">${esc(p.sku)}<br>${esc(p.barcode || '')}</td>
      <td>${esc(p.category || '')}</td><td>${rs(p.price)}</td><td>${rs(p.cost_price)}</td>
      <td>${p.stock} ${esc(p.unit)} ${p.stock <= p.reorder_level ? '<span class="badge low">LOW</span>' : ''}</td>
      <td>${user.role === 'admin' ? `<button class="btn small" data-adjust="${p.id}" data-name="${esc(p.name)}">Adjust</button>` : ''}</td>
    </tr>`).join('');
  document.querySelectorAll('[data-adjust]').forEach(btn => btn.addEventListener('click', () => adjustStock(btn)));
  const { purchaseOrders } = await api('GET', '/api/purchase-orders');
  $('poTable').innerHTML = `<tr><th>#</th><th>Supplier</th><th>Total</th><th>Status</th><th></th></tr>` +
    (purchaseOrders.map(po => `<tr><td>${po.id}</td><td>${esc(po.supplier || '')}</td><td>${rs(po.total)}</td>
      <td>${esc(po.status)}</td>
      <td>${po.status === 'ordered' && user.role === 'admin' ? `<button class="btn small" data-receive="${po.id}">Receive stock</button>` : ''}</td></tr>`).join('')
      || '<tr><td class="muted">No purchase orders yet</td></tr>');
  document.querySelectorAll('[data-receive]').forEach(btn => btn.addEventListener('click', async () => {
    await api('POST', `/api/purchase-orders/${btn.dataset.receive}/receive`);
    loadInventory(); loadProducts();
  }));
}
$('invSearch').addEventListener('input', e => loadInventory(e.target.value));

function adjustStock(btn) {
  openModal(`<h2>Adjust stock — ${esc(btn.dataset.name)}</h2>
    <label>Change (+ add, − remove)<input id="adjDelta" type="number" value="10"></label>
    <label>Expiry date (for added stock)<input id="adjExpiry" type="date"></label>
    <label>Reason<input id="adjReason" placeholder="e.g. supplier delivery / damage"></label>
    <button class="btn primary big" id="adjSave">Save</button>`);
  $('adjSave').addEventListener('click', async () => {
    await api('POST', `/api/products/${btn.dataset.adjust}/adjust-stock`, {
      delta: Number($('adjDelta').value), expiryDate: $('adjExpiry').value, reason: $('adjReason').value,
    });
    closeModal(); loadInventory(); loadProducts();
  });
}
$('addProductBtn').addEventListener('click', async () => {
  const { categories } = await api('GET', '/api/categories');
  openModal(`<h2>Add product</h2>
    <label>Name<input id="npName"></label>
    <label>SKU<input id="npSku" placeholder="auto if empty"></label>
    <label>Barcode<input id="npBarcode"></label>
    <label>Category<select id="npCat">${categories.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select></label>
    <label>Price (Rs)<input id="npPrice" type="number"></label>
    <label>Cost price (Rs)<input id="npCost" type="number"></label>
    <label>Opening stock<input id="npStock" type="number" value="0"></label>
    <label>Expiry date<input id="npExpiry" type="date"></label>
    <button class="btn primary big" id="npSave">Add product</button><p class="error" id="npErr"></p>`);
  $('npSave').addEventListener('click', async () => {
    try {
      await api('POST', '/api/products', {
        name: $('npName').value, sku: $('npSku').value, barcode: $('npBarcode').value,
        categoryId: Number($('npCat').value), price: Number($('npPrice').value),
        costPrice: Number($('npCost').value), stock: Number($('npStock').value), expiryDate: $('npExpiry').value,
      });
      closeModal(); loadInventory(); loadProducts();
    } catch (e) { $('npErr').textContent = e.message; }
  });
});
$('poBtn').addEventListener('click', async () => {
  const [{ suppliers }, { products: all }] = await Promise.all([api('GET', '/api/suppliers'), api('GET', '/api/products')]);
  openModal(`<h2>New purchase order</h2>
    <label>Supplier<select id="poSupplier">${suppliers.map(s => `<option value="${s.id}">${esc(s.name)} (${esc(s.city || '')})</option>`).join('')}</select></label>
    <label>Product<select id="poProduct">${all.map(p => `<option value="${p.id}">${esc(p.name)}</option>`).join('')}</select></label>
    <label>Quantity<input id="poQty" type="number" value="20"></label>
    <label>Cost price each (Rs)<input id="poCost" type="number"></label>
    <label>Expiry date<input id="poExpiry" type="date"></label>
    <button class="btn primary big" id="poSave">Create PO</button><p class="error" id="poErr"></p>`);
  $('poSave').addEventListener('click', async () => {
    try {
      await api('POST', '/api/purchase-orders', {
        supplierId: Number($('poSupplier').value),
        items: [{ productId: Number($('poProduct').value), qty: Number($('poQty').value),
                  costPrice: Number($('poCost').value), expiryDate: $('poExpiry').value }],
      });
      closeModal(); loadInventory();
    } catch (e) { $('poErr').textContent = e.message; }
  });
});

/* ---------- customers ---------- */
async function loadCustomers() {
  const { customers: list } = await api('GET', '/api/customers');
  $('custTable').innerHTML = `<tr><th>Name</th><th>Phone</th><th>Udhaar balance</th><th>Loyalty points</th><th></th></tr>` +
    list.map(c => `<tr><td><strong>${esc(c.name)}</strong><div class="muted small">${esc(c.address || '')}</div></td>
      <td>${esc(c.phone)}</td><td>${c.udhaar_balance > 0 ? '<strong style="color:var(--gold)">' + rs(c.udhaar_balance) + '</strong>' : rs(0)}</td>
      <td>${c.loyalty_points}</td>
      <td>${c.udhaar_balance > 0 ? `<button class="btn small" data-pay="${c.id}" data-name="${esc(c.name)}">Receive payment</button>` : ''}
          <button class="btn small" data-history="${c.id}" data-name="${esc(c.name)}">History</button></td></tr>`).join('');
  document.querySelectorAll('[data-pay]').forEach(btn => btn.addEventListener('click', () => {
    openModal(`<h2>Udhaar payment — ${esc(btn.dataset.name)}</h2>
      <label>Amount received (Rs)<input id="upAmount" type="number"></label>
      <button class="btn primary big" id="upSave">Record payment</button>`);
    $('upSave').addEventListener('click', async () => {
      await api('POST', `/api/customers/${btn.dataset.pay}/udhaar-pay`, { amount: Number($('upAmount').value) });
      closeModal(); loadCustomers();
    });
  }));
  document.querySelectorAll('[data-history]').forEach(btn => btn.addEventListener('click', async () => {
    const { sales, ledger } = await api('GET', `/api/customers/${btn.dataset.history}/history`);
    openModal(`<h2>${esc(btn.dataset.name)}</h2>
      <h3>Purchases</h3>${sales.map(s => `<div class="list-row"><span>${esc(s.invoice_no)} • ${esc(s.created_at)}</span><strong>${rs(s.total)}</strong></div>`).join('') || '<p class="muted">None</p>'}
      <h3>Udhaar ledger</h3>${ledger.map(l => `<div class="list-row"><span>${esc(l.note || '')} • ${esc(l.created_at)}</span><strong>${rs(l.amount)}</strong></div>`).join('') || '<p class="muted">None</p>'}`);
  }));
}
$('addCustomerBtn').addEventListener('click', () => {
  openModal(`<h2>Add customer</h2>
    <label>Name<input id="ncName"></label><label>Phone<input id="ncPhone"></label>
    <label>Address<input id="ncAddress"></label>
    <button class="btn primary big" id="ncSave">Add customer</button><p class="error" id="ncErr"></p>`);
  $('ncSave').addEventListener('click', async () => {
    try {
      await api('POST', '/api/customers', { name: $('ncName').value, phone: $('ncPhone').value, address: $('ncAddress').value });
      closeModal(); loadCustomers();
    } catch (e) { $('ncErr').textContent = e.message; }
  });
});

/* ---------- AI insights ---------- */
async function loadAI() {
  const d = await api('GET', '/api/ai/insights');
  $('aiNote').textContent = d.note;
  $('aiAlerts').innerHTML = d.alerts.map(a => a.type === 'reorder'
    ? `<div class="alert-row">📉 <strong>${esc(a.product)}</strong> — stock ${a.stock}, reorder point ${a.reorderPoint}, ~${a.daysOfCover} days of cover left</div>`
    : `<div class="alert-row">⏳ <strong>${esc(a.product)}</strong> — ${a.qty} units expire ${esc(a.expiryDate)} (sell these first, FEFO is automatic)</div>`
  ).join('') || '<p class="muted">No urgent alerts. Shop is healthy.</p>';
  $('aiAssoc').innerHTML = d.associations.map(a =>
    `<div class="list-row"><span>${esc(a.a)} + ${esc(a.b)}</span><strong>${a.together}× together</strong></div>`).join('')
    || '<p class="muted">Not enough basket data yet.</p>';
  $('aiDead').innerHTML = d.deadStock.map(p =>
    `<div class="list-row"><span>${esc(p.name)} × ${p.stock}${p.daysSinceLastSale === null ? ' (never sold)' : ' (' + p.daysSinceLastSale + 'd)'}</span><strong>${rs(p.stuckCapital)} stuck</strong></div>`).join('')
    || '<p class="muted">No dead stock. Capital is moving.</p>';
  $('aiAnomalies').innerHTML = d.anomalies.map(a =>
    `<div class="list-row"><span>${esc(a.invoice_no)} — discount ${rs(a.discount)} on ${rs(a.total)}</span><strong>z=${a.zScore}</strong></div>`).join('')
    || '<p class="muted">No unusual discounts detected.</p>';
  $('forecastTable').innerHTML = `<tr><th>Product</th><th>Stock</th><th>Forecast/day</th><th>Trend</th><th>Next 7 days</th><th>Reorder point</th><th>Suggested order (EOQ)</th><th>Status</th></tr>` +
    d.forecasts.map(f => `<tr><td><strong>${esc(f.name)}</strong></td><td>${f.stock} ${esc(f.unit)}</td>
      <td>${f.dailyForecast}</td><td>${f.trendPerDay > 0 ? '📈 +' : f.trendPerDay < 0 ? '📉 ' : ''}${f.trendPerDay}</td>
      <td>${f.next7Days}</td><td>${f.reorderPoint}</td><td>${f.suggestedOrderQty}</td>
      <td>${f.needsReorder ? '<span class="badge low">REORDER</span>' : '<span class="badge a">OK</span>'}</td></tr>`).join('');
  $('abcTable').innerHTML = `<tr><th>Class</th><th>Product</th><th>Revenue (30d)</th><th>Share</th><th>Qty sold</th></tr>` +
    d.abc.map(p => `<tr><td><span class="badge ${p.abcClass.toLowerCase()}">${p.abcClass}</span></td>
      <td><strong>${esc(p.name)}</strong></td><td>${rs(p.revenue)}</td><td>${p.revenueShare}%</td><td>${p.qty}</td></tr>`).join('');
}

/* ---------- sales & audit ---------- */
async function loadSales() {
  const { sales } = await api('GET', '/api/sales/recent');
  $('salesTable').innerHTML = `<tr><th>Invoice</th><th>When</th><th>Cashier</th><th>Customer</th><th>Total</th><th>Profit</th><th>Status</th><th></th></tr>` +
    sales.map(s => `<tr><td>${esc(s.invoice_no)}</td><td class="muted">${esc(s.created_at)}</td>
      <td>${esc(s.cashier || '')}</td><td>${esc(s.customer || 'Walk-in')}</td>
      <td><strong>${rs(s.total)}</strong></td><td>${rs(s.profit)}</td><td>${esc(s.status)}</td>
      <td>${s.status === 'completed' && user.role === 'admin' ? `<button class="btn small" data-refund="${s.id}">Refund</button>` : ''}</td></tr>`).join('');
  document.querySelectorAll('[data-refund]').forEach(btn => btn.addEventListener('click', async () => {
    if (!confirm('Refund this sale? Stock will be restored.')) return;
    await api('POST', `/api/sales/${btn.dataset.refund}/refund`);
    loadSales(); loadProducts();
  }));
}
async function loadAudit() {
  const { audit } = await api('GET', '/api/audit');
  $('auditTable').innerHTML = `<tr><th>When</th><th>User</th><th>Action</th><th>Detail</th></tr>` +
    audit.map(a => `<tr><td class="muted">${esc(a.created_at)}</td><td>${esc(a.username || '—')}</td>
      <td><strong>${esc(a.action)}</strong></td><td>${esc(a.detail || '')}</td></tr>`).join('');
}

/* ---------- modal ---------- */
function openModal(html) { $('modalCard').innerHTML = html + '<button class="btn ghost" id="modalClose" style="margin-top:12px">Close</button>'; $('modal').classList.remove('hidden'); $('modalClose').addEventListener('click', closeModal); }
function closeModal() { $('modal').classList.add('hidden'); }
$('modal').addEventListener('click', e => { if (e.target === $('modal')) closeModal(); });

if (token && user) enterApp().catch(() => { localStorage.clear(); });
