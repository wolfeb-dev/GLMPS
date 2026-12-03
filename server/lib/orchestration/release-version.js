// server/lib/orchestration/release-version.js
//
// Automatic version numbers for the merge queue (cards glmps-2-0-209 and
// glmps-2-0-216, spec docs/specs/glmps-2-0-216-release-in-shell.md). The
// kernel may not push, so after a merge it asks the desktop app for one fixed
// release action (apps/shell/src/lib/release-run.js) through the gitops
// broker, and sends values only: the checkout, repo, base, PR number, card id,
// bump kind and gate summary. The app computes the version, reads the PR title
// for the changelog, commits, pushes, tags and creates the GitHub Release.
// The card title (often the operator's chat text) never leaves the kernel.

import fs from 'node:fs';
import path from 'node:path';

// Only GLMPS's own repo publishes releases: apps/shell/src/lib/release-run.js
// skips every other package. Checking here too keeps a merge in any other repo
// from asking the desktop app at all, so an app built before the release action
// existed (it refuses the kind outright) cannot fail those merges.
export const RELEASED_PACKAGE = 'glmps';

function readPackageName(repoPath) {
  try { return JSON.parse(fs.readFileSync(path.join(repoPath, 'package.json'), 'utf8'))?.name ?? null; } catch { return null; }
}

export const bumpKind = (taskClass) => (taskClass === 'feature' ? 'minor' : 'patch');

const clip = (s) => String(s ?? '').trim().slice(0, 300);

/**
 * Ask the desktop app to release one merged PR. `run` is the gitops broker's
 * run(). Resolves { ok: true, version, sha }, { ok: true, skipped: true, reason }
 * or { ok: false, reason }; never throws. `packageName` is injectable for tests.
 */
export async function requestRelease({ run, repoPath, mr, card, taskClass, packageName = readPackageName }) {
  if (!Number.isInteger(mr?.number) || mr.number < 1) return { ok: false, reason: 'the merge request has no PR number' };
  const name = packageName(repoPath);
  if (name !== RELEASED_PACKAGE) return { ok: true, skipped: true, reason: `package ${name ?? '(none)'} does not publish releases` };
  try {
    const r = await run({
      kind: 'release', cwd: repoPath, repo: mr.repo, base: mr.base, number: mr.number,
      cardId: card?.id, bump: bumpKind(taskClass), summary: typeof card?.summary === 'string' ? card.summary.slice(0, 4000) : '',
    });
    let doc = null;
    try { doc = JSON.parse(String(r?.stdout ?? '')); } catch { doc = null; }
    if (!doc || typeof doc !== 'object' || typeof doc.ok !== 'boolean') return { ok: false, reason: `the desktop app returned no release result: ${clip(r?.stderr || r?.stdout || `exit ${r?.status}`)}` };
    if (doc.ok && doc.skipped) return { ok: true, skipped: true, reason: clip(doc.reason) };
    if (doc.ok) return { ok: true, version: String(doc.version ?? ''), sha: String(doc.sha ?? '') };
    return { ok: false, reason: clip(doc.reason) || 'release failed' };
  } catch (e) {
    if (e?.code === 'REFUSED' && /unknown gitops kind: release/i.test(e?.message ?? '')) {
      return { ok: false, reason: 'the desktop app was built before the release action (card glmps-2-0-216); rebuild and reinstall it' };
    }
    return { ok: false, reason: clip(e?.message ?? e) };
  }
}
