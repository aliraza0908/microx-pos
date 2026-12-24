'use strict';
/** Core logic tests — run with `npm test`. No test framework needed. */
const assert = require('node:assert');
const algo = require('../lib/algorithms');

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '-', e.message); process.exitCode = 1; }
}

console.log('Cart math');
test('subtotal/discount/tax/total', () => {
  const t = algo.cartTotals([{ price: 100, qty: 2 }, { price: 50, qty: 1 }], { discountPct: 10, taxPct: 5 });
  assert.strictEqual(t.subtotal, 250);
  assert.strictEqual(t.discount, 25);
  assert.strictEqual(t.tax, 11.25);
  assert.strictEqual(t.total, 236.25);
});
test('discount never exceeds subtotal', () => {
  const t = algo.cartTotals([{ price: 100, qty: 1 }], { discountFlat: 500 });
  assert.strictEqual(t.discount, 100);
  assert.strictEqual(t.total, 0);
});
test('negative discount input never raises the total', () => {
  const t = algo.cartTotals([{ price: 100, qty: 1 }], { discountFlat: -50 });
  assert.strictEqual(t.discount, 0);
  assert.strictEqual(t.total, 100);
});

console.log('Search');
test('ranked fuzzy search puts exact/prefix first', () => {
  const items = [{ name: 'Brown Sugar 1kg' }, { name: 'Sugar 1kg' }, { name: 'Salt 800g' }];
  const r = algo.rankedSearch('sugar', items, ['name']);
  assert.strictEqual(r[0].name, 'Sugar 1kg');
  assert.ok(!r.some(i => i.name.startsWith('Salt')));
});
test('subsequence match (sgr -> Sugar)', () => {
  assert.ok(algo.fuzzyScore('sgr', 'Sugar 1kg') > 0);
});
test('multi-word search matches every word in any order', () => {
  const items = [{ name: 'Sugar 1kg' }, { name: 'Sugar 500g' }, { name: 'Salt 1kg' }];
  const r = algo.rankedSearch('1kg sugar', items, ['name']);
  assert.deepStrictEqual(r.map(i => i.name), ['Sugar 1kg']);
});
test('binary search finds barcode, misses cleanly', () => {
  const sorted = [{ barcode: '111' }, { barcode: '222' }, { barcode: '333' }];
  assert.strictEqual(algo.binarySearch(sorted, '222', p => p.barcode).barcode, '222');
  assert.strictEqual(algo.binarySearch(sorted, '999', p => p.barcode), null);
});

console.log('Priority queue');
test('pops most urgent first', () => {
  const q = new algo.PriorityQueue();
  q.push('later', 10); q.push('urgent', 1); q.push('soon', 5);
  assert.deepStrictEqual(q.drain(), ['urgent', 'soon', 'later']);
});

console.log('Forecasting');
test('rising demand forecasts above average with positive trend', () => {
  const f = algo.demandForecast([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
  assert.ok(f.trendPerDay > 0.9);
  assert.ok(f.dailyForecast > 10);
  assert.ok(f.next7Days > 70);
});
test('zero sales forecast is zero, never negative', () => {
  const f = algo.demandForecast([0, 0, 0, 0]);
  assert.strictEqual(f.dailyForecast, 0);
});
test('reorder point covers lead time + safety stock', () => {
  const rop = algo.reorderPoint([10, 12, 9, 11, 10, 13, 10], 3);
  assert.ok(rop >= 30 && rop < 60, 'rop=' + rop);
});
test('EOQ grows with demand, zero demand = zero', () => {
  assert.ok(algo.eoq(10000) > algo.eoq(1000));
  assert.strictEqual(algo.eoq(0), 0);
});

console.log('ABC / baskets / anomalies / dead stock');
test('ABC: top revenue product is class A', () => {
  const r = algo.abcAnalysis([
    { name: 'Big', revenue: 700 }, { name: 'Mid', revenue: 200 }, { name: 'Small', revenue: 100 },
  ]);
  assert.strictEqual(r[0].abcClass, 'A');
  assert.strictEqual(r[2].abcClass, 'C');
});
test('basket association finds tea+sugar style pairs', () => {
  const baskets = [['tea', 'sugar', 'milk'], ['tea', 'sugar'], ['tea', 'sugar', 'bread'], ['soap'], ['tea', 'sugar']];
  const r = algo.basketAssociations(baskets, 3);
  assert.strictEqual(r[0].together, 4);
  assert.ok([r[0].a, r[0].b].includes('tea'));
});
test('anomaly detection flags extreme discount', () => {
  const values = [0, 0, 10, 0, 5, 0, 0, 10, 0, 0, 5000];
  const r = algo.detectAnomalies(values);
  assert.ok(r.some(a => a.value === 5000));
});
test('dead stock computes stuck capital', () => {
  const r = algo.deadStock([
    { name: 'Jam', stock: 14, costPrice: 430, daysSinceLastSale: null },
    { name: 'Milk', stock: 60, costPrice: 255, daysSinceLastSale: 0 },
  ], 14);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].stuckCapital, 6020);
});

console.log('FEFO stock');
test('FEFO takes earliest expiry first', () => {
  const batches = [
    { id: 1, qty: 10, expiryDate: '2027-06-01' },
    { id: 2, qty: 5, expiryDate: '2027-01-01' },
  ];
  const plan = algo.fefoAllocate(batches, 7);
  assert.deepStrictEqual(plan, [{ batchId: 2, take: 5 }, { batchId: 1, take: 2 }]);
});
test('FEFO returns null when stock insufficient', () => {
  assert.strictEqual(algo.fefoAllocate([{ id: 1, qty: 2, expiryDate: null }], 5), null);
});

console.log(`\n${passed} tests passed${process.exitCode ? ' (with failures above)' : ''}`);
