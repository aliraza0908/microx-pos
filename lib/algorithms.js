'use strict';
/**
 * Micro X POS — on-device algorithmic intelligence.
 * No external AI API, no keys. Every function here is a real,
 * testable algorithm running on the shop's own sales data.
 */

/** Ranked fuzzy search: exact > prefix > word-prefix > substring > subsequence.
 * Multi-word queries match every word in any order ("1kg sugar" finds
 * "Sugar 1kg"), scored by the weakest word so partial matches never rank. */
function fuzzyScore(query, text) {
  const q = query.toLowerCase().trim();
  const t = text.toLowerCase();
  if (!q) return 0;
  const words = q.split(/\s+/);
  if (words.length > 1) {
    const scores = words.map(w => fuzzyScore(w, t));
    return scores.includes(0) ? 0 : Math.min(...scores);
  }
  if (t === q) return 100;
  if (t.startsWith(q)) return 90;
  if (t.split(/\s+/).some(w => w.startsWith(q))) return 80;
  const idx = t.indexOf(q);
  if (idx >= 0) return 60 - Math.min(idx, 20);
  // subsequence match (e.g. "sgr" -> "sugar")
  let i = 0;
  for (const ch of t) if (ch === q[i]) i++;
  return i === q.length ? 30 : 0;
}

function rankedSearch(query, items, fields, limit = 24) {
  return items
    .map(item => ({ item, score: Math.max(...fields.map(f => fuzzyScore(query, String(item[f] ?? '')))) }))
    .filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(r => r.item);
}

/** Binary search over a sorted array (used for barcode index lookups). */
function binarySearch(sorted, target, keyFn = x => x) {
  let lo = 0, hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = keyFn(sorted[mid]);
    if (v === target) return sorted[mid];
    if (v < target) lo = mid + 1; else hi = mid - 1;
  }
  return null;
}

/** Min-heap priority queue — low-stock / expiry alerts pop most urgent first. */
class PriorityQueue {
  constructor() { this.heap = []; }
  get size() { return this.heap.length; }
  push(item, priority) {
    this.heap.push({ item, priority });
    let i = this.heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.heap[parent].priority <= this.heap[i].priority) break;
      [this.heap[parent], this.heap[i]] = [this.heap[i], this.heap[parent]];
      i = parent;
    }
  }
  pop() {
    if (!this.heap.length) return null;
    const top = this.heap[0];
    const last = this.heap.pop();
    if (this.heap.length) {
      this.heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let smallest = i;
        if (l < this.heap.length && this.heap[l].priority < this.heap[smallest].priority) smallest = l;
        if (r < this.heap.length && this.heap[r].priority < this.heap[smallest].priority) smallest = r;
        if (smallest === i) break;
        [this.heap[smallest], this.heap[i]] = [this.heap[i], this.heap[smallest]];
        i = smallest;
      }
    }
    return top.item;
  }
  drain() { const out = []; while (this.size) out.push(this.pop()); return out; }
}

/**
 * Demand forecast: weighted moving average + linear trend (least squares).
 * dailySales: array of quantities, oldest first.
 * Returns { dailyForecast, trendPerDay, next7Days }.
 */
function demandForecast(dailySales) {
  const n = dailySales.length;
  if (!n) return { dailyForecast: 0, trendPerDay: 0, next7Days: 0 };
  // weighted moving average, recent days weigh more
  let wSum = 0, wTotal = 0;
  dailySales.forEach((v, i) => { const w = i + 1; wSum += v * w; wTotal += w; });
  const wma = wSum / wTotal;
  // least-squares slope
  const meanX = (n - 1) / 2;
  const meanY = dailySales.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  dailySales.forEach((y, x) => { num += (x - meanX) * (y - meanY); den += (x - meanX) ** 2; });
  const slope = den ? num / den : 0;
  const dailyForecast = Math.max(0, wma + slope);
  return {
    dailyForecast: round2(dailyForecast),
    trendPerDay: round2(slope),
    next7Days: round2(dailyForecast * 7),
  };
}

/** Smart reorder point = forecast demand over lead time + safety stock (z=1.65 ≈ 95% service level). */
function reorderPoint(dailySales, leadTimeDays = 3) {
  const { dailyForecast } = demandForecast(dailySales);
  const mean = dailySales.length ? dailySales.reduce((a, b) => a + b, 0) / dailySales.length : 0;
  const variance = dailySales.length
    ? dailySales.reduce((a, b) => a + (b - mean) ** 2, 0) / dailySales.length : 0;
  const sigma = Math.sqrt(variance);
  const safety = 1.65 * sigma * Math.sqrt(leadTimeDays);
  return Math.ceil(dailyForecast * leadTimeDays + safety);
}

