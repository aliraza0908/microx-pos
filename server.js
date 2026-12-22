'use strict';
/**
 * Micro X Smart POS — zero-dependency Node.js server.
 * Built-in http + node:sqlite only: `node server.js` and it runs.
 * Security: scrypt password hashing, expiring sessions, rate limiting,
 * parameterized SQL everywhere, strict input validation, security headers.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const algo = require('./lib/algorithms');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.POS_DB || path.join(__dirname, 'pos.db');
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');

/* ---------------- schema ---------------- */
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, username TEXT UNIQUE, name TEXT, role TEXT CHECK(role IN('admin','cashier')), pass_hash TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT UNIQUE);
CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY, name TEXT, phone TEXT, city TEXT);
CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, name TEXT, sku TEXT UNIQUE, barcode TEXT UNIQUE, category_id INTEGER, price REAL, cost_price REAL, stock REAL DEFAULT 0, unit TEXT DEFAULT 'pcs', reorder_level REAL DEFAULT 10, supplier_id INTEGER, active INTEGER DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS batches(id INTEGER PRIMARY KEY, product_id INTEGER, qty REAL, cost_price REAL, expiry_date TEXT, received_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY, name TEXT, phone TEXT UNIQUE, address TEXT, udhaar_balance REAL DEFAULT 0, loyalty_points INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sales(id INTEGER PRIMARY KEY, invoice_no TEXT UNIQUE, cashier_id INTEGER, customer_id INTEGER, subtotal REAL, discount REAL, tax REAL, total REAL, profit REAL, status TEXT DEFAULT 'completed', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sale_items(id INTEGER PRIMARY KEY, sale_id INTEGER, product_id INTEGER, name TEXT, qty REAL, price REAL, cost_price REAL);
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY, sale_id INTEGER, method TEXT, amount REAL);
CREATE TABLE IF NOT EXISTS held_sales(id INTEGER PRIMARY KEY, label TEXT, cart_json TEXT, cashier_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS purchase_orders(id INTEGER PRIMARY KEY, supplier_id INTEGER, status TEXT DEFAULT 'ordered', total REAL DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP, received_at TEXT);
CREATE TABLE IF NOT EXISTS po_items(id INTEGER PRIMARY KEY, po_id INTEGER, product_id INTEGER, qty REAL, cost_price REAL, expiry_date TEXT);
CREATE TABLE IF NOT EXISTS udhaar_ledger(id INTEGER PRIMARY KEY, customer_id INTEGER, sale_id INTEGER, amount REAL, note TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT, detail TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(barcode);
CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);
CREATE INDEX IF NOT EXISTS idx_sale_items_product ON sale_items(product_id);
`);

/* ---------------- auth helpers ---------------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(':');
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}
function audit(userId, action, detail) {
  db.prepare('INSERT INTO audit_log(user_id,action,detail) VALUES(?,?,?)').run(userId || null, action, String(detail || '').slice(0, 500));
}

/* ---------------- seed ---------------- */
function seed() {
  if (db.prepare('SELECT COUNT(*) c FROM users').get().c > 0) return;
  const insUser = db.prepare('INSERT INTO users(username,name,role,pass_hash) VALUES(?,?,?,?)');
  insUser.run('admin', 'Ali Raza (Owner)', 'admin', hashPassword('admin123'));
  insUser.run('cashier', 'Counter Cashier', 'cashier', hashPassword('cashier123'));

  const cats = ['Grocery', 'Dairy & Eggs', 'Beverages', 'Snacks', 'Household', 'Personal Care'];
  const insCat = db.prepare('INSERT INTO categories(name) VALUES(?)');
  cats.forEach(c => insCat.run(c));
  const catId = n => db.prepare('SELECT id FROM categories WHERE name=?').get(n).id;

  const sup = db.prepare('INSERT INTO suppliers(name,phone,city) VALUES(?,?,?)');
  const s1 = sup.run('Punjab Wholesale Traders', '0300-1234567', 'Lahore').lastInsertRowid;
  const s2 = sup.run('Sahiwal Distributors', '0321-7654321', 'Sahiwal').lastInsertRowid;

  // name, sku, category, price, cost, stock, unit, reorder, expiryDaysFromNow
  const products = [
    ['Atta 10kg (Chakki)', 'ATTA10', 'Grocery', 1450, 1280, 40, 'bag', 10, 90],
    ['Basmati Rice 5kg', 'RICE5', 'Grocery', 1850, 1600, 35, 'bag', 8, 180],
    ['Sugar 1kg', 'SUG1', 'Grocery', 175, 152, 120, 'kg', 30, 365],
    ['Daal Chana 1kg', 'DAALC', 'Grocery', 380, 320, 45, 'kg', 12, 240],
    ['Cooking Oil 5L', 'OIL5', 'Grocery', 2650, 2380, 28, 'bottle', 8, 300],
    ['Desi Ghee 1kg', 'GHEE1', 'Grocery', 2950, 2650, 18, 'tin', 6, 240],
    ['Tea 950g (Tapal)', 'TEA950', 'Grocery', 1580, 1390, 32, 'pack', 10, 365],
    ['Salt 800g', 'SALT', 'Grocery', 60, 42, 90, 'pack', 25, 720],
    ['Milk 1L (Olpers)', 'MILK1', 'Dairy & Eggs', 290, 255, 60, 'pack', 20, 12],
    ['Yogurt 400g', 'YOG400', 'Dairy & Eggs', 160, 128, 25, 'cup', 10, 5],
    ['Eggs 12 pcs', 'EGG12', 'Dairy & Eggs', 420, 360, 30, 'dozen', 10, 14],
    ['Butter 100g', 'BUT100', 'Dairy & Eggs', 340, 295, 22, 'pack', 8, 45],
    ['Coca-Cola 1.5L', 'COKE15', 'Beverages', 220, 185, 72, 'bottle', 24, 120],
    ['Sprite 1.5L', 'SPR15', 'Beverages', 220, 185, 48, 'bottle', 24, 120],
    ['Mineral Water 1.5L', 'WAT15', 'Beverages', 110, 82, 96, 'bottle', 30, 365],
    ['Rooh Afza 800ml', 'ROOH', 'Beverages', 520, 445, 20, 'bottle', 8, 540],
    ['Lays Chips (Large)', 'LAYS', 'Snacks', 120, 96, 80, 'pack', 30, 60],
    ['Biscuits Family Pack', 'BISC', 'Snacks', 250, 205, 55, 'pack', 20, 90],
    ['Chocolates Box', 'CHOC', 'Snacks', 850, 690, 15, 'box', 6, 150],
    ['Peanuts 500g', 'PEANUT', 'Snacks', 480, 390, 26, 'pack', 10, 120],
    ['Surf Excel 1kg', 'SURF1', 'Household', 780, 665, 38, 'pack', 12, 720],
    ['Dish Wash Bar', 'DISH', 'Household', 90, 64, 110, 'pcs', 40, 720],
    ['Tissue Box', 'TISSUE', 'Household', 320, 255, 44, 'box', 15, 720],
    ['Floor Cleaner 1L', 'FLOOR', 'Household', 450, 360, 24, 'bottle', 8, 540],
    ['Shampoo 360ml', 'SHAMP', 'Personal Care', 890, 730, 28, 'bottle', 10, 720],
    ['Soap Bar', 'SOAP', 'Personal Care', 150, 112, 130, 'pcs', 40, 720],
    ['Toothpaste 150g', 'TOOTH', 'Personal Care', 380, 305, 52, 'tube', 18, 720],
    ['Hand Wash 250ml', 'HANDW', 'Personal Care', 420, 335, 30, 'bottle', 10, 540],
    ['Old Stock Jam 450g', 'JAMOLD', 'Grocery', 540, 430, 14, 'jar', 5, 20],
    ['Imported Pasta 500g', 'PASTA', 'Grocery', 620, 490, 9, 'pack', 5, 300],
  ];
  const insP = db.prepare('INSERT INTO products(name,sku,barcode,category_id,price,cost_price,stock,unit,reorder_level,supplier_id) VALUES(?,?,?,?,?,?,?,?,?,?)');
  const insB = db.prepare('INSERT INTO batches(product_id,qty,cost_price,expiry_date) VALUES(?,?,?,?)');
  const productIds = [];
  products.forEach((p, i) => {
    const barcode = '896400' + String(100000 + i * 137).slice(0, 6);
    const id = insP.run(p[0], p[1], barcode, catId(p[2]), p[3], p[4], p[5], p[6], p[7], i % 2 ? s1 : s2).lastInsertRowid;
    productIds.push({ id, ...Object.fromEntries(['name','sku','cat','price','cost','stock','unit','reorder','expiry'].map((k, j) => [k, p[j]])) });
    const expiry = new Date(Date.now() + p[8] * 86400000).toISOString().slice(0, 10);
    insB.run(id, p[5], p[4], expiry);
  });

  const insC = db.prepare('INSERT INTO customers(name,phone,address,udhaar_balance,loyalty_points) VALUES(?,?,?,?,?)');
  [['Muhammad Ahmed', '0301-1112233', 'Gulshan Ali Housing Scheme', 2450, 180],
   ['Fatima Bibi', '0322-4445566', 'Farid Town', 0, 95],
   ['Haji Muhammad Ramzan', '0333-7778899', 'Main Bazaar', 8700, 420],
   ['Usman Ghani', '0345-9990011', 'Model Town', 1200, 60],
  ].forEach(c => insC.run(...c));

  // 14 days of realistic sales history so forecasts/ABC/associations work on day one.
  const insSale = db.prepare('INSERT INTO sales(invoice_no,cashier_id,customer_id,subtotal,discount,tax,total,profit,created_at) VALUES(?,?,?,?,?,?,?,?,?)');
  const insItem = db.prepare('INSERT INTO sale_items(sale_id,product_id,name,qty,price,cost_price) VALUES(?,?,?,?,?,?)');
  const insPay = db.prepare('INSERT INTO payments(sale_id,method,amount) VALUES(?,?,?)');
  const popular = productIds.slice(0, 18);
  let invoice = 1000;
  let rngState = 42;
  const rand = () => { rngState = (rngState * 1103515245 + 12345) % 2147483648; return rngState / 2147483648; };
  for (let day = 14; day >= 1; day--) {
    const salesToday = 14 + Math.floor(rand() * 12);
    for (let s = 0; s < salesToday; s++) {
      const itemCount = 1 + Math.floor(rand() * 4);
      const chosen = new Map();
      for (let k = 0; k < itemCount; k++) {
        const p = popular[Math.floor(rand() * popular.length)];
        chosen.set(p.id, (chosen.get(p.id) || 0) + 1 + Math.floor(rand() * 2));
      }
      // tea + sugar + milk travel together (association signal)
      if (rand() < 0.35) { chosen.set(productIds[6].id, 1); chosen.set(productIds[2].id, 2); chosen.set(productIds[8].id, 1); }
      let subtotal = 0, profit = 0;
      const lines = [...chosen.entries()].map(([pid, qty]) => {
        const p = productIds.find(x => x.id === pid);
        subtotal += p.price * qty; profit += (p.price - p.cost) * qty;
        return { p, qty };
      });
      const when = new Date(Date.now() - day * 86400000 + (9 + rand() * 12) * 3600000);
      const saleId = insSale.run('INV-' + (++invoice), 2, null, subtotal, 0, 0, subtotal, profit,
        when.toISOString().replace('T', ' ').slice(0, 19)).lastInsertRowid;
      lines.forEach(({ p, qty }) => insItem.run(saleId, p.id, p.name, qty, p.price, p.cost));
      insPay.run(saleId, ['cash', 'cash', 'card', 'jazzcash', 'easypaisa'][Math.floor(rand() * 5)], subtotal);
    }
  }
  audit(1, 'seed', 'Demo data seeded: users, 30 products, customers, 14 days sales history');
}
seed();

/* ---------------- http plumbing ---------------- */
const rateBuckets = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const bucket = (rateBuckets.get(ip) || []).filter(t => now - t < 60000);
  bucket.push(now);
  rateBuckets.set(ip, bucket);
  return bucket.length > 600; // generous for many cashiers behind one shop IP, still stops abuse
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 1e6) reject(new Error('body too large')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('invalid JSON')); } });
    req.on('error', reject);
  });
}
const num = (v, fallback = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fallback; };
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);

function authUser(req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const row = db.prepare('SELECT u.id,u.username,u.name,u.role,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(token);
  if (!row || row.expires_at < Date.now()) return null;
  return row;
}

/* product cache with barcode binary-search index */
let productCache = null;
function products() {
  if (!productCache) {
    productCache = db.prepare(`SELECT p.*, c.name category FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE p.active=1 ORDER BY p.name`).all();
  }
  return productCache;
}
const invalidateCache = () => { productCache = null; };

function dailySalesFor(productId, days = 14) {
  const rows = db.prepare(`
    SELECT date(s.created_at) d, SUM(si.qty) qty FROM sale_items si JOIN sales s ON s.id=si.sale_id
    WHERE si.product_id=? AND s.status='completed' AND s.created_at >= datetime('now', ?)
    GROUP BY d`).all(productId, `-${days} days`);
  const byDay = new Map(rows.map(r => [r.d, r.qty]));
  const out = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    out.push(byDay.get(d) || 0);
  }
  return out;
}

/* ---------------- API ---------------- */
const routes = [];
const route = (method, pattern, handler, opts = {}) => routes.push({ method, pattern, handler, ...opts });

route('GET', /^\/api\/health$/, (req, res) => sendJson(res, 200, {
  status: 'ok', service: 'Micro X Smart POS', uptimeSeconds: Math.round(process.uptime()),
  products: products().length, time: new Date().toISOString(),
}), { public: true });

route('POST', /^\/api\/login$/, async (req, res) => {
  const { username, password } = await readBody(req);
  const user = db.prepare('SELECT * FROM users WHERE username=?').get(str(username, 50));
  if (!user || !verifyPassword(String(password || ''), user.pass_hash)) {
    audit(null, 'login_failed', username);
    return sendJson(res, 401, { error: 'Invalid username or password' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions(token,user_id,expires_at) VALUES(?,?,?)')
    .run(token, user.id, Date.now() + 12 * 3600000);
  audit(user.id, 'login', user.username);
  sendJson(res, 200, { token, user: { id: user.id, username: user.username, name: user.name, role: user.role } });
}, { public: true });

route('POST', /^\/api\/logout$/, (req, res, user) => {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  db.prepare('DELETE FROM sessions WHERE token=?').run(token);
  audit(user.id, 'logout', user.username);
  sendJson(res, 200, { ok: true });
});

route('GET', /^\/api\/products$/, (req, res, user, url) => {
  const q = url.searchParams.get('q') || '';
  const all = products();
  const result = q ? algo.rankedSearch(q, all, ['name', 'sku', 'barcode', 'category']) : all;
  sendJson(res, 200, { products: result });
});

route('GET', /^\/api\/products\/barcode\/(.+)$/, (req, res, user, url, m) => {
  const code = decodeURIComponent(m[1]);
  const sorted = [...products()].sort((a, b) => String(a.barcode).localeCompare(String(b.barcode)));
  const found = algo.binarySearch(sorted, code, p => String(p.barcode))
    || products().find(p => p.sku.toLowerCase() === code.toLowerCase());
  if (!found) return sendJson(res, 404, { error: 'Product not found for barcode/SKU ' + code });
  sendJson(res, 200, { product: found });
});

route('POST', /^\/api\/products$/, async (req, res, user) => {
  if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin only' });
  const b = await readBody(req);
  if (!str(b.name) || num(b.price) <= 0) return sendJson(res, 400, { error: 'Name and positive price required' });
  const sku = str(b.sku, 40) || 'SKU' + Date.now();
  const id = db.prepare('INSERT INTO products(name,sku,barcode,category_id,price,cost_price,stock,unit,reorder_level) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(str(b.name), sku, str(b.barcode, 40) || null, b.categoryId || null, num(b.price), num(b.costPrice),
      num(b.stock), str(b.unit, 20) || 'pcs', num(b.reorderLevel, 10)).lastInsertRowid;
  if (num(b.stock) > 0) db.prepare('INSERT INTO batches(product_id,qty,cost_price,expiry_date) VALUES(?,?,?,?)')
    .run(id, num(b.stock), num(b.costPrice), str(b.expiryDate, 10) || null);
  invalidateCache();
  audit(user.id, 'product_create', b.name);
  sendJson(res, 201, { id });
});

route('POST', /^\/api\/products\/(\d+)\/adjust-stock$/, async (req, res, user, url, m) => {
  if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin only' });
  const b = await readBody(req);
  const delta = num(b.delta);
  const product = db.prepare('SELECT * FROM products WHERE id=?').get(Number(m[1]));
  if (!product) return sendJson(res, 404, { error: 'Product not found' });
  db.exec('BEGIN');
  try {
    if (delta > 0) {
      db.prepare('INSERT INTO batches(product_id,qty,cost_price,expiry_date) VALUES(?,?,?,?)')
        .run(product.id, delta, num(b.costPrice, product.cost_price), str(b.expiryDate, 10) || null);
    } else if (delta < 0) {
      const batches = db.prepare('SELECT * FROM batches WHERE product_id=? AND qty>0').all(product.id);
      const plan = algo.fefoAllocate(batches, -delta);
      if (!plan) throw new Error('Insufficient stock');
      plan.forEach(p => db.prepare('UPDATE batches SET qty=qty-? WHERE id=?').run(p.take, p.batchId));
    }
    db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(delta, product.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); return sendJson(res, 400, { error: e.message }); }
  invalidateCache();
  audit(user.id, 'stock_adjust', `${product.name} ${delta > 0 ? '+' : ''}${delta} ${str(b.reason)}`);
  sendJson(res, 200, { ok: true });
});

route('GET', /^\/api\/categories$/, (req, res) =>
  sendJson(res, 200, { categories: db.prepare('SELECT * FROM categories ORDER BY name').all() }));

route('GET', /^\/api\/customers$/, (req, res, user, url) => {
  const q = url.searchParams.get('q') || '';
  const all = db.prepare('SELECT * FROM customers ORDER BY name').all();
  sendJson(res, 200, { customers: q ? algo.rankedSearch(q, all, ['name', 'phone']) : all });
});

route('POST', /^\/api\/customers$/, async (req, res, user) => {
  const b = await readBody(req);
  if (!str(b.name) || !str(b.phone)) return sendJson(res, 400, { error: 'Name and phone required' });
  try {
    const id = db.prepare('INSERT INTO customers(name,phone,address) VALUES(?,?,?)')
      .run(str(b.name), str(b.phone, 30), str(b.address)).lastInsertRowid;
    audit(user.id, 'customer_create', b.name);
    sendJson(res, 201, { id });
  } catch { sendJson(res, 409, { error: 'Phone already exists' }); }
});

route('POST', /^\/api\/customers\/(\d+)\/udhaar-pay$/, async (req, res, user, url, m) => {
  const b = await readBody(req);
  const amount = num(b.amount);
  if (amount <= 0) return sendJson(res, 400, { error: 'Positive amount required' });
  const customer = db.prepare('SELECT * FROM customers WHERE id=?').get(Number(m[1]));
  if (!customer) return sendJson(res, 404, { error: 'Customer not found' });
  db.exec('BEGIN');
  db.prepare('UPDATE customers SET udhaar_balance=MAX(0, udhaar_balance-?) WHERE id=?').run(amount, customer.id);
  db.prepare('INSERT INTO udhaar_ledger(customer_id,amount,note) VALUES(?,?,?)').run(customer.id, -amount, 'Payment received');
  db.exec('COMMIT');
  audit(user.id, 'udhaar_payment', `${customer.name} paid ${amount}`);
  sendJson(res, 200, { ok: true });
});

route('GET', /^\/api\/customers\/(\d+)\/history$/, (req, res, user, url, m) => {
  const sales = db.prepare('SELECT * FROM sales WHERE customer_id=? ORDER BY id DESC LIMIT 30').all(Number(m[1]));
  const ledger = db.prepare('SELECT * FROM udhaar_ledger WHERE customer_id=? ORDER BY id DESC LIMIT 30').all(Number(m[1]));
  sendJson(res, 200, { sales, ledger });
});

/* checkout — the heart. One transaction: stock FEFO, sale, payments, udhaar, loyalty. */
route('POST', /^\/api\/sales$/, async (req, res, user) => {
  const b = await readBody(req);
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return sendJson(res, 400, { error: 'Cart is empty' });
  const payments = Array.isArray(b.payments) ? b.payments : [];
  const validMethods = ['cash', 'card', 'jazzcash', 'easypaisa', 'udhaar'];
  for (const p of payments) {
    if (!validMethods.includes(p.method) || num(p.amount) < 0) return sendJson(res, 400, { error: 'Invalid payment' });
  }
  const lines = [];
  for (const item of items) {
    const product = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(num(item.productId));
    if (!product) return sendJson(res, 400, { error: 'Unknown product in cart' });
    const qty = num(item.qty);
    if (qty <= 0) return sendJson(res, 400, { error: 'Invalid quantity' });
    lines.push({ product, qty, price: num(item.price, product.price) });
  }
  const totals = algo.cartTotals(lines.map(l => ({ price: l.price, qty: l.qty })),
    { discountPct: num(b.discountPct), discountFlat: num(b.discountFlat), taxPct: num(b.taxPct) });
  const paid = algo.round2(payments.reduce((a, p) => a + num(p.amount), 0));
  const udhaarAmount = algo.round2(payments.filter(p => p.method === 'udhaar').reduce((a, p) => a + num(p.amount), 0));
  if (paid + 0.001 < totals.total) return sendJson(res, 400, { error: `Paid ${paid} is less than total ${totals.total}` });
  if (udhaarAmount > 0 && !b.customerId) return sendJson(res, 400, { error: 'Udhaar needs a customer' });

  const profit = algo.round2(lines.reduce((a, l) => a + (l.price - l.product.cost_price) * l.qty, 0) - totals.discount);
  const invoiceNo = 'INV-' + Date.now().toString(36).toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  let saleId;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const line of lines) {
      const batches = db.prepare('SELECT * FROM batches WHERE product_id=? AND qty>0').all(line.product.id);
      const plan = algo.fefoAllocate(batches, line.qty);
      if (!plan) throw new Error(`Insufficient stock for ${line.product.name} (have ${line.product.stock})`);
      plan.forEach(p => db.prepare('UPDATE batches SET qty=qty-? WHERE id=?').run(p.take, p.batchId));
      db.prepare('UPDATE products SET stock=stock-? WHERE id=?').run(line.qty, line.product.id);
    }
    saleId = db.prepare('INSERT INTO sales(invoice_no,cashier_id,customer_id,subtotal,discount,tax,total,profit) VALUES(?,?,?,?,?,?,?,?)')
      .run(invoiceNo, user.id, b.customerId || null, totals.subtotal, totals.discount, totals.tax, totals.total, profit).lastInsertRowid;
    const insItem = db.prepare('INSERT INTO sale_items(sale_id,product_id,name,qty,price,cost_price) VALUES(?,?,?,?,?,?)');
    lines.forEach(l => insItem.run(saleId, l.product.id, l.product.name, l.qty, l.price, l.product.cost_price));
    const insPay = db.prepare('INSERT INTO payments(sale_id,method,amount) VALUES(?,?,?)');
    payments.filter(p => num(p.amount) > 0).forEach(p => insPay.run(saleId, p.method, num(p.amount)));
    if (b.customerId) {
      const points = Math.floor(totals.total / 100);
      db.prepare('UPDATE customers SET loyalty_points=loyalty_points+?, udhaar_balance=udhaar_balance+? WHERE id=?')
        .run(points, udhaarAmount, b.customerId);
      if (udhaarAmount > 0) db.prepare('INSERT INTO udhaar_ledger(customer_id,sale_id,amount,note) VALUES(?,?,?,?)')
        .run(b.customerId, saleId, udhaarAmount, 'Udhaar on ' + invoiceNo);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    return sendJson(res, 400, { error: e.message });
  }
  invalidateCache();
  audit(user.id, 'sale', `${invoiceNo} total ${totals.total}`);
  sendJson(res, 201, { saleId, invoiceNo, ...totals, paid, change: algo.round2(paid - totals.total) });
});

route('POST', /^\/api\/sales\/(\d+)\/refund$/, async (req, res, user, url, m) => {
  if (user.role !== 'admin') return sendJson(res, 403, { error: 'Refund needs admin' });
  const sale = db.prepare('SELECT * FROM sales WHERE id=?').get(Number(m[1]));
  if (!sale || sale.status !== 'completed') return sendJson(res, 400, { error: 'Sale not refundable' });
  const items = db.prepare('SELECT * FROM sale_items WHERE sale_id=?').all(sale.id);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of items) {
      db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(item.qty, item.product_id);
      db.prepare('INSERT INTO batches(product_id,qty,cost_price,expiry_date) VALUES(?,?,?,NULL)')
        .run(item.product_id, item.qty, item.cost_price);
    }
    db.prepare("UPDATE sales SET status='refunded' WHERE id=?").run(sale.id);
    if (sale.customer_id) {
      const udhaar = db.prepare("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE sale_id=? AND method='udhaar'").get(sale.id).s;
      if (udhaar > 0) {
        db.prepare('UPDATE customers SET udhaar_balance=MAX(0,udhaar_balance-?) WHERE id=?').run(udhaar, sale.customer_id);
        db.prepare('INSERT INTO udhaar_ledger(customer_id,sale_id,amount,note) VALUES(?,?,?,?)')
          .run(sale.customer_id, sale.id, -udhaar, 'Refund ' + sale.invoice_no);
      }
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); return sendJson(res, 400, { error: e.message }); }
  invalidateCache();
  audit(user.id, 'refund', sale.invoice_no);
  sendJson(res, 200, { ok: true });
});

route('GET', /^\/api\/sales\/recent$/, (req, res) => {
  const sales = db.prepare(`SELECT s.*, u.name cashier, c.name customer FROM sales s
    LEFT JOIN users u ON u.id=s.cashier_id LEFT JOIN customers c ON c.id=s.customer_id
    ORDER BY s.id DESC LIMIT 40`).all();
  sendJson(res, 200, { sales });
});

route('POST', /^\/api\/held-sales$/, async (req, res, user) => {
  const b = await readBody(req);
  const id = db.prepare('INSERT INTO held_sales(label,cart_json,cashier_id) VALUES(?,?,?)')
    .run(str(b.label) || 'Held sale', JSON.stringify(b.cart || []), user.id).lastInsertRowid;
  sendJson(res, 201, { id });
});
route('GET', /^\/api\/held-sales$/, (req, res) =>
  sendJson(res, 200, { held: db.prepare('SELECT * FROM held_sales ORDER BY id DESC').all() }));
route('DELETE', /^\/api\/held-sales\/(\d+)$/, (req, res, user, url, m) => {
  db.prepare('DELETE FROM held_sales WHERE id=?').run(Number(m[1]));
  sendJson(res, 200, { ok: true });
});

route('GET', /^\/api\/suppliers$/, (req, res) =>
  sendJson(res, 200, { suppliers: db.prepare('SELECT * FROM suppliers ORDER BY name').all() }));
route('POST', /^\/api\/suppliers$/, async (req, res, user) => {
  if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin only' });
  const b = await readBody(req);
  const id = db.prepare('INSERT INTO suppliers(name,phone,city) VALUES(?,?,?)')
    .run(str(b.name), str(b.phone, 30), str(b.city, 60)).lastInsertRowid;
  sendJson(res, 201, { id });
});

route('POST', /^\/api\/purchase-orders$/, async (req, res, user) => {
  if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin only' });
  const b = await readBody(req);
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return sendJson(res, 400, { error: 'PO needs items' });
  const total = algo.round2(items.reduce((a, i) => a + num(i.qty) * num(i.costPrice), 0));
  const poId = db.prepare('INSERT INTO purchase_orders(supplier_id,total) VALUES(?,?)').run(b.supplierId || null, total).lastInsertRowid;
  const ins = db.prepare('INSERT INTO po_items(po_id,product_id,qty,cost_price,expiry_date) VALUES(?,?,?,?,?)');
  items.forEach(i => ins.run(poId, num(i.productId), num(i.qty), num(i.costPrice), str(i.expiryDate, 10) || null));
  audit(user.id, 'po_create', `PO #${poId} total ${total}`);
  sendJson(res, 201, { id: poId, total });
});

