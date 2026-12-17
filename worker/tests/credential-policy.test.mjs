import assert from 'node:assert/strict';
import {
  CREDENTIAL_RECORD_VERSION,
  CREDENTIAL_RECORD_VERSION_LEGACY,
  DEFAULT_ADMIN_USERNAME,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  PASSWORD_ITERATIONS_FREE,
  PASSWORD_ITERATIONS_MAX,
  PASSWORD_ITERATIONS_MIN,
  PASSWORD_ITERATIONS_PAID,
  PASSWORD_POLICY_MESSAGE,
  CredentialConfigError,
  CredentialPolicyError,
  assertNewAdminCredentials,
  assertPasswordPolicy,
  constantTimeEqual,
  createAdminCredentialRecord,
  createCredentialRecord,
  envAdminUsername,
  isValidCredentialRecord,
  isValidUsername,
  normalizeUsername,
  pepperId,
  planCredentialUpgrade,
  resolveEnvAdminCredential,
  resolvePasswordIterations,
  resolvePasswordProfile,
  verifyCredentialPassword,
} from '../src/credential-policy.js';

const PASSWORD = 'Abcdef1234!x';
const PEPPER = 'policy-test-pepper-0123456789abcdef0123456789';
const OLD_PEPPER = 'policy-old-pepper-abcdef0123456789abcdef0123';
const NEW_PEPPER = 'policy-new-pepper-9876543210fedcba9876543210';

// --- username and password policy -------------------------------------------
assert.equal(MIN_PASSWORD_LENGTH, 12);
assert.equal(MAX_PASSWORD_LENGTH, 256);
assert.equal(DEFAULT_ADMIN_USERNAME, 'admin');
assert.equal(PASSWORD_POLICY_MESSAGE, '密码至少 12 位，且必须包含大写字母、小写字母、数字和特殊符号');
assert.equal(constantTimeEqual('same', 'same'), true);
assert.equal(constantTimeEqual('same', 'diff'), false);
assert.equal(constantTimeEqual('same', 'longer'), false);

assert.equal(normalizeUsername(' owner '), 'owner');
assert.equal(normalizeUsername('a'), '');
assert.equal(normalizeUsername('bad name'), '');
assert.equal(normalizeUsername('bad!'), '');
assert.equal(isValidUsername('owner.name@example-1'), true);
assert.equal(isValidUsername('x!'), false);
assert.equal(assertPasswordPolicy(PASSWORD, { username: 'owner' }), PASSWORD);
assert.equal(assertPasswordPolicy('A1!' + 'a'.repeat(253), { username: 'owner' }).length, 256);
const accepted = assertNewAdminCredentials('owner', PASSWORD, PASSWORD);
assert.deepEqual(accepted, { username: 'owner', password: PASSWORD });

for (const password of ['Abcd1!xy', 'abcdefghijkl', 'ABCDEFGHIJKL', 'Abcdefghij!x', 'Abcdefghij1x', 'Abcdef12xyz1', 'A1!' + 'a'.repeat(254)]) {
  assert.throws(
    () => assertPasswordPolicy(password, { username: 'owner' }),
    error => error instanceof CredentialPolicyError
      && error.status === 400
      && error.code === 'weak_password'
      && error.message === PASSWORD_POLICY_MESSAGE,
    `password must be rejected by policy: ${password.length} chars`,
  );
}
assert.throws(
  () => assertPasswordPolicy('Admin.Pass12', { username: 'Admin.Pass12' }),
  error => error instanceof CredentialPolicyError && error.code === 'password_equals_username' && /密码不能与账号相同/.test(error.message),
);
assert.throws(
  () => assertPasswordPolicy('aDMIN.pASS12', { username: 'Admin.Pass12' }),
  /密码不能与账号相同/,
  'the username comparison must be case-insensitive',
);
assert.throws(() => assertNewAdminCredentials('owner', PASSWORD, 'Abcdef1234!y'), /两次输入的新密码不一致/);
assert.throws(() => assertNewAdminCredentials('x!', PASSWORD, PASSWORD), /账号需为 3-64 位字母、数字或 \. _ @ -/);

// --- environment credential policy ------------------------------------------
assert.equal(envAdminUsername({}), 'admin');
assert.equal(envAdminUsername({ ADMIN_USERNAME: '  owner  ' }), 'owner');
assert.equal(envAdminUsername({ ADMIN_USERNAME: '   ' }), 'admin');
assert.equal(resolveEnvAdminCredential({}), null);
assert.deepEqual(resolveEnvAdminCredential({ ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: PASSWORD }), {
  username: 'owner',
  password: PASSWORD,
  source: 'env',
});
assert.deepEqual(resolveEnvAdminCredential({ ADMIN_TOKEN: PASSWORD }), {
  username: 'admin',
  password: PASSWORD,
  source: 'env',
});
assert.deepEqual(
  resolveEnvAdminCredential({ ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: PASSWORD, ADMIN_TOKEN: 'weak-token' }),
  { username: 'owner', password: PASSWORD, source: 'env' },
  'ADMIN_PASSWORD must win over a stale legacy ADMIN_TOKEN',
);

