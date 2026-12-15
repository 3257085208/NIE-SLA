import { VERSION } from '../version.js';
import { bufferedAgentStateEnabled } from '../agent-state.js';
import { readAgentLatestStatesR2 } from '../metrics.js';
import { readFleetLatestAgentStates } from '../telemetry-buffer.js';

export async function getFleetVersions(env) {
  const current = `v${VERSION}`;
  let versions;
  if (bufferedAgentStateEnabled(env)) {
    // Production disables the D1 latest-state mirror.  Reading the empty (or
    // stale) agent_metrics_state table here made every fleet look one version
    // behind.  Use the authoritative DO snapshot, then the R2 latest-state
    // mirror as a bounded fallback when the DO is unavailable/empty.
    let states = await readFleetLatestAgentStates(env).catch(() => ({}));
    if (!Object.keys(states || {}).length && env.ARCHIVE && env.DB) {
      const rows = await env.DB.prepare(`SELECT id FROM targets WHERE enabled = 1`).all().catch(() => ({ results: [] }));
      const ids = (rows.results || []).map((row) => String(row.id || '')).filter(Boolean).slice(0, 50);
      states = ids.length ? await readAgentLatestStatesR2(env, ids).catch(() => ({})) : {};
    }
    const counts = new Map();
    for (const state of Object.values(states || {})) {
      const version = String(state?.agent_version || '').trim();
      if (!version) continue;
      counts.set(version, (counts.get(version) || 0) + 1);
    }
    versions = [...counts.entries()]
      .map(([version, count]) => ({ version, count }))
      .sort((a, b) => b.count - a.count || a.version.localeCompare(b.version));
  } else {
    const rows = await env.DB.prepare(`SELECT agent_version, COUNT(*) AS count FROM agent_metrics_state WHERE agent_version IS NOT NULL AND agent_version != '' GROUP BY agent_version ORDER BY count DESC`).all();
    versions = (rows.results || []).map((row) => ({ version: String(row.agent_version || '').trim(), count: Number(row.count || 0) }));
  }
  if (!versions.some((entry) => entry.version.replace(/^v/, '') === VERSION)) versions.unshift({ version: current, count: 0 });
  return { ok: true, current_version: VERSION, versions };
}