route('POST', /^\/api\/purchase-orders\/(\d+)\/receive$/, (req, res, user, url, m) => {
  if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin only' });
  const po = db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(Number(m[1]));
  if (!po || po.status !== 'ordered') return sendJson(res, 400, { error: 'PO not receivable' });
  const items = db.prepare('SELECT * FROM po_items WHERE po_id=?').all(po.id);
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of items) {
      db.prepare('INSERT INTO batches(product_id,qty,cost_price,expiry_date) VALUES(?,?,?,?)')
        .run(item.product_id, item.qty, item.cost_price, item.expiry_date);
      db.prepare('UPDATE products SET stock=stock+?, cost_price=? WHERE id=?').run(item.qty, item.cost_price, item.product_id);
    }
    db.prepare("UPDATE purchase_orders SET status='received', received_at=CURRENT_TIMESTAMP WHERE id=?").run(po.id);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); return sendJson(res, 400, { error: e.message }); }
  invalidateCache();
  audit(user.id, 'po_receive', `PO #${po.id}`);
  sendJson(res, 200, { ok: true });
});

route('GET', /^\/api\/purchase-orders$/, (req, res) => {
  const pos = db.prepare(`SELECT po.*, s.name supplier FROM purchase_orders po
    LEFT JOIN suppliers s ON s.id=po.supplier_id ORDER BY po.id DESC LIMIT 30`).all();
  sendJson(res, 200, { purchaseOrders: pos });
});

