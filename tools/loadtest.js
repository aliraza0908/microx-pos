'use strict';
/**
 * Concurrency / load test: many cashiers at once.
 * Usage: node tools/loadtest.js [baseUrl] [parallelCashiers] [salesEach]
 * Reports real numbers only — no capacity guarantees.
 */
const BASE = process.argv[2] || 'http://localhost:3000';
const CASHIERS = Number(process.argv[3] || 20);
const SALES_EACH = Number(process.argv[4] || 10);

async function login() {
  const res = await fetch(BASE + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'cashier', password: 'cashier123' }),
  });
  return (await res.json()).token;
}

async function main() {
  const token = await login();
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token };
  const { products } = await (await fetch(BASE + '/api/products', { headers })).json();
  const sellable = products.filter(p => p.stock > 50);
  if (!sellable.length) throw new Error('No high-stock products to sell in load test');

  const latencies = [];
  let ok = 0, failed = 0;
  const errors = {};
  const start = Date.now();

  async function cashier(id) {
    for (let i = 0; i < SALES_EACH; i++) {
      const product = sellable[(id + i) % sellable.length];
      const t0 = Date.now();
      try {
        const res = await fetch(BASE + '/api/sales', {
          method: 'POST', headers,
          body: JSON.stringify({
            items: [{ productId: product.id, qty: 1 }],
            payments: [{ method: 'cash', amount: product.price }],
          }),
        });
        latencies.push(Date.now() - t0);
        if (res.ok) ok++;
        else { failed++; const e = (await res.json()).error || res.status; errors[e] = (errors[e] || 0) + 1; }
      } catch (e) { failed++; errors[e.message] = (errors[e.message] || 0) + 1; }
    }
  }

  await Promise.all(Array.from({ length: CASHIERS }, (_, i) => cashier(i)));
  const elapsed = (Date.now() - start) / 1000;
  latencies.sort((a, b) => a - b);
  const pct = p => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] || 0;
  console.log(JSON.stringify({
    parallelCashiers: CASHIERS, salesEach: SALES_EACH,
    totalRequests: ok + failed, succeeded: ok, failed,
    seconds: Math.round(elapsed * 100) / 100,
    requestsPerSecond: Math.round((ok + failed) / elapsed),
    avgMs: Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    p50Ms: pct(0.5), p95Ms: pct(0.95), maxMs: latencies[latencies.length - 1] || 0,
    errors,
  }, null, 2));
}
main().catch(e => { console.error(e); process.exit(1); });