for (const [env, field, secret] of [
  [{ ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'W3ak!short' }, 'ADMIN_PASSWORD', 'W3ak!short'],
  [{ ADMIN_USERNAME: 'owner', ADMIN_PASSWORD: 'password' }, 'ADMIN_PASSWORD', 'password'],
  [{ ADMIN_TOKEN: 'legacy-password' }, 'ADMIN_TOKEN', 'legacy-password'],
]) {
  assert.throws(
    () => resolveEnvAdminCredential(env),
    error => error instanceof CredentialConfigError
      && error.status === 503
      && error.code === 'env_password_policy'
      && error.message.includes(field)
      && /密码策略/.test(error.message)
      && /12 位/.test(error.message)
      && !error.message.includes(secret),
    `weak environment credential must fail closed: ${field}`,
  );
}
assert.throws(
  () => resolveEnvAdminCredential({ ADMIN_USERNAME: 'Admin.Pass12', ADMIN_PASSWORD: 'Admin.Pass12' }),
  error => error instanceof CredentialConfigError && error.status === 503 && /不能与账号相同/.test(error.message),
);
assert.throws(
  () => resolveEnvAdminCredential({ ADMIN_USERNAME: 'x!', ADMIN_PASSWORD: PASSWORD }),
  error => error instanceof CredentialConfigError && error.status === 503 && error.code === 'env_username_policy' && /ADMIN_USERNAME/.test(error.message),
);

// --- iteration bounds and profiles ------------------------------------------
assert.equal(PASSWORD_ITERATIONS_MIN, 50_000);
assert.equal(PASSWORD_ITERATIONS_MAX, 1_000_000);
assert.equal(PASSWORD_ITERATIONS_FREE, 50_000);
assert.equal(PASSWORD_ITERATIONS_PAID, 600_000);
assert.equal(resolvePasswordProfile({}).name, 'free');
assert.equal(resolvePasswordProfile({ ADMIN_PASSWORD_PROFILE: 'free' }).hardened, false);
assert.equal(resolvePasswordProfile({ ADMIN_PASSWORD_PROFILE: 'paid' }).hardened, true);
assert.equal(resolvePasswordProfile({ ADMIN_PASSWORD_PROFILE: 'HARDENED' }).iterations, PASSWORD_ITERATIONS_PAID);
assert.throws(
  () => resolvePasswordProfile({ ADMIN_PASSWORD_PROFILE: 'enterprise' }),
  error => error instanceof CredentialConfigError && error.status === 503 && error.code === 'invalid_password_profile',
);
assert.equal(resolvePasswordIterations({}), PASSWORD_ITERATIONS_FREE);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'paid' }), PASSWORD_ITERATIONS_PAID);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'hardened' }), PASSWORD_ITERATIONS_PAID);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'paid', ADMIN_PASSWORD_ITERATIONS: '200000' }), 200_000);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_ITERATIONS: '600000' }), 600_000);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_ITERATIONS: '49999' }), PASSWORD_ITERATIONS_FREE);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_ITERATIONS: '1000001' }), PASSWORD_ITERATIONS_FREE);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_ITERATIONS: 'not-a-number' }), PASSWORD_ITERATIONS_FREE);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_PROFILE: 'paid', ADMIN_PASSWORD_ITERATIONS: '1' }), PASSWORD_ITERATIONS_PAID);
assert.equal(resolvePasswordIterations({ ADMIN_PASSWORD_ITERATIONS: '600000' }, { iterations: 75_000 }), 75_000);
assert.equal(resolvePasswordIterations({}, { iterations: 75_000 }), 75_000);
assert.equal(resolvePasswordIterations({}, { iterations: 1 }), PASSWORD_ITERATIONS_FREE);