/* dashboard + reports */
route('GET', /^\/api\/dashboard$/, (req, res) => {
  const today = db.prepare(`SELECT COUNT(*) orders, COALESCE(SUM(total),0) revenue, COALESCE(SUM(profit),0) profit
    FROM sales WHERE status='completed' AND date(created_at,'localtime')=date('now','localtime')`).get();
  const hourly = db.prepare(`SELECT CAST(strftime('%H',created_at,'localtime') AS INTEGER) hour, SUM(total) revenue
    FROM sales WHERE status='completed' AND date(created_at,'localtime')=date('now','localtime') GROUP BY hour`).all();
  const paymentMix = db.prepare(`SELECT p.method, SUM(p.amount) amount FROM payments p JOIN sales s ON s.id=p.sale_id
    WHERE s.status='completed' AND date(s.created_at,'localtime')=date('now','localtime') GROUP BY p.method`).all();
  const topProducts = db.prepare(`SELECT si.name, SUM(si.qty) qty, SUM(si.qty*si.price) revenue
    FROM sale_items si JOIN sales s ON s.id=si.sale_id
    WHERE s.status='completed' AND s.created_at >= datetime('now','-7 days')
    GROUP BY si.product_id ORDER BY revenue DESC LIMIT 8`).all();
  const udhaarTotal = db.prepare('SELECT COALESCE(SUM(udhaar_balance),0) s FROM customers').get().s;
  const stockValue = db.prepare('SELECT COALESCE(SUM(stock*cost_price),0) s FROM products WHERE active=1').get().s;
  sendJson(res, 200, { today, hourly, paymentMix, topProducts, udhaarTotal, stockValue });
});