/** Economic Order Quantity: sqrt(2DS/H). */
function eoq(annualDemand, orderCost = 500, holdingCostPerUnitYear = 20) {
  if (annualDemand <= 0) return 0;
  return Math.max(1, Math.round(Math.sqrt((2 * annualDemand * orderCost) / holdingCostPerUnitYear)));
}

/** ABC analysis (Pareto): A = top ~70% revenue, B = next ~20%, C = rest. */
function abcAnalysis(products) {
  const sorted = [...products].sort((a, b) => b.revenue - a.revenue);
  const total = sorted.reduce((a, p) => a + p.revenue, 0) || 1;
  let cumulative = 0;
  return sorted.map(p => {
    cumulative += p.revenue;
    const share = cumulative / total;
    return { ...p, revenueShare: round2((p.revenue / total) * 100), abcClass: share <= 0.7 ? 'A' : share <= 0.9 ? 'B' : 'C' };
  });
}

/**
 * Basket association (Apriori-style pairs): items frequently bought together.
 * baskets: array of arrays of product ids/names.
 * Returns pairs with support + confidence, strongest first.
 */
function basketAssociations(baskets, minSupport = 3) {
  const pairCount = new Map();
  const itemCount = new Map();
  for (const basket of baskets) {
    const unique = [...new Set(basket)];
    for (const item of unique) itemCount.set(item, (itemCount.get(item) || 0) + 1);
    for (let i = 0; i < unique.length; i++) {
      for (let j = i + 1; j < unique.length; j++) {
        const key = [unique[i], unique[j]].sort().join('||');
        pairCount.set(key, (pairCount.get(key) || 0) + 1);
      }
    }
  }
  return [...pairCount.entries()]
    .filter(([, count]) => count >= minSupport)
    .map(([key, count]) => {
      const [a, b] = key.split('||');
      return {
        a, b, together: count,
        confidenceAtoB: round2(count / (itemCount.get(a) || 1)),
        confidenceBtoA: round2(count / (itemCount.get(b) || 1)),
      };
    })
    .sort((x, y) => y.together - x.together);
}

/** Anomaly detection: z-score outliers (unusual discounts, refunds, sale totals). */
function detectAnomalies(values, threshold = 2.5) {
  if (values.length < 5) return [];
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const sigma = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
  if (!sigma) return [];
  return values
    .map((value, index) => ({ index, value, zScore: round2((value - mean) / sigma) }))
    .filter(r => Math.abs(r.zScore) >= threshold);
}

/** Dead stock: capital stuck in items not sold for N days. */
function deadStock(products, daysThreshold = 30) {
  return products
    .filter(p => p.stock > 0 && (p.daysSinceLastSale === null || p.daysSinceLastSale >= daysThreshold))
    .map(p => ({ ...p, stuckCapital: round2(p.stock * p.costPrice) }))
    .sort((a, b) => b.stuckCapital - a.stuckCapital);
}

/** FEFO allocation: take from earliest-expiry batches first. Returns plan or null if insufficient. */
function fefoAllocate(batches, quantity) {
  const sorted = [...batches]
    .filter(b => b.qty > 0)
    .sort((a, b) => String(a.expiryDate || '9999').localeCompare(String(b.expiryDate || '9999')));
  let remaining = quantity;
  const plan = [];
  for (const batch of sorted) {
    if (remaining <= 0) break;
    const take = Math.min(batch.qty, remaining);
    plan.push({ batchId: batch.id, take });
    remaining -= take;
  }
  return remaining > 0 ? null : plan;
}

/** Cart math: subtotal, discount, tax, total, change. All money rounded to 2dp. */
function cartTotals(items, { discountPct = 0, discountFlat = 0, taxPct = 0 } = {}) {
  const subtotal = round2(items.reduce((a, i) => a + i.price * i.qty, 0));
  // Clamp to [0, subtotal]: a negative discount input must never raise the total.
  const discount = round2(Math.max(0, Math.min(subtotal, subtotal * (discountPct / 100) + discountFlat)));
  const taxable = subtotal - discount;
  const tax = round2(taxable * (taxPct / 100));
  return { subtotal, discount, tax, total: round2(taxable + tax) };
}

function round2(n) { return Math.round(n * 100) / 100; }

module.exports = {
  fuzzyScore, rankedSearch, binarySearch, PriorityQueue,
  demandForecast, reorderPoint, eoq, abcAnalysis,
  basketAssociations, detectAnomalies, deadStock,
  fefoAllocate, cartTotals, round2,
};
