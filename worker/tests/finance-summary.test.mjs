import assert from 'node:assert/strict';
import { cycleMonths, monthlyCost, financeSummary } from '../src/admin/finance.js';
import { getFinanceSummary } from '../src/admin/finance-summary.js';

assert.equal(cycleMonths('monthly'), 1);
assert.equal(cycleMonths('ANNUALLY'), 12);
assert.equal(cycleMonths('yearly'), 12, 'the yearly cycle saved by the target editor must be billable');
assert.equal(cycleMonths('5year'), 60);
assert.equal(cycleMonths('unknown'), null);
assert.equal(monthlyCost(120, 'annually'), 10);
assert.equal(monthlyCost(120, 'yearly'), 10);
assert.equal(monthlyCost(100, 'quarterly'), 33.33);
assert.equal(monthlyCost('bad', 'monthly'), null);

const now = 1_800_000_000;
const summary = financeSummary([
  { id: 'cny', name: 'CNY VPS', price: 120, billing_cycle: 'annually', currency: 'CNY', expires_at: now + 10 * 86400 },
  { id: 'usd', name: 'USD VPS', price: 12, billing_cycle: 'monthly', currency: 'USD', expires_at: now + 40 * 86400 },
  { id: 'invalid-cycle', name: 'Invalid', price: 99, billing_cycle: 'weekly', currency: 'CNY', expires_at: now + 5 * 86400 },
  { id: 'unknown-currency', name: 'Unknown currency', price: 99, billing_cycle: 'monthly', currency: 'ABC', expires_at: now + 5 * 86400 },
], { USD: 0.1 }, now);

assert.equal(summary.counted, 2);
assert.equal(summary.monthly_total_cny, 130);
assert.equal(summary.yearly_total_cny, 1560);
assert.deepEqual(summary.expiring_30d.map(item => item.id), ['invalid-cycle', 'unknown-currency', 'cny'],
  'expiry warnings include targets whose price or currency cannot be converted');
assert.equal(summary.expiring_30d.find(item => item.id === 'cny').monthly_cny, 10);
assert.equal(summary.expiring_30d.find(item => item.id === 'invalid-cycle').monthly_cny, null);

// fetchExchangeRates() reads /v4/latest/CNY: USD is the number of CNY per USD
// divisor (about 0.14), as convertPriceToCny() already assumes. A USD 12/month
// plan is therefore CNY 60/month at USD=0.2, not CNY 2.4.
const apiRate = financeSummary([
  { id: 'usd-api', name: 'USD API rate', price: 12, billing_cycle: 'monthly', currency: 'USD' },
], { CNY: 1, USD: 0.2 }, now);
assert.equal(apiRate.monthly_total_cny, 60);
assert.equal(apiRate.yearly_total_cny, 720);

// The targets schema, target editor and normalizeCurrency all default a
// missing currency to USD. Legacy rows with NULL/empty currency must not be
// silently reinterpreted as CNY.
for (const legacyCurrency of [null, '']) {
  const legacy = financeSummary([
    { id: 'legacy-currency', name: 'Legacy', price: 12, billing_cycle: 'monthly', currency: legacyCurrency },
  ], { CNY: 1, USD: 0.1 }, now);
  assert.equal(legacy.counted, 1);
  assert.equal(legacy.monthly_total_cny, 120);
}

// CNY 100 paid quarterly is CNY 33.333.../month. Rounding each subscription
// to 33.33 before addition loses three cents across three subscriptions, and
// multiplying the rounded monthly display back by 12 loses forty cents a year.
const splitQuarterly = financeSummary([
  { id: 'q1', name: 'Q1', price: 100, billing_cycle: 'quarterly', currency: 'CNY' },
  { id: 'q2', name: 'Q2', price: 100, billing_cycle: 'quarterly', currency: 'CNY' },
  { id: 'q3', name: 'Q3', price: 100, billing_cycle: 'quarterly', currency: 'CNY' },
], {}, now);
assert.equal(splitQuarterly.monthly_total_cny, 100);
assert.equal(splitQuarterly.yearly_total_cny, 1200);
const oneQuarterly = financeSummary([
  { id: 'q', name: 'Q', price: 100, billing_cycle: 'quarterly', currency: 'CNY' },
], {}, now);
assert.equal(oneQuarterly.monthly_total_cny, 33.33);
assert.equal(oneQuarterly.yearly_total_cny, 400, 'annual cost must annualize the unrounded amount');

const yearly = financeSummary([
  { id: 'yearly-plan', name: 'Yearly UI plan', price: 240, billing_cycle: 'yearly', currency: 'CNY', expires_at: now + 8 * 86400 },
], {}, now);
assert.equal(yearly.counted, 1, 'a yearly target created through the admin UI must be counted');
assert.equal(yearly.monthly_total_cny, 20);
assert.equal(yearly.yearly_total_cny, 240);
assert.deepEqual(yearly.expiring_30d.map(item => item.id), ['yearly-plan']);

function financeEnv(rows, metaValues = {}) {
  const meta = new Map(Object.entries(metaValues));
  const queries = [];
  return {
    queries,
    DB: {
      prepare(sql) {
        queries.push(sql);
        return {
          values: [],
          bind(...values) { this.values = values; return this; },
          async all() { return { results: rows }; },
          async first() {
            if (!sql.includes('FROM app_meta')) return null;
            const value = meta.get(String(this.values[0]));
            return value === undefined ? null : { value };
          },
        };
      },
    },
  };
}

