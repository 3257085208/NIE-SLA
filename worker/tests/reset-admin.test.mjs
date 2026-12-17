import assert from 'node:assert/strict';
import { access, chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const directory = await mkdtemp(path.join(tmpdir(), 'nstatus-reset-test-'));
const mockNpx = path.join(directory, process.platform === 'win32' ? 'npx.cmd' : 'npx');
const password = 'Test-only-strong1!';
const pepper = 'reset-test-pepper-0123456789abcdef0123456789';
const script = fileURLToPath(new URL('../scripts/reset-admin.mjs', import.meta.url));

function runReset({ env = {}, args = ['--local', '--disable-totp', '--database', 'custom-db'] } = {}) {
  const captureFile = path.join(directory, `capture-${Math.random().toString(36).slice(2)}.json`);
  const inherited = { ...process.env };
  for (const name of [
    'ADMIN_PASSWORD_PEPPER', 'NIE_SLA_ADMIN_PASSWORD_PEPPER', 'NSTATUS_ADMIN_PASSWORD_PEPPER',
    'ADMIN_PASSWORD_ITERATIONS', 'ADMIN_PASSWORD_PROFILE',
    'NIE_SLA_ADMIN_PASSWORD', 'NSTATUS_ADMIN_PASSWORD',
    'NIE_SLA_ADMIN_USERNAME', 'NSTATUS_ADMIN_USERNAME',
  ]) delete inherited[name];
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: {
      ...inherited,
      PATH: `${directory}${path.delimiter}${process.env.PATH || ''}`,
      ...env,
      NSTATUS_RESET_CAPTURE: captureFile,
    },
  });
  return { result, captureFile };
}

async function captureExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