// --- keyed pre-hash records, verification and validation --------------------
{
  const env = { ADMIN_PASSWORD_PEPPER: PEPPER };
  const record = await createAdminCredentialRecord('owner', PASSWORD, { env });
  assert.equal(record.version, CREDENTIAL_RECORD_VERSION);
  assert.equal(record.version, 2);
  assert.equal(record.algorithm, 'pbkdf2-sha256');
  assert.equal(record.prehash, 'hmac-sha256');
  assert.equal(record.iterations, PASSWORD_ITERATIONS_FREE);
  assert.equal(record.pepper_id, await pepperId(PEPPER));
  assert.match(record.pepper_id, /^[a-f0-9]{16}$/);
  assert.equal(isValidCredentialRecord(record), true);
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes(PASSWORD), false, 'records must never contain the plaintext password');
  assert.equal(serialized.includes(PEPPER), false, 'records must only contain the non-secret pepper id');
  assert.equal(await verifyCredentialPassword(PASSWORD, record, env), true);
  assert.equal(await verifyCredentialPassword('Wrong-Pass123!', record, env), false);

  await assert.rejects(
    createAdminCredentialRecord('owner', PASSWORD, {}),
    error => error instanceof CredentialConfigError && error.status === 503 && error.code === 'pepper_missing' && /ADMIN_PASSWORD_PEPPER/.test(error.message),
  );
  await assert.rejects(
    createAdminCredentialRecord('owner', PASSWORD, { env: { ADMIN_PASSWORD_PEPPER: 'too-short' } }),
    error => error instanceof CredentialConfigError && error.status === 503 && /ADMIN_PASSWORD_PEPPER/.test(error.message),
  );
  const reused = 'Same-Admin1!Password-0123456789abcdef';
  await assert.rejects(
    createAdminCredentialRecord('owner', reused, { env: { ADMIN_PASSWORD: reused, ADMIN_PASSWORD_PEPPER: reused } }),
    error => error instanceof CredentialConfigError && error.status === 503 && error.code === 'pepper_reused',
  );
  await assert.rejects(
    createAdminCredentialRecord('owner', 'weak', {}),
    error => error instanceof CredentialPolicyError && error.status === 400 && error.code === 'weak_password',
    'password policy errors must surface before pepper configuration errors',
  );

  await assert.rejects(
    verifyCredentialPassword(PASSWORD, record, {}),
    error => error instanceof CredentialConfigError && error.status === 503 && error.code === 'pepper_unavailable' && /ADMIN_PASSWORD_PEPPER/.test(error.message),
  );
  await assert.rejects(
    verifyCredentialPassword(PASSWORD, record, { ADMIN_PASSWORD_PEPPER: NEW_PEPPER }),
    error => error instanceof CredentialConfigError && error.status === 503 && /ADMIN_PASSWORD_PEPPER/.test(error.message),
  );
  assert.equal(
    await verifyCredentialPassword(PASSWORD, record, { PREVIOUS_ADMIN_PASSWORD_PEPPER: PEPPER }),
    true,
    'a previous pepper alone must keep existing records verifiable',
  );

  for (const bad of [
    null,
    {},
    [record],
    { ...record, version: 3 },
    { ...record, version: 2, prehash: 'sha1' },
    { ...record, version: 2, pepper_id: 'NOT-HEX' },
    { ...record, version: 2, pepper_id: undefined },
    { ...record, iterations: 49_999 },
    { ...record, iterations: 1_000_001 },
    { ...record, iterations: 50_000.5 },
    { ...record, username: ' owner' },
    { ...record, username: 'x!' },
    { ...record, algorithm: 'pbkdf2-sha1' },
    { ...record, password_hash: 'short' },
  ]) {
    assert.equal(isValidCredentialRecord(bad), false, `invalid record must be rejected: ${JSON.stringify(bad)}`);
  }
}

// --- legacy version 1 compatibility and upgrades ----------------------------
{
  const legacy = await createCredentialRecord('admin', 'legacy-password', {
    iterations: PASSWORD_ITERATIONS_FREE,
    requirePepper: false,
  });
  assert.equal(legacy.version, CREDENTIAL_RECORD_VERSION_LEGACY);
  assert.equal(legacy.version, 1);
  assert.equal('prehash' in legacy, false);
  assert.equal('pepper_id' in legacy, false);
  assert.equal(isValidCredentialRecord(legacy), true);
  assert.equal(isValidCredentialRecord({ ...legacy, version: 2 }), false);
  assert.equal(await verifyCredentialPassword('legacy-password', legacy, {}), true);
  assert.equal(await verifyCredentialPassword('wrong-password', legacy, {}), false);
  assert.equal(await verifyCredentialPassword('legacy-password', legacy, { ADMIN_PASSWORD_PEPPER: PEPPER }), true);

  const env = { ADMIN_PASSWORD_PEPPER: PEPPER };
  let plan = await planCredentialUpgrade(legacy, env);
  assert.equal(plan.needed, true);
  assert.equal(plan.version, 2);
  assert.equal(plan.iterations, PASSWORD_ITERATIONS_FREE);
  assert.equal(plan.pepper, PEPPER);
  assert.equal(plan.pepper_id, await pepperId(PEPPER));
  const upgraded = await createCredentialRecord('admin', 'legacy-password', {
    env,
    iterations: plan.iterations,
    pepper: plan.pepper,
    requirePepper: false,
  });
  assert.equal(upgraded.version, 2);
  assert.equal(upgraded.pepper_id, plan.pepper_id);
  assert.equal(await verifyCredentialPassword('legacy-password', upgraded, env), true);

  plan = await planCredentialUpgrade(legacy, {});
  assert.equal(plan.needed, false, 'a legacy record at the current plain cost has nothing to upgrade without a pepper');
  plan = await planCredentialUpgrade(legacy, { ADMIN_PASSWORD_ITERATIONS: '300000' });
  assert.equal(plan.needed, true);
  assert.equal(plan.version, 1);
  assert.equal(plan.iterations, 300_000);
  assert.equal(plan.pepper, '');
  const plainUpgraded = await createCredentialRecord('admin', 'legacy-password', {
    env: { ADMIN_PASSWORD_ITERATIONS: '300000' },
    iterations: plan.iterations,
    pepper: '',
    requirePepper: false,
  });
  assert.equal(plainUpgraded.version, 1);
  assert.equal(plainUpgraded.iterations, 300_000);
  assert.equal(await verifyCredentialPassword('legacy-password', plainUpgraded, {}), true);
}

