import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bumpKind, requestRelease } from '../lib/orchestration/release-version.js';

test('a feature card raises the minor number, every other class the patch number', () => {
  assert.equal(bumpKind('feature'), 'minor');
  for (const c of ['debug', 'docs', 'ops', 'refactor', 'ui', 'other', undefined]) assert.equal(bumpKind(c), 'patch');
});

const mr = { repo: 'wolfeb-dev/glmps-2.0', base: 'main', number: 212, prUrl: 'https://github.com/wolfeb-dev/glmps-2.0/pull/212' };
const card = { id: 'glmps-2-0-214', title: ', can we implement version numbers? raw chat text', summary: 'Delivered.' };

const mc = () => 'glmps';

function fakeRun(reply) {
  const ops = [];
  return { ops, run: async (op) => { ops.push(op); return typeof reply === 'function' ? reply(op) : reply; } };
}

test('requestRelease sends the desktop app values only: checkout, repo, base, PR, card id, bump and summary, never the card title', async () => {
  const f = fakeRun({ status: 0, stdout: JSON.stringify({ ok: true, version: '2.1.0', sha: 'c'.repeat(40) }), stderr: '' });
  const r = await requestRelease({ run: f.run, repoPath: 'D:\\glmps-2.0', mr, card, taskClass: 'feature', packageName: mc });
  assert.deepEqual(r, { ok: true, version: '2.1.0', sha: 'c'.repeat(40) });
  assert.deepEqual(f.ops, [{ kind: 'release', cwd: 'D:\\glmps-2.0', repo: mr.repo, base: 'main', number: 212, cardId: card.id, bump: 'minor', summary: 'Delivered.' }]);
  assert.ok(!JSON.stringify(f.ops).includes('raw chat'), 'the card title never leaves the kernel');
});

test('requestRelease passes a skipped or failed result through and names an unreadable one', async () => {
  const skip = await requestRelease({ run: fakeRun({ status: 0, stdout: '{"ok":true,"skipped":true,"reason":"package name x is not glmps"}' }).run, repoPath: 'D:\\r', mr, card, taskClass: 'docs', packageName: mc });
  assert.deepEqual(skip, { ok: true, skipped: true, reason: 'package name x is not glmps' });
  const fail = await requestRelease({ run: fakeRun({ status: 0, stdout: '{"ok":false,"reason":"push rejected"}' }).run, repoPath: 'D:\\r', mr, card, taskClass: 'docs', packageName: mc });
  assert.deepEqual(fail, { ok: false, reason: 'push rejected' });
  const junk = await requestRelease({ run: fakeRun({ status: 1, stdout: 'not json', stderr: 'boom' }).run, repoPath: 'D:\\r', mr, card, taskClass: 'docs', packageName: mc });
  assert.equal(junk.ok, false);
  assert.match(junk.reason, /desktop app.*boom/);
});

test('a refused or unclaimed call is a named not-ok result, never a throw', async () => {
  const refused = await requestRelease({ run: async () => { throw Object.assign(new Error('refused by shell: release base must be a safe git ref'), { code: 'REFUSED' }); }, repoPath: 'D:\\r', mr, card, taskClass: 'docs', packageName: mc });
  assert.deepEqual(refused, { ok: false, reason: 'refused by shell: release base must be a safe git ref' });
  const bad = await requestRelease({ run: async () => ({ status: 0, stdout: '{}' }), repoPath: 'D:\\r', mr: { ...mr, number: undefined }, card, taskClass: 'docs', packageName: mc });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /PR number/);
});

test('a repo that does not publish releases is skipped without asking the desktop app (card glmps-2-0-251)', async () => {
  const other = { ...mr, repo: 'wolfeb-dev/other-research', number: 11 };
  for (const name of ['other-research', null]) {
    const f = fakeRun({ status: 0, stdout: '{"ok":true,"version":"9.9.9","sha":"x"}' });
    const r = await requestRelease({ run: f.run, repoPath: 'D:\\other-research', mr: other, card, taskClass: 'docs', packageName: () => name });
    assert.equal(r.ok, true);
    assert.equal(r.skipped, true);
    assert.match(r.reason, name ? /other-research does not publish releases/ : /package \(none\) does not publish releases/);
    assert.deepEqual(f.ops, [], 'no release op reaches the desktop app');
  }
});

test('the default package check reads package.json from the checkout', async () => {
  const fsm = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fsm.mkdtempSync(path.join(os.tmpdir(), 'release-pkg-'));
  try {
    const f = fakeRun({ status: 0, stdout: '{"ok":true,"version":"2.0.1","sha":"s"}' });
    const none = await requestRelease({ run: f.run, repoPath: dir, mr, card, taskClass: 'docs' });
    assert.equal(none.skipped, true);
    fsm.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'glmps' }));
    const real = await requestRelease({ run: f.run, repoPath: dir, mr, card, taskClass: 'docs' });
    assert.deepEqual(real, { ok: true, version: '2.0.1', sha: 's' });
    assert.equal(f.ops.length, 1);
  } finally { fsm.rmSync(dir, { recursive: true, force: true }); }
});

test('a desktop app built before the release action gets a rebuild instruction, not the raw refusal', async () => {
  const stale = await requestRelease({ run: async () => { throw Object.assign(new Error('refused by shell: unknown gitops kind: release'), { code: 'REFUSED' }); }, repoPath: 'D:\\r', mr, card, taskClass: 'docs', packageName: mc });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /desktop app was built before the release action.*rebuild and reinstall/);
});
