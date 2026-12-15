// Supply-chain regression guard for NIE-P3-06 / issue #5.
//
// GitHub Actions tags are mutable, so every third-party action used by the
// repository workflows must be pinned to the full 40-character commit SHA it
// was audited at, with a trailing `# vX` comment recording the upstream tag.
// Local actions and local reusable workflows (`./...`) stay allowed.
//
// This check is intentionally dependency-free and offline; refreshing a pin is
// a deliberate code change that re-resolves the upstream tag and updates the
// comment alongside the SHA.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const workflowDirs = [
  { dir: path.join(root, '.github', 'workflows'), prefix: '.github/workflows' },
  { dir: path.join(root, 'frontend', '.github', 'workflows'), prefix: 'frontend/.github/workflows' },
];
const workflowFiles = workflowDirs.flatMap(({ dir, prefix }) => {
  if (!readdirSync(dir, { withFileTypes: true }).length) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => ({ dir, file: entry.name, label: `${prefix}/${entry.name}` }));
}).sort((a, b) => a.label.localeCompare(b.label));
assert.ok(workflowFiles.length > 0, 'no workflow files found under .github/workflows');

// A `uses:` mapping entry (a step action or a job-level reusable workflow
// call), optionally written as the first key of a sequence item.
const usesLine = /^\s*(?:-\s+)?uses:\s*(.*?)\s*$/;
const fullCommitSha = /^[0-9a-f]{40}$/;
const pinnedAction = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*)@([^@\s]+)$/;
const versionComment = /^v\d+(?:\.\d+)*$/;
const digestPinnedImage = /^docker:\/\/\S+@sha256:[0-9a-f]{64}$/;

const references = [];
const violations = [];

for (const { dir, file, label: fileLabel } of workflowFiles) {
  const lines = readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/u);
  lines.forEach((line, index) => {
    const match = usesLine.exec(line);
    if (!match) return;
    const location = `${fileLabel}:${index + 1}`;
    const raw = match[1];
    const commentIndex = raw.indexOf('#');
    const reference = (commentIndex === -1 ? raw : raw.slice(0, commentIndex)).trim();
    const comment = commentIndex === -1 ? '' : raw.slice(commentIndex + 1).trim();

    // Local actions and reusable workflows live in this repository: their
    // content is pinned by the checked-out commit itself.
    if (reference.startsWith('./')) {
      references.push({ location, reference, local: true });
      return;
    }
    if (reference.startsWith('docker://')) {
      references.push({ location, reference, local: false });
      if (!digestPinnedImage.test(reference)) {
        violations.push(`${location} ${reference}: container actions must be pinned by @sha256 digest`);
      }
      return;
    }

    const parsed = pinnedAction.exec(reference);
    if (!parsed || !fullCommitSha.test(parsed[2])) {
      violations.push(`${location} ${reference}: expected owner/repo@<40-char commit SHA> # vX`);
      return;
    }
    references.push({ location, reference, local: false, action: parsed[1], sha: parsed[2], tag: comment });
    if (!versionComment.test(comment)) {
      violations.push(`${location} ${reference}: missing "# vX" tag comment next to the pinned SHA`);
    }
  });
}

assert.ok(
  references.some((entry) => !entry.local),
  'expected at least one third-party action reference in .github/workflows',
);
assert.deepEqual(
  violations,
  [],
  `floating or malformed GitHub Actions references found:\n${violations.join('\n')}`,
);

const pinned = references.filter((entry) => !entry.local).length;
console.log(`workflow action pin check passed (${pinned} third-party references across ${workflowFiles.length} workflow files)`);
