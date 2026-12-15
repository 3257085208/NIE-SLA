import { json } from './auth.js';

// Single source of truth for which targets may expose historical data through
// anonymous endpoints. A target is public only when it exists, is enabled and
// has not opted out of public IP/history exposure.
export async function isPublicTargetVisible(env, targetIdValue) {
  const id = String(targetIdValue || '').trim();
  if (!id || !env?.DB) return false;
  try {
    const row = await env.DB.prepare(`SELECT enabled, no_public_ip FROM targets WHERE id = ? LIMIT 1`)
      .bind(id)
      .first();
    return Boolean(row) && Number(row.enabled) === 1 && Number(row.no_public_ip || 0) === 0;
  } catch (_) {
    // Public history must fail closed when visibility cannot be verified.
    return false;
  }
}

export function hiddenPublicTargetResponse(env = null) {
  return json({ ok: false, error: '未找到公开目标' }, 404, env, { 'cache-control': 'no-store' });
}