try {
  if (process.platform === 'win32') {
    await writeFile(mockNpx, '@echo off\r\nnode "%~dp0\\mock-npx.mjs" %*\r\n');
  } else {
    await writeFile(mockNpx, '#!/bin/sh\nexec "' + process.execPath.replaceAll('"', '\\"') + '" "$(dirname "$0")/mock-npx.mjs" "$@"\n');
    await chmod(mockNpx, 0o755);
  }
  await writeFile(path.join(directory, 'mock-npx.mjs'), `
    import { readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    const fileIndex = args.indexOf('--file');
    const sql = fileIndex >= 0 ? readFileSync(args[fileIndex + 1], 'utf8') : '';
    writeFileSync(process.env.NSTATUS_RESET_CAPTURE, JSON.stringify({ args, sql }));
  `);

  // The CLI must enforce the same password policy and create the same keyed
  // version 2 credential record as the Worker API.
  const { result, captureFile } = runReset({
    env: {
      NSTATUS_ADMIN_USERNAME: 'reset.owner',
      NSTATUS_ADMIN_PASSWORD: password,
      ADMIN_PASSWORD_PEPPER: pepper,
    },
  });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, new RegExp(password));
  const capture = JSON.parse(await readFile(captureFile, 'utf8'));
  assert.deepEqual(capture.args.slice(0, 5), ['wrangler', 'd1', 'execute', 'custom-db', '--local']);
  assert.doesNotMatch(JSON.stringify(capture.args), new RegExp(password));
  assert.doesNotMatch(capture.sql, new RegExp(password));
  assert.equal(capture.sql.includes(pepper), false, 'the SQL record must never contain the raw pepper');
  assert.match(capture.sql, /admin_credentials_v1/);
  assert.match(capture.sql, /pbkdf2-sha256/);
  assert.match(capture.sql, /totp_sessions/);
  assert.match(capture.sql, /github_oauth_tickets/);
  assert.match(capture.sql, /totp_secret/);
  const credentialMatch = capture.sql.match(/VALUES \('admin_credentials_v1', '(\{.*?\})', \d+\)/);
  assert.ok(credentialMatch, 'the reset SQL must embed one credential record');
  const record = JSON.parse(credentialMatch[1]);
  assert.equal(record.version, 2);
  assert.equal(record.username, 'reset.owner');
  assert.equal(record.algorithm, 'pbkdf2-sha256');
  assert.equal(record.prehash, 'hmac-sha256');
  assert.equal(record.iterations, 50_000);
  assert.match(record.pepper_id, /^[a-f0-9]{16}$/);
  assert.equal(JSON.stringify(record).includes(password), false);
  assert.equal(JSON.stringify(record).includes(pepper), false);

  // Weak passwords are rejected before any wrangler invocation.
  {
    const weakPassword = 'W3ak!short';
    const rejected = runReset({
      env: {
        NIE_SLA_ADMIN_USERNAME: 'reset.owner',
        NIE_SLA_ADMIN_PASSWORD: weakPassword,
        ADMIN_PASSWORD_PEPPER: pepper,
      },
    });
    assert.notEqual(rejected.result.status, 0);
    assert.match(rejected.result.stderr, /重置失败/);
    assert.match(rejected.result.stderr, /密码至少 12 位，且必须包含大写字母、小写字母、数字和特殊符号/);
    assert.equal(`${rejected.result.stdout}\n${rejected.result.stderr}`.includes(weakPassword), false);
    assert.equal(await captureExists(rejected.captureFile), false, 'weak passwords must not reach wrangler');
  }

  // A password equal to the username is rejected by the shared policy.
  {
    const rejected = runReset({
      env: {
        NIE_SLA_ADMIN_USERNAME: 'Admin.Pass12',
        NIE_SLA_ADMIN_PASSWORD: 'Admin.Pass12',
        ADMIN_PASSWORD_PEPPER: pepper,
      },
    });
    assert.notEqual(rejected.result.status, 0);
    assert.match(rejected.result.stderr, /密码不能与账号相同/);
    assert.equal(await captureExists(rejected.captureFile), false);
  }

  // A missing or too-short pepper is an actionable configuration error; the
  // CLI must not write an unpeppered legacy record for a new reset.
  for (const [label, extraEnv, expected] of [
    ['missing pepper', {}, /ADMIN_PASSWORD_PEPPER/],
    ['short pepper', { ADMIN_PASSWORD_PEPPER: 'too-short' }, /ADMIN_PASSWORD_PEPPER/],
  ]) {
    const rejected = runReset({
      env: {
        NIE_SLA_ADMIN_USERNAME: 'reset.owner',
        NIE_SLA_ADMIN_PASSWORD: password,
        ...extraEnv,
      },
    });
    assert.notEqual(rejected.result.status, 0, label);
    assert.match(rejected.result.stderr, /重置失败/, label);
    assert.match(rejected.result.stderr, expected, label);
    assert.equal(`${rejected.result.stdout}\n${rejected.result.stderr}`.includes(password), false, label);
    assert.equal(await captureExists(rejected.captureFile), false, label);
  }

  // The new-prefix pepper alias also works with the legacy password variable.
  {
    const accepted = runReset({
      env: {
        NSTATUS_ADMIN_USERNAME: 'reset.owner',
        NSTATUS_ADMIN_PASSWORD: password,
        NIE_SLA_ADMIN_PASSWORD_PEPPER: pepper,
      },
    });
    assert.equal(accepted.result.status, 0, accepted.result.stderr);
    assert.equal(await captureExists(accepted.captureFile), true);
  }

  // The CLI honors the same paid/hardened iteration profile as the Worker.
  {
    const paid = runReset({
      env: {
        NIE_SLA_ADMIN_USERNAME: 'reset.owner',
        NIE_SLA_ADMIN_PASSWORD: password,
        ADMIN_PASSWORD_PEPPER: pepper,
        ADMIN_PASSWORD_PROFILE: 'paid',
      },
    });
    assert.equal(paid.result.status, 0, paid.result.stderr);
    const paidCapture = JSON.parse(await readFile(paid.captureFile, 'utf8'));
    const match = paidCapture.sql.match(/VALUES \('admin_credentials_v1', '(\{.*?\})', \d+\)/);
    assert.ok(match);
    const record = JSON.parse(match[1]);
    assert.equal(record.version, 2);
    assert.equal(record.iterations, 600_000);
    assert.equal(record.prehash, 'hmac-sha256');
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}

console.log('admin reset tests passed');
