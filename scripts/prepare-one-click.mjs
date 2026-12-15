import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from './jsonc.mjs';
import { assertSumsManifestPinned } from './release-pins.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frontendRoot = path.join(root, 'frontend');
const outputRoot = path.join(root, 'dist-one-click');
const repository = '3257085208/NIE-SLA';
const excluded = new Set([
  '.git', '.gitattributes', '.github', '.gitignore', '.wrangler', 'AGENTS.md', 'README.md', '_redirects',
  'functions', 'node_modules', 'package.json', 'pnpm-lock.yaml', 'tests', 'bin',
]);

await assertDirectory(frontendRoot);
await rm(outputRoot, { recursive: true, force: true });
await mkdir(outputRoot, { recursive: true });
for (const relative of trackedFrontendFiles()) {
  if (relative.split('/').some(part => excluded.has(part))) continue;
  const source = path.join(frontendRoot, ...relative.split('/'));
  const target = path.join(outputRoot, ...relative.split('/'));
  if (!(await stat(source).catch(() => null))?.isFile()) continue;
  await mkdir(path.dirname(target), { recursive: true });
  await cp(source, target);
}
await cp(path.join(root, 'update-manifest.json'), path.join(outputRoot, 'update-manifest.json'));
await prepareAgentRelease(path.join(outputRoot, 'bin'));
await ensureInternalCronSecret();
console.log(`One-click assets prepared in ${path.relative(root, outputRoot)}`);

// Internal Durable Object calls are fail-closed without INTERNAL_CRON_SECRET, so
// a fresh one-click deployment would reject Agent telemetry, probe-history
// batches, status-stream publishes and region batches. Cloudflare build
// environments get a generated secret written into the deployed config; manual
// deployments keep setting it themselves (`wrangler secret put`).
async function ensureInternalCronSecret() {
  const configPath = path.join(root, 'wrangler.jsonc');
  let config;
  try {
    config = parseJsonc(await readFile(configPath, 'utf8'));
  } catch (_) {
    return;
  }
  if (config?.vars?.INTERNAL_CRON_SECRET) return;
  const inCloudflareBuild = Boolean(process.env.WORKERS_CI || process.env.CF_PAGES || process.env.NIE_SLA_ONE_CLICK_INTERNAL_SECRET === '1');
  if (!inCloudflareBuild) {
    console.warn('one-click build: INTERNAL_CRON_SECRET is not configured; before manual deployment run "wrangler secret put INTERNAL_CRON_SECRET" so Durable Object fan-out and buffered history stay enabled.');
    return;
  }
  config.vars = { ...(config.vars || {}), INTERNAL_CRON_SECRET: randomBytes(24).toString('hex') };
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`);
  console.log('one-click build: injected INTERNAL_CRON_SECRET for internal Durable Object calls');
}

async function prepareAgentRelease(binRoot) {
  const localReleaseDir = String(process.env.NIE_SLA_AGENT_RELEASE_DIR || process.env.NSTATUS_AGENT_RELEASE_DIR || '').trim();
  if (localReleaseDir) return prepareLocalAgentRelease(binRoot, path.resolve(localReleaseDir));
  const updateManifest = JSON.parse(await readFile(path.join(root, 'update-manifest.json'), 'utf8'));
  const requestedTag = String(process.env.NIE_SLA_AGENT_RELEASE_TAG || process.env.NSTATUS_AGENT_RELEASE_TAG || '').trim();
  const releaseTag = requestedTag || String(updateManifest.agent_version || '').trim();
  if (!/^v\d+\.\d+\.\d+$/.test(releaseTag)) {
    throw new Error(`Agent release tag is invalid: ${releaseTag || '(empty)'}`);
  }
  const releaseBase = `https://github.com/${repository}/releases/download/${encodeURIComponent(releaseTag)}`;
  const version = await downloadText(`${releaseBase}/VERSION`);
  const manifest = await downloadText(`${releaseBase}/SHA256SUMS`);
  assertSumsManifestPinned(manifest, updateManifest.sums_sha256);
  const normalizedVersion = version.trim();
  if (!/^v\d+\.\d+\.\d+$/.test(normalizedVersion) || normalizedVersion !== releaseTag) {
    throw new Error(`Release VERSION mismatch: ${normalizedVersion || '(empty)'} / ${releaseTag}`);
  }

  const files = parseManifest(manifest);
  for (const required of [
    'nie-sla-agent-linux-amd64', 'nie-sla-agent-linux-arm64',
    'nstatus-metrics-linux-amd64', 'nstatus-metrics-linux-arm64',
    'jq-linux-amd64', 'jq-linux-arm64', 'jq-linux-i386', 'jq-linux-armhf', 'jq-linux-armel',
  ]) {
    if (!files.has(required)) throw new Error(`Release manifest is missing ${required}`);
  }

  await mkdir(binRoot, { recursive: true });
  await writeFile(path.join(binRoot, 'VERSION'), `${normalizedVersion}\n`);
  await writeFile(path.join(binRoot, 'SHA256SUMS'), manifest);
  for (const [name, expectedHash] of files) {
    const bytes = await downloadBytes(`${releaseBase}/${encodeURIComponent(name)}`);
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== expectedHash) throw new Error(`SHA-256 mismatch for ${name}`);
    await writeFile(path.join(binRoot, name), bytes, { mode: 0o755 });
  }
}