const freshAttempt = String(Math.floor(Date.now() / 1000));
const dateNow = now;
const usdOnly = [{ id: 'usd', name: 'USD VPS', price: 12, billing_cycle: 'monthly', currency: 'USD', expires_at: dateNow + 5 * 86400, enabled: 1 }];

// No rate table is available (first fetch failed recently). Returning ok:true
// with zero cost would present an incomplete foreign-currency summary as fact.
const noRates = await getFinanceSummary(financeEnv(usdOnly, { exchange_rates_attempted: freshAttempt }));
assert.equal(noRates.ok, false, 'unavailable FX must not be reported as a successful zero-cost summary');
assert.match(noRates.error, /汇率/);
assert.equal('monthly_total_cny' in noRates, false);

// A cached table that lacks the target currency must surface the incomplete
// conversion instead of silently dropping that subscription.
const partialRates = await getFinanceSummary(financeEnv(usdOnly, {
  exchange_rates: JSON.stringify({ CNY: 1, EUR: 0.12 }),
  exchange_rates_updated: freshAttempt,
  exchange_rates_attempted: freshAttempt,
}));
assert.equal(partialRates.ok, false);
assert.match(partialRates.error, /USD/);
assert.equal('monthly_total_cny' in partialRates, false);

// Pure CNY summaries do not need any FX row and must keep working offline.
const cnyOnly = await getFinanceSummary(financeEnv([
  { id: 'cny', name: 'CNY VPS', price: 120, billing_cycle: 'yearly', currency: 'CNY', expires_at: dateNow + 40 * 86400, enabled: 1 },
], { exchange_rates_attempted: freshAttempt }));
assert.equal(cnyOnly.ok, true);
assert.equal(cnyOnly.monthly_total_cny, 10);
assert.equal(cnyOnly.counted, 1);

// "Expiring within 30 days" is an operational warning, not a pricing report.
// Free, unpriced and currently unconvertible targets still expire, and must
// stay visible even though they cannot contribute to the monthly total.
const expiry = financeSummary([
  { id: 'valid', name: 'Paid CNY', price: 12, billing_cycle: 'monthly', currency: 'CNY', expires_at: now + 4 * 86400 },
  { id: 'free', name: 'Free', price: 0, billing_cycle: 'monthly', currency: 'CNY', expires_at: now + 86400 },
  { id: 'unpriced', name: 'Unpriced', price: null, billing_cycle: null, currency: 'USD', expires_at: now + 2 * 86400 },
  { id: 'missing-rate', name: 'Missing rate', price: 10, billing_cycle: 'monthly', currency: 'GBP', expires_at: now + 3 * 86400 },
  { id: 'expired', name: 'Expired', price: 10, billing_cycle: 'monthly', currency: 'CNY', expires_at: now - 1 },
  { id: 'far', name: 'Far', price: 10, billing_cycle: 'monthly', currency: 'CNY', expires_at: now + 31 * 86400 },
], { CNY: 1, USD: 0.1 }, now);
assert.equal(expiry.counted, 3, 'free, unpriced and unconvertible targets do not contribute to monthly cost');
assert.equal(expiry.monthly_total_cny, 32);
assert.deepEqual(expiry.expiring_30d.map(item => item.id), ['free', 'unpriced', 'missing-rate', 'valid']);
assert.equal(expiry.expiring_30d.find(item => item.id === 'valid').monthly_cny, 12);
for (const id of ['free', 'unpriced', 'missing-rate']) {
  assert.equal(expiry.expiring_30d.find(item => item.id === id).monthly_cny, null, `${id} has no convertible monthly cost`);
}

const exactlyThirtyDays = financeSummary([
  { id: 'day-30', name: 'Exactly 30 days', price: 10, billing_cycle: 'monthly', currency: 'CNY', expires_at: now + 30 * 86400 },
  { id: 'day-30-plus-one', name: 'Just outside', price: 10, billing_cycle: 'monthly', currency: 'CNY', expires_at: now + 30 * 86400 + 1 },
], {}, now);
assert.deepEqual(exactlyThirtyDays.expiring_30d.map(item => item.id), ['day-30'],
  'the 30-day warning window includes its boundary and excludes the next second');

const apiExpiryEnv = financeEnv([
  { id: 'free-api', name: 'Free API', price: 0, billing_cycle: 'monthly', currency: 'CNY', expires_at: dateNow + 86400, enabled: 1 },
  { id: 'unpriced-api', name: 'Unpriced API', price: null, billing_cycle: null, currency: 'USD', expires_at: dateNow + 2 * 86400, enabled: 1 },
], { exchange_rates_attempted: freshAttempt });
const apiExpiry = await getFinanceSummary(apiExpiryEnv);
assert.equal(apiExpiry.ok, true);
assert.deepEqual(apiExpiry.expiring_30d.map(item => item.id), ['free-api', 'unpriced-api']);
const targetQuery = apiExpiryEnv.queries.find(sql => sql.includes('FROM targets'));
assert.ok(targetQuery, 'finance summary must query targets');
assert.doesNotMatch(targetQuery, /price\s+IS\s+NOT\s+NULL|billing_cycle\s+IS\s+NOT\s+NULL/i,
  'the query must not discard unpriced targets before collecting their expiry dates');

console.log('finance summary tests passed');
