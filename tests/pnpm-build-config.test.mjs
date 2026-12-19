import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const workspace = readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8');
const workflows = ['public-ci.yml', 'nie-sla-update.yml']
  .map(name => readFileSync(path.join(root, '.github', 'workflows', name), 'utf8'));

const pins = workflows.flatMap(source => [...source.matchAll(/pnpm\/action-setup@[0-9a-f]{40}[^\n]*\n[\s\S]{0,220}?version:\s*([0-9]+\.[0-9]+\.[0-9]+)/g)]
  .map(match => match[1]));
assert.ok(pins.length >= 2, 'both workflows must pin pnpm');
const before = (version, minimum) => {
  const left = version.split('.').map(Number);
  const right = minimum.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index];
  }
  return false;
};

// allowBuilds was introduced in pnpm 10.26.0. Older pinned releases silently
// ignore it and report "Ignored build scripts: esbuild, workerd".
if (pins.some(version => before(version, '10.26.0'))) {
  assert.doesNotMatch(workspace, /^allowBuilds:/m,
    `pnpm ${pins.join('/')} does not understand allowBuilds; use onlyBuiltDependencies or upgrade every workflow pin`);
  const block = workspace.match(/^onlyBuiltDependencies:\s*\n((?:[ \t]+-[^\n]*\n?)+)/m)?.[1] || '';
  for (const dependency of ['esbuild', 'sharp', 'workerd']) {
    assert.match(block, new RegExp(`^[ \\t]+-[ \\t]+${dependency}[ \\t]*$`, 'm'),
      `${dependency} must be an explicitly approved dependency build for the pinned pnpm`);
  }
}

console.log(`pnpm build configuration compatible with workflows (${pins.join(', ')})`);