async function prepareLocalAgentRelease(binRoot, releaseRoot) {
  await assertDirectory(releaseRoot);
  const version = (await readFile(path.join(releaseRoot, 'VERSION'), 'utf8')).trim();
  const manifest = await readFile(path.join(releaseRoot, 'SHA256SUMS'), 'utf8');
  if (!/^v\d+\.\d+\.\d+$/.test(version)) throw new Error(`Local release VERSION is invalid: ${version || '(empty)'}`);
  const files = parseManifest(manifest);
  for (const required of [
    'nie-sla-agent-linux-amd64', 'nie-sla-agent-linux-arm64',
    'nstatus-metrics-linux-amd64', 'nstatus-metrics-linux-arm64',
    'jq-linux-amd64', 'jq-linux-arm64', 'jq-linux-i386', 'jq-linux-armhf', 'jq-linux-armel',
  ]) {
    if (!files.has(required)) throw new Error(`Local release manifest is missing ${required}`);
  }
  await mkdir(binRoot, { recursive: true });
  await writeFile(path.join(binRoot, 'VERSION'), `${version}\n`);
  await writeFile(path.join(binRoot, 'SHA256SUMS'), manifest);
  for (const [name, expectedHash] of files) {
    const bytes = await readFile(path.join(releaseRoot, name));
    const actualHash = createHash('sha256').update(bytes).digest('hex');
    if (actualHash !== expectedHash) throw new Error(`Local release SHA-256 mismatch for ${name}`);
    await writeFile(path.join(binRoot, name), bytes, { mode: 0o755 });
  }
}

function parseManifest(source) {
  const files = new Map();
  for (const line of String(source || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = line.match(/^([a-f0-9]{64})\s+\*?((?:nie-sla-agent|nstatus-metrics|jq)-[A-Za-z0-9._-]+)$/i);
    if (!match || path.basename(match[2]) !== match[2]) throw new Error(`Invalid SHA256SUMS line: ${line}`);
    files.set(match[2], match[1].toLowerCase());
  }
  if (!files.size) throw new Error('Release manifest contains no Agent binaries');
  return files;
}

async function downloadText(url) {
  return new TextDecoder().decode(await downloadBytes(url, 1_000_000));
}

async function downloadBytes(url, maxBytes = 32 * 1024 * 1024) {
  const response = await fetchWithRetry(url, { redirect: 'follow', headers: { 'user-agent': 'NIE-SLA-One-Click/1.0' } });
  if (!response.ok) throw new Error(`Release download failed: HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > maxBytes) throw new Error(`Release asset exceeds ${maxBytes} bytes`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length || bytes.length > maxBytes) throw new Error(`Release asset has invalid size: ${bytes.length}`);
  return bytes;
}

async function fetchWithRetry(url, options, maxAttempts = 5) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const response = await fetch(url, options);
      if (response.ok || !isRetryableStatus(response.status) || attempt === maxAttempts) return response;
      await response.body?.cancel().catch(() => {});
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 500 * (2 ** (attempt - 1))));
  }
  throw lastError || new Error('release request failed');
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function assertDirectory(directory) {
  const info = await stat(directory).catch(() => null);
  if (!info?.isDirectory()) throw new Error(`Missing directory: ${directory}`);
}

function trackedFrontendFiles() {
  const output = execFileSync('git', ['ls-files', '-z', '--', 'frontend'], {
    cwd: root,
    encoding: 'utf8',
  });
  return output
    .split('\0')
    .filter(relative => relative.startsWith('frontend/'))
    .map(relative => relative.slice('frontend/'.length));
}