/* AI / smart layer */
route('GET', /^\/api\/ai\/insights$/, (req, res) => {
  const all = products();
  // alerts via priority queue: most urgent (lowest days-of-cover / nearest expiry) first
  const queue = new algo.PriorityQueue();
  const forecasts = [];
  for (const p of all) {
    const daily = dailySalesFor(p.id);
    const forecast = algo.demandForecast(daily);
    const rop = algo.reorderPoint(daily);
    const daysOfCover = forecast.dailyForecast > 0 ? p.stock / forecast.dailyForecast : 999;
    forecasts.push({
      id: p.id, name: p.name, stock: p.stock, unit: p.unit,
      dailyForecast: forecast.dailyForecast, trendPerDay: forecast.trendPerDay,
      next7Days: forecast.next7Days, reorderPoint: rop,
      suggestedOrderQty: algo.eoq(forecast.dailyForecast * 365),
      daysOfCover: Math.round(daysOfCover * 10) / 10,
      needsReorder: p.stock <= rop,
    });
    if (p.stock <= rop) queue.push({ type: 'reorder', product: p.name, stock: p.stock, reorderPoint: rop, daysOfCover: Math.round(daysOfCover * 10) / 10 }, daysOfCover);
  }
  const expiring = db.prepare(`SELECT b.qty, b.expiry_date, p.name FROM batches b JOIN products p ON p.id=b.product_id
    WHERE b.qty>0 AND b.expiry_date IS NOT NULL AND b.expiry_date <= date('now','+30 days') ORDER BY b.expiry_date`).all();
  expiring.forEach(b => queue.push(
    { type: 'expiry', product: b.name, qty: b.qty, expiryDate: b.expiry_date },
    (new Date(b.expiry_date) - Date.now()) / 86400000));

  const revenueRows = db.prepare(`SELECT si.product_id id, si.name, SUM(si.qty*si.price) revenue, SUM(si.qty) qty
    FROM sale_items si JOIN sales s ON s.id=si.sale_id WHERE s.status='completed'
    AND s.created_at >= datetime('now','-30 days') GROUP BY si.product_id`).all();
  const abc = algo.abcAnalysis(revenueRows);

  const basketRows = db.prepare(`SELECT si.sale_id, si.name FROM sale_items si JOIN sales s ON s.id=si.sale_id
    WHERE s.status='completed' ORDER BY si.sale_id DESC LIMIT 4000`).all();
  const baskets = new Map();
  basketRows.forEach(r => { if (!baskets.has(r.sale_id)) baskets.set(r.sale_id, []); baskets.get(r.sale_id).push(r.name); });
  const associations = algo.basketAssociations([...baskets.values()], 4).slice(0, 10);

  const discountRows = db.prepare(`SELECT id, invoice_no, discount, total FROM sales
    WHERE status='completed' ORDER BY id DESC LIMIT 200`).all();
  const anomalies = algo.detectAnomalies(discountRows.map(r => r.discount))
    .map(a => ({ ...discountRows[a.index], zScore: a.zScore }));

  const lastSale = db.prepare(`SELECT si.product_id, MAX(s.created_at) last_at FROM sale_items si
    JOIN sales s ON s.id=si.sale_id GROUP BY si.product_id`).all();
  const lastMap = new Map(lastSale.map(r => [r.product_id, r.last_at]));
  const dead = algo.deadStock(all.map(p => ({
    id: p.id, name: p.name, stock: p.stock, costPrice: p.cost_price,
    daysSinceLastSale: lastMap.has(p.id)
      ? Math.floor((Date.now() - new Date(lastMap.get(p.id).replace(' ', 'T') + 'Z')) / 86400000) : null,
  })), 14);

  sendJson(res, 200, {
    alerts: queue.drain().slice(0, 20),
    forecasts: forecasts.sort((a, b) => a.daysOfCover - b.daysOfCover),
    abc: abc.slice(0, 30), associations, anomalies, deadStock: dead,
    note: 'On-device algorithmic intelligence — no external AI API, shop data never leaves the server.',
  });
});

route('GET', /^\/api\/audit$/, (req, res, user) => {
  if (user.role !== 'admin') return sendJson(res, 403, { error: 'Admin only' });
  const rows = db.prepare(`SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    ORDER BY a.id DESC LIMIT 100`).all();
  sendJson(res, 200, { audit: rows });
});

/* ---------------- static + server ---------------- */
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (rateLimited(req.socket.remoteAddress || 'unknown')) {
      return sendJson(res, 429, { error: 'Too many requests — slow down' });
    }
    if (url.pathname.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = url.pathname.match(r.pattern);
        if (!m) continue;
        const user = r.public ? null : authUser(req);
        if (!r.public && !user) return sendJson(res, 401, { error: 'Login required' });
        return await r.handler(req, res, user, url, m);
      }
      return sendJson(res, 404, { error: 'Unknown API route' });
    }
    const filePath = path.join(__dirname, 'public', url.pathname === '/' ? 'index.html' : url.pathname);
    if (!filePath.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end('Forbidden'); }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404); return res.end('Not found'); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
      });
      res.end(data);
    });
  } catch (e) {
    sendJson(res, 500, { error: 'Server error: ' + e.message });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Micro X Smart POS running at http://localhost:${PORT}`));
}
module.exports = { server, db };
