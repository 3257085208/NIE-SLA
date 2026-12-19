import { nowSec } from '../utils.js';

const CYCLE_MONTHS = { monthly: 1, quarterly: 3, semiannually: 6, annually: 12, yearly: 12, biennially: 24, triennially: 36, '5year': 60 };

export function cycleMonths(cycle) {
  return CYCLE_MONTHS[String(cycle || '').toLowerCase()] || null;
}

export function monthlyCost(price, cycle) {
  const months = cycleMonths(cycle);
  if (!months || !Number.isFinite(Number(price))) return null;
  return Math.round((Number(price) / months) * 100) / 100;
}

// Keep the subscription arithmetic in exact decimal fractions. Rounding the
// monthly cost of every subscription before adding them (or multiplying the
// rounded monthly total by 12) drifts by cents per subscription and year.
function decimalFraction(value) {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(String(value).trim());
  if (!match) return null;
  const fractionDigits = match[3]?.length || 0;
  const exponent = Number(match[4] || 0) - fractionDigits;
  let numerator = BigInt(`${match[2]}${match[3] || ''}`);
  if (match[1] === '-') numerator = -numerator;
  return exponent >= 0
    ? { n: numerator * (10n ** BigInt(exponent)), d: 1n }
    : { n: numerator, d: 10n ** BigInt(-exponent) };
}

function gcd(left, right) {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) [a, b] = [b, a % b];
  return a || 1n;
}

function addFractions(left, right) {
  const n = left.n * right.d + right.n * left.d;
  const d = left.d * right.d;
  const divisor = gcd(n, d);
  return { n: n / divisor, d: d / divisor };
}

function roundToCents(value, multiplier = 1n) {
  const scaled = value.n * multiplier * 100n;
  const whole = scaled / value.d;
  const remainder = scaled % value.d;
  const cents = remainder * 2n >= value.d ? whole + 1n : whole;
  return Number(cents) / 100;
}

export function financeSummary(rows, rates = {}, now = nowSec()) {
  let totalMonthlyCny = { n: 0n, d: 1n };
  let counted = 0;
  const expiring30 = [];
  const unpricedCurrencies = new Set();
  const expiryCutoff = now + 30 * 86400;
  for (const row of rows) {
    const price = Number(row.price);
    const cycle = row.billing_cycle;
    const months = cycleMonths(cycle);
    const expiresAt = Number(row.expires_at || 0);
    const recordExpiry = (monthlyCny) => {
      if (expiresAt > now && expiresAt <= expiryCutoff) {
        expiring30.push({
          id: row.id,
          name: row.name,
          expires_at: expiresAt,
          price: Number.isFinite(price) ? price : null,
          cycle: cycle || null,
          monthly_cny: monthlyCny,
        });
      }
    };
    if (!Number.isFinite(price) || price <= 0 || !months) {
      recordExpiry(null);
      continue;
    }
    const currency = String(row.currency || 'USD').trim().toUpperCase();
    const rate = currency === 'CNY' ? 1 : Number(rates[currency]);
    if (!Number.isFinite(rate) || rate <= 0) {
      unpricedCurrencies.add(currency);
      recordExpiry(null);
      continue;
    }
    const pricePart = decimalFraction(price);
    const ratePart = decimalFraction(rate);
    if (!pricePart || !ratePart || pricePart.n <= 0n || ratePart.n <= 0n) continue;
    // getExchangeRates() returns the CNY-based table from /v4/latest/CNY:
    // `rate` is foreign-currency units per CNY, so convert by dividing, as
    // convertPriceToCny() does for the per-target price display. The monthly
    // amount is price / months / rate.
    const raw = { n: pricePart.n * ratePart.d, d: pricePart.d * BigInt(months) * ratePart.n };
    const divisor = gcd(raw.n, raw.d);
    const monthlyCny = { n: raw.n / divisor, d: raw.d / divisor };
    totalMonthlyCny = addFractions(totalMonthlyCny, monthlyCny);
    counted += 1;
    recordExpiry(roundToCents(monthlyCny));
  }
  return {
    counted,
    monthly_total_cny: roundToCents(totalMonthlyCny),
    yearly_total_cny: roundToCents(totalMonthlyCny, 12n),
    expiring_30d: expiring30.sort((a, b) => a.expires_at - b.expires_at),
    unpriced_currencies: [...unpricedCurrencies].sort(),
  };
}
