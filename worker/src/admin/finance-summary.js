import { financeSummary } from './finance.js';
import { getExchangeRates } from './settings.js';
import { nowSec } from '../utils.js';

export async function getFinanceSummary(env) {
  const rates = await getExchangeRates(env).catch(() => null);
  const rows = await env.DB.prepare(
    `SELECT id, name, price, billing_cycle, currency, expires_at FROM targets
     WHERE enabled = 1 AND price IS NOT NULL AND billing_cycle IS NOT NULL`
  ).all();
  const summary = financeSummary(rows.results || [], rates || {}, nowSec());
  if (summary.unpriced_currencies.length) {
    return {
      ok: false,
      error: `汇率暂不可用，无法换算：${summary.unpriced_currencies.join(', ')}`,
      retryable: true,
      unpriced_currencies: summary.unpriced_currencies,
    };
  }
  return { ok: true, ...summary };
}