// --- upgrade planning, profile changes and pepper rotation ------------------
{
  const env = { ADMIN_PASSWORD_PEPPER: PEPPER };
  const free = await createAdminCredentialRecord('owner', PASSWORD, { env });
  assert.equal((await planCredentialUpgrade(free, env)).needed, false);
  const paidPlan = await planCredentialUpgrade(free, { ADMIN_PASSWORD_PEPPER: PEPPER, ADMIN_PASSWORD_PROFILE: 'paid' });
  assert.equal(paidPlan.needed, true);
  assert.equal(paidPlan.version, 2);
  assert.equal(paidPlan.iterations, PASSWORD_ITERATIONS_PAID);
  const paidRecord = await createCredentialRecord('owner', PASSWORD, {
    env: { ADMIN_PASSWORD_PEPPER: PEPPER, ADMIN_PASSWORD_PROFILE: 'paid' },
    iterations: paidPlan.iterations,
    pepper: paidPlan.pepper,
    requirePepper: false,
  });
  assert.equal(paidRecord.version, 2);
  assert.equal(paidRecord.iterations, PASSWORD_ITERATIONS_PAID);
  assert.equal(await verifyCredentialPassword(PASSWORD, paidRecord, env), true);
  assert.equal((await planCredentialUpgrade(paidRecord, env)).needed, false, 'a 600k record must never be downgraded to the free target');

  const oldRecord = await createAdminCredentialRecord('owner', PASSWORD, { env: { ADMIN_PASSWORD_PEPPER: OLD_PEPPER } });
  assert.equal(await verifyCredentialPassword(PASSWORD, oldRecord, {
    ADMIN_PASSWORD_PEPPER: NEW_PEPPER,
    PREVIOUS_ADMIN_PASSWORD_PEPPER: OLD_PEPPER,
  }), true);
  const rotationPlan = await planCredentialUpgrade(oldRecord, {
    ADMIN_PASSWORD_PEPPER: NEW_PEPPER,
    PREVIOUS_ADMIN_PASSWORD_PEPPER: OLD_PEPPER,
  });
  assert.equal(rotationPlan.needed, true);
  assert.equal(rotationPlan.pepper, NEW_PEPPER);
  assert.equal(rotationPlan.pepper_id, await pepperId(NEW_PEPPER));
  const rotated = await createCredentialRecord('owner', PASSWORD, {
    env: { ADMIN_PASSWORD_PEPPER: NEW_PEPPER, PREVIOUS_ADMIN_PASSWORD_PEPPER: OLD_PEPPER },
    iterations: rotationPlan.iterations,
    pepper: rotationPlan.pepper,
    requirePepper: false,
  });
  assert.equal(rotated.pepper_id, rotationPlan.pepper_id);
  assert.equal(await verifyCredentialPassword(PASSWORD, rotated, { ADMIN_PASSWORD_PEPPER: NEW_PEPPER }), true);
  await assert.rejects(
    verifyCredentialPassword(PASSWORD, rotated, { ADMIN_PASSWORD_PEPPER: OLD_PEPPER }),
    error => error instanceof CredentialConfigError && error.status === 503,
  );
  assert.equal((await planCredentialUpgrade(oldRecord, { PREVIOUS_ADMIN_PASSWORD_PEPPER: OLD_PEPPER })).needed, false);
  assert.equal((await planCredentialUpgrade(rotated, { ADMIN_PASSWORD_PEPPER: NEW_PEPPER })).needed, false);
}

console.log('credential policy tests passed');
