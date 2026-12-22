# Micro X Smart POS

**The point-of-sale system that thinks.** Built by [Micro X](https://microx.tech) for kiryana stores, general stores, pharmacies and small supermarkets that lose money quietly — to expired stock, forgotten udhaar (customer credit), dead inventory and empty shelves.

Most POS software only records sales. Micro X Smart POS watches the shop: it forecasts demand, tells you what to reorder and how much, flags stock about to expire, shows exactly how much capital is stuck in items that never sell, and keeps every rupee of udhaar in a ledger nobody can argue with.

![Stack](https://img.shields.io/badge/Node.js-zero%20dependencies-14d8c4) ![Database](https://img.shields.io/badge/SQLite-built--in-f5c451) ![License](https://img.shields.io/badge/license-MIT-blue)

## Why a shop owner cannot say no

| Silent loss in every shop | How Smart POS stops it |
|---|---|
| Stock expires on the shelf | **FEFO batches** — earliest-expiry stock is sold first, automatically, with 30-day expiry alerts |
| Udhaar forgotten or disputed | **Customer credit ledger** — every udhaar sale and payment recorded per customer, balance always visible at the counter |
| Cash stuck in items that never sell | **Dead-stock detection** — shows the exact rupees trapped, item by item |
| Shelves empty on busy days | **Demand forecast + smart reorder point** — weighted moving average with trend, safety stock at 95% service level |
| Over-ordering slow items | **EOQ suggestion** — the mathematically cheapest order quantity per product |
| Staff discount leakage | **Anomaly detection** — statistically unusual discounts/refunds flagged for the owner |
| "What actually makes me money?" | **ABC (Pareto) analysis** — A/B/C classes by real revenue share |
| Missed bundle sales | **Basket analysis** — "customers who buy tea also buy sugar 87% of the time" |

## Features

**Cashier screen** — ranked fuzzy search, barcode/SKU scan (Enter to add), category filter, keyboard shortcuts (`F2` search, `F9` checkout), quantity controls, % discount, tax, **split payments** (cash / card / JazzCash / Easypaisa / udhaar in one sale), change calculation, hold & resume sales, printable receipt, admin refunds with automatic stock restoration.

**Inventory** — products with SKU + barcode, categories, batch-level stock with expiry dates, low-stock badges, stock adjustments with reasons, suppliers, purchase orders with one-click receiving.

**Customers** — profiles, udhaar balance + full ledger history, purchase history, loyalty points (1 point per Rs 100).

**Dashboard** — today's revenue, profit and orders, hourly sales chart, payment mix, top products, total udhaar outstanding, stock value at cost.

**Users & audit** — admin and cashier roles, hashed passwords, expiring sessions, and an audit log of every login, sale, refund, stock change and udhaar payment.

**AI Insights (on-device)** — demand forecast, reorder alerts, expiry alerts, ABC analysis, basket associations, discount anomalies, dead stock. This is **algorithmic intelligence running on the shop's own data** — no external AI API, no API keys, no data leaves the server, and it works offline on the shop's own computer.

## Algorithms inside

- **FEFO allocation** for expiry-safe stock deduction
- **Weighted moving average + least-squares trend** for demand forecasting
- **Reorder point** with safety stock (`z = 1.65`, ≈95% service level) and **EOQ** `√(2DS/H)`
- **ABC/Pareto classification** by cumulative revenue
- **Apriori-style basket association** with support and confidence
- **Z-score anomaly detection** on discounts
- **Min-heap priority queue** so the most urgent alert (lowest days-of-cover, nearest expiry) always surfaces first
- **Ranked fuzzy search** (exact > prefix > word-prefix > substring > subsequence) and a **binary-search barcode index**
- **In-memory product cache** with invalidation on writes

## Quick start

Requires Node.js ≥ 22.5 (uses the built-in `node:sqlite`). **Zero npm dependencies — nothing to install.**

```bash
git clone https://github.com/aliraza0908/microx-pos.git
cd microx-pos
node server.js
# open http://localhost:3000
```

Demo logins (seeded with a realistic Pakistani general store: 30 products in PKR, customers with udhaar, 14 days of sales history so forecasts work immediately):

| Role | Username | Password |
|---|---|---|
| Admin / owner | `admin` | `admin123` |
| Cashier | `cashier` | `cashier123` |

Change these before real use. Set `PORT` and `POS_DB` environment variables to customise.

```bash
npm test        # 16 core-logic tests
npm run loadtest  # concurrency test (server must be running)
```

## Performance (measured, not promised)

Load test on a modest VM, 20 parallel cashiers × 10 sales each = **200 checkout requests**:

```
succeeded: 200   failed: 0   throughput: 441 req/s
avg: 44 ms   p50: 28 ms   p95: 85 ms   max: 123 ms
```

Every checkout is one SQLite transaction (`BEGIN IMMEDIATE`), so simultaneous cashiers can never oversell the same stock or corrupt a sale. These are measured numbers on one machine, not a capacity guarantee — run `npm run loadtest` on your own hardware.

## Security

- Passwords hashed with **scrypt** (per-user salt, timing-safe comparison)
- Random 256-bit session tokens, 12-hour expiry, server-side revocation on logout
- **Parameterized SQL everywhere** — no string-built queries, SQL injection safe
- Input validation and length caps on every endpoint; request body size limit
- Rate limiting per IP (generous enough for many cashiers behind one shop connection)
- Security headers: CSP, `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`
- Role checks on admin actions (products, stock, purchase orders, refunds, audit)
- All user content escaped in the UI (XSS safe)
- Full audit log

## Deployment, DNS and server interaction

**Option A — inside the shop (recommended):** run `node server.js` on the counter PC or a small mini-PC. Cashiers open `http://<shop-pc-ip>:3000` from any browser on the local network. No internet needed; data stays in the shop. Back up the single `pos.db` file.

**Option B — cloud / VPS with a domain:**
1. Point your domain's DNS **A record** (e.g. `pos.yourshop.com`) to the server IP.
2. Run the app behind a reverse proxy (Caddy or Nginx) that terminates **HTTPS** with a free Let's Encrypt certificate — never expose the plain HTTP port publicly.
3. Example Caddyfile:
   ```
   pos.yourshop.com {
       reverse_proxy localhost:3000
   }
   ```
4. Health check: `GET /api/health` returns status, uptime and product count — point your uptime monitor at it.
5. Keep `pos.db` on persistent disk and back it up daily (it is one file; copy it while running thanks to WAL mode).

**Protocol notes:** the frontend talks JSON over HTTP(S) to `/api/*` with Bearer-token auth. There are no websockets to keep alive and no third-party calls, so the system behaves well on slow connections and behind carrier-grade NAT.

## Architecture

```
server.js          Zero-dependency HTTP server, REST API, auth, seed data
lib/algorithms.js  Forecast, EOQ, ABC, baskets, anomalies, FEFO, search, heap
public/            Premium dark SPA (vanilla JS — fast on old counter PCs)
test/              Core-logic tests (node test/run-tests.js)
tools/             Concurrency load test
pos.db             SQLite database (created on first run, WAL mode)
```

## Roadmap

- Urdu interface toggle and thermal-printer (ESC/POS) direct printing
- Multi-branch sync and owner mobile reports
- WhatsApp udhaar reminders to customers
- Supplier auto-order drafts from reorder alerts

---

Built by **Micro X** — AI-first software house, Sahiwal, Pakistan · [microx.tech](https://microx.tech) · WhatsApp +92 307 1914273

Want this running in your shop, customised to your products? Message us — written scope first, small advance, balance after you test it on your own counter.
