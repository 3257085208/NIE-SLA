import assert from 'node:assert/strict';
import { test } from 'node:test';
import { webcrypto } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { renderNotificationTemplate, sendTestAlert, updateAlertSettings } from '../src/alerts.js';
import { ensureV6Schema } from '../src/admin/schema.js';

globalThis.crypto ||= webcrypto;

// Regression coverage for ALERT-03: the settings validator explicitly accepts
// whitespace inside placeholders ({{ title }}), but the renderer only matched
// the exact {{title}} spelling, so an accepted custom template was delivered
// with literal placeholder text instead of the alert values.

function d1(db) {
  return {
    prepare(sql) {
      let values = [];
      return {
        bind(...params) { values = params; return this; },
        async run() { return db.prepare(sql).run(...values); },
        async all() { return { results: db.prepare(sql).all(...values) }; },
        async first() { return db.prepare(sql).get(...values) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

function jsonRequest(body) {
  return new Request('https://status.example/api/alerts/settings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const context = {
  title: 'NIE-SLA 报警汇总（1 条）',
  message: 'VPS 离线：Alpha (vps-a)',
  site_name: 'Test Status',
  time: '2026/12/20 01:00:00',
  alert_count: '1',
  channel: 'telegram',
};

test('notification templates accepted with spaced placeholders render the real values', () => {
  const plain = '{{ title }} / {{ message }} / {{ site_name }} / {{ time }} / {{ alert_count }} / {{ channel }}';
  assert.equal(
    renderNotificationTemplate(plain, context, 'plain', 'telegram'),
    'NIE-SLA 报警汇总（1 条） / VPS 离线：Alpha (vps-a) / Test Status / 2026/12/20 01:00:00 / 1 / telegram',
  );
  assert.equal(
    renderNotificationTemplate('<b>{{ title }}</b> {{ message }}', { ...context, message: '<offline> & "quoted"' }, 'html', 'telegram'),
    '<b>NIE-SLA 报警汇总（1 条）</b> &lt;offline&gt; &amp; &quot;quoted&quot;',
  );
  assert.equal(
    renderNotificationTemplate('{{ message }}', { message: 'a_b[c]' }, 'markdownv2', 'telegram'),
    'a\\_b\\[c\\]',
  );
  assert.equal(
    renderNotificationTemplate('{{ title }}: {{ message }}', { ...context, message: 'line1\nline2' }, 'html', 'email'),
    'NIE-SLA 报警汇总（1 条）: line1<br>\nline2',
  );
});

test('a spaced template saved through the settings API is actually rendered in a test notification', async (t) => {
  const database = new DatabaseSync(':memory:');
  const env = {
    TOTP_ENCRYPTION_KEY: 'audit-alerts-template-test-key-32-bytes',
    TELEGRAM_BOT_TOKEN: '123:test',
    TELEGRAM_CHAT_ID: '-100123',
    DB: d1(database),
  };
  await ensureV6Schema(env);
  const saved = await updateAlertSettings(jsonRequest({
    enabled: true,
    telegram_enabled: true,
    telegram_chat_id: '-100123',
    telegram_format: 'plain',
    telegram_template: '[{{ title }}] {{ message }}',
    email_enabled: false,
  }), env);
  assert.equal(saved.ok, true);
  assert.equal(saved.telegram_template, '[{{ title }}] {{ message }}', 'the settings validator accepts spaced placeholders');

  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let sent = null;
  globalThis.fetch = async (url, options) => {
    sent = JSON.parse(options.body);
    return Response.json({ ok: true });
  };
  const result = await sendTestAlert(jsonRequest({ channel: 'telegram', message: 'probe' }), env);
  assert.equal(result.ok, true);
  assert.match(sent.text, /^\[NIE-SLA 测试报警\] NIE-SLA 测试报警\n站点：/);
  assert.doesNotMatch(sent.text, /\{\{\s*(?:title|message)\s*\}\}/, 'no literal placeholder may reach the recipient');
});
