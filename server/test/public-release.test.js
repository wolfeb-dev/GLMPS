// The public mirror at each minor release, on the operator's approval
// (card glmps-2-0-252, spec docs/specs/glmps-2-0-252-public-mirror-at-minor.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  noteRelease, prepareDue, requestDetail, createPublicRelease, readState, PUBLIC_RELEASE_LOOP, lapsedWhileDown, DOWN_GAP_MS, REASK_MAX_TRIES,
} from '../lib/orchestration/public-release.js';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

function harness({ greens = {}, runReply = { ok: true, id: 'apr-1' }, requestReply = { ok: true, id: 'apr-req', thread_ts: '500.1', expiresAt: 9 }, releasesChannel } = {}) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  const runs = [];
  const requests = [];
  const posts = [];
  const g = { greens };
  const pr = createPublicRelease({
    stateDir,
    getGreens: () => g.greens,
    runRegistered: async (o) => { runs.push(o); return runReply; },
    requestApproval: async (o) => { requests.push(o); return requestReply; },
    mainChannel: async () => 'CMAIN',
    postMain: async (channel, text) => { posts.push({ channel, text }); return { ts: '1' }; },
    ...(releasesChannel ? { releasesChannel } : {}),
    now: () => 1_000,
  });
  const writeResult = (name, doc) => {
    fs.mkdirSync(path.join(stateDir, 'public-release'), { recursive: true });
    fs.writeFileSync(path.join(stateDir, 'public-release', name), JSON.stringify(doc));
  };
  const job = (name) => JSON.parse(fs.readFileSync(path.join(stateDir, 'public-release', name), 'utf8'));
  return { stateDir, pr, runs, requests, posts, g, writeResult, job };
}

test('a minor release sets a pending public release; a patch release does not', () => {
  const s0 = { latest: null, pending: null, prepare: null, request: null, published: null };
  const patch = noteRelease(s0, { version: '2.0.7', sha: SHA_A, bump: 'patch', cardId: 'c-1' }, 5);
  assert.deepEqual(patch.latest, { version: '2.0.7', sha: SHA_A });
  assert.equal(patch.pending, null, 'a patch release asks nothing');
  const minor = noteRelease(patch, { version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' }, 6);
  assert.deepEqual(minor.pending, { minor: '2.1', version: '2.1.0', sha: SHA_B, cardId: 'c-2', since: 6 });
  const after = noteRelease(minor, { version: '2.1.1', sha: SHA_A, bump: 'patch', cardId: 'c-3' }, 7);
  assert.equal(after.pending.version, '2.1.0', 'a later patch keeps the pending minor');
  assert.equal(after.latest.version, '2.1.1');
  assert.equal(noteRelease(s0, { version: 'junk', sha: SHA_A, bump: 'minor' }, 1).pending, null);
});

test('prepare waits for a green full-suite run on the newest release of the pending minor', () => {
  const s = noteRelease({}, { version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' }, 1);
  assert.equal(prepareDue(s, {}).due, false);
  assert.equal(prepareDue(s, { main: { sha: SHA_A } }).due, false, 'green on another commit');
  assert.deepEqual(prepareDue(s, { main: { sha: SHA_B } }), { due: true, version: '2.1.0', sha: SHA_B });
  const later = noteRelease(s, { version: '2.1.1', sha: SHA_A, bump: 'patch' }, 2);
  assert.deepEqual(prepareDue(later, { main: { sha: SHA_A } }), { due: true, version: '2.1.1', sha: SHA_A }, 'a superseded tag publishes the newer release of the same minor');
  assert.equal(prepareDue({ ...s, prepare: { version: '2.1.0' } }, { main: { sha: SHA_B } }).due, false, 'once started, never twice');
  assert.equal(prepareDue({ latest: s.latest, pending: null }, { main: { sha: SHA_B } }).due, false);
});

test('patch-only releases never start the prepare action', async () => {
  const h = harness({ greens: { main: { sha: SHA_A } } });
  h.pr.noteRelease({ version: '2.0.8', sha: SHA_A, bump: 'patch', cardId: 'c-1' });
  assert.equal((await h.pr.tick()).outcome, 'nothing-to-do');
  assert.equal(h.runs.length, 0);
  assert.equal(h.requests.length, 0);
});

test('a green minor starts prepare-public once, with the job written first', async () => {
  const h = harness({ greens: {} });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  assert.equal((await h.pr.tick()).outcome, 'nothing-to-do', 'no green run yet');
  h.g.greens = { main: { sha: SHA_B } };
  assert.equal((await h.pr.tick()).outcome, 'done');
  assert.deepEqual(h.runs, [{ action: 'prepare-public', ticketId: null, trigger: 'public-release' }]);
  assert.deepEqual(h.job('prepare-job.json'), { version: '2.1.0', sha: SHA_B });
  assert.equal((await h.pr.tick()).outcome, 'nothing-to-do');
  assert.equal(h.runs.length, 1);
});

test('a busy action leaves the prepare pending for the next tick', async () => {
  const h = harness({ greens: { main: { sha: SHA_B } }, runReply: { ok: false, reason: 'another-action-running' } });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  const r = await h.pr.tick();
  assert.equal(r.outcome, 'nothing-to-do');
  assert.equal(readState(h.stateDir).prepare, null);
});

test('a passing prepare posts one main-channel request naming the version and the changes since the last public release', async () => {
  const h = harness({ greens: { main: { sha: SHA_B } } });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await h.pr.tick();
  h.writeResult('prepare-result.json', { ok: true, version: '2.1.0', sha: SHA_B, lastPublic: '2.0.0', changelog: ['v2.1.0: Publish at minor (c-2)', 'v2.0.1: Fix a thing (c-1)'], checks: [] });
  await h.pr.onActionFinished({ action: 'prepare-public', ok: true });
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].action, 'publish-public');
  assert.equal(h.requests[0].channel, 'CMAIN');
  assert.match(h.requests[0].detail, /GLMPS v2\.1\.0/);
  assert.match(h.requests[0].detail, /v2\.0\.0/);
  assert.match(h.requests[0].detail, /- v2\.0\.1: Fix a thing \(c-1\)/);
  assert.deepEqual(h.requests[0].bind, { version: '2.1.0', sha: SHA_B }, 'the approval is bound to the prepared version and commit');
  assert.match(h.requests[0].detail, /commit bbbbbbb/);
  assert.deepEqual(h.job('publish-job.json'), { version: '2.1.0', sha: SHA_B, requestId: 'apr-req', lastPublic: '2.0.0' });
  assert.equal(h.posts.length, 0);
  await h.pr.onActionFinished({ action: 'prepare-public', ok: true });
  assert.equal(h.requests.length, 1, 'a repeated finish does not ask twice');
});

test('a failed check stops before any request and posts the reason in the main channel', async () => {
  const h = harness({ greens: { main: { sha: SHA_B } } });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await h.pr.tick();
  h.writeResult('prepare-result.json', { ok: false, version: '2.1.0', step: 'scan', reason: 'private-text scan: 1 hit in docs/x.md' });
  await h.pr.onActionFinished({ action: 'prepare-public', ok: false, result: { error: 'private-text scan: 1 hit in docs/x.md' } });
  assert.equal(h.requests.length, 0);
  assert.equal(h.posts.length, 1);
  assert.match(h.posts[0].text, /GLMPS v2\.1\.0 was not offered for public release: private-text scan: 1 hit/);
  assert.equal(fs.existsSync(path.join(h.stateDir, 'public-release', 'publish-job.json')), false);
});

test('a finished publish clears the pending release; a failed one keeps it for a re-ask', async () => {
  const h = harness({ greens: { main: { sha: SHA_B } } });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await h.pr.tick();
  h.writeResult('prepare-result.json', { ok: true, version: '2.1.0', sha: SHA_B, lastPublic: '2.0.0', changelog: [] });
  await h.pr.onActionFinished({ action: 'prepare-public', ok: true });
  await h.pr.onActionFinished({ action: 'publish-public', ok: false, result: { error: 'identity check failed' } });
  assert.equal(readState(h.stateDir).pending.version, '2.1.0');
  assert.equal(readState(h.stateDir).request.failed.reason, 'identity check failed', 'the failure is remembered for the releases answer');
  const re = await h.pr.reask();
  assert.equal(readState(h.stateDir).request.failed, undefined, 'a re-ask clears the failure');
  assert.equal(re.ok, true);
  assert.equal(h.requests.length, 2, 're-ask posts the same prepared version again');
  await h.pr.onActionFinished({ action: 'publish-public', ok: true });
  const s = readState(h.stateDir);
  assert.equal(s.pending, null);
  assert.equal(s.published.version, '2.1.0');
  assert.equal((await h.pr.reask()).ok, false, 'nothing left to ask');
});

test('re-ask after a failed prepare starts prepare again', async () => {
  const h = harness({ greens: { main: { sha: SHA_B } } });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await h.pr.tick();
  h.writeResult('prepare-result.json', { ok: false, version: '2.1.0', reason: 'mirror tests: 1 failed' });
  await h.pr.onActionFinished({ action: 'prepare-public', ok: false });
  const re = await h.pr.reask();
  assert.equal(re.ok, true);
  assert.equal(h.runs.length, 2);
});

test('requestDetail caps the change list at 15 lines', () => {
  const changelog = Array.from({ length: 20 }, (_, i) => `v2.0.${i}: change ${i}`);
  const text = requestDetail({ version: '2.1.0', lastPublic: '2.0.0', changelog });
  assert.equal(text.split('\n').filter((l) => l.startsWith('- ')).length, 15);
  assert.match(text, /and 5 more/);
  assert.match(requestDetail({ version: '2.1.0', lastPublic: null, changelog: [] }), /no earlier public release/);
});

test('the loop spec is a registered-loop shape', () => {
  assert.equal(PUBLIC_RELEASE_LOOP.name, 'public-release');
  assert.ok(PUBLIC_RELEASE_LOOP.trigger.everyMs > 0);
  assert.ok(PUBLIC_RELEASE_LOOP.about.why);
});

// Operator rule 2026-12-01: a window missed while the machine was off reopens on the next start.
test('a request that expired while the machine was down is posted again on the first tick after start', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  const clock = { t: 0 };
  const requests = [];
  const status = { value: 'pending' };
  const DAY = 24 * 3_600_000;
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({ main: { sha: SHA_B } }),
    runRegistered: async () => ({ ok: true, id: 'apr-prep' }),
    requestApproval: async (o) => { requests.push(o); return { ok: true, id: `apr-${requests.length}`, thread_ts: `t${requests.length}`, expiresAt: clock.t + DAY }; },
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => status.value, now: () => clock.t,
  });
  pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await pr.tick();
  fs.writeFileSync(path.join(stateDir, 'public-release', 'prepare-result.json'), JSON.stringify({ ok: true, version: '2.1.0', sha: SHA_B, lastPublic: '2.0.0', changelog: [] }));
  await pr.onActionFinished({ action: 'prepare-public', ok: true });
  assert.equal(requests.length, 1);

  clock.t = 2 * 3_600_000;
  await pr.tick();
  assert.equal(requests.length, 1, 'still inside the window');

  clock.t = 30 * 3_600_000; // machine off from hour 2 to hour 30; the window ended at hour 24
  status.value = 'expired';
  const r = await pr.tick();
  assert.equal(r.outcome, 'done');
  assert.equal(r.result.reasked, '2.1.0');
  assert.equal(requests.length, 2, 're-notified with a fresh window');
  assert.equal(readState(stateDir).request.id, 'apr-2');
  status.value = 'pending';
  assert.equal(pr.check(r.result).ok, true);

  clock.t += 5 * 60_000;
  await pr.tick();
  assert.equal(requests.length, 2, 'only once');
});

// Card glmps-2-0-253: SCUT starts after the loops, so the first re-ask after a start can fail.
test('a lapsed-while-down re-ask that fails is retried on the next tick, then stops once it succeeds', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  const clock = { t: 0 };
  const requests = [];
  const status = { value: 'pending' };
  const scut = { up: true };
  const DAY = 24 * 3_600_000;
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({ main: { sha: SHA_B } }),
    runRegistered: async () => ({ ok: true, id: 'apr-prep' }),
    requestApproval: async (o) => {
      if (!scut.up) return { ok: false, reason: 'scut-not-running' };
      requests.push(o);
      return { ok: true, id: `apr-${requests.length}`, thread_ts: `t${requests.length}`, expiresAt: clock.t + DAY };
    },
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => status.value, now: () => clock.t,
  });
  pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await pr.tick();
  fs.writeFileSync(path.join(stateDir, 'public-release', 'prepare-result.json'), JSON.stringify({ ok: true, version: '2.1.0', sha: SHA_B, lastPublic: '2.0.0', changelog: [] }));
  await pr.onActionFinished({ action: 'prepare-public', ok: true });
  assert.equal(requests.length, 1);

  clock.t = 30 * 3_600_000;
  status.value = 'expired';
  scut.up = false;
  const failed = await pr.tick();
  assert.equal(failed.outcome, 'nothing-to-do');
  assert.equal(failed.result.reason, 'scut-not-running');
  assert.equal(requests.length, 1);

  clock.t += 5 * 60_000; // the gap since the last tick is now short
  scut.up = true;
  const r = await pr.tick();
  assert.equal(r.outcome, 'done', 'the re-ask is still due after a failed attempt');
  assert.equal(r.result.reasked, '2.1.0');
  assert.equal(requests.length, 2);

  status.value = 'pending';
  clock.t += 5 * 60_000;
  await pr.tick();
  assert.equal(requests.length, 2, 'only once after it succeeds');
});

test('a failed re-ask is not retried once the request was approved', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  fs.mkdirSync(path.join(stateDir, 'public-release'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'public-release', 'state.json'), JSON.stringify({ pending: { minor: '2.1', version: '2.1.0' }, request: { id: 'apr-1', version: '2.1.0', expiresAt: 10 }, aliveTs: 100, reaskDue: true }));
  fs.writeFileSync(path.join(stateDir, 'public-release', 'prepare-result.json'), JSON.stringify({ ok: true, version: '2.1.0', sha: SHA_B }));
  const requests = [];
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({}), runRegistered: async () => ({ ok: false }),
    requestApproval: async (o) => { requests.push(o); return { ok: true, id: 'apr-2' }; },
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => 'used', now: () => 200,
  });
  await pr.tick();
  assert.equal(requests.length, 0);
});

// Card glmps-2-0-255: a refusal that will not clear by itself must fail the loop, and the retries end.
function lapsedState(stateDir, extra = {}) {
  fs.mkdirSync(path.join(stateDir, 'public-release'), { recursive: true });
  fs.writeFileSync(path.join(stateDir, 'public-release', 'state.json'), JSON.stringify({
    pending: { minor: '2.1', version: '2.1.0', sha: SHA_B }, latest: { version: '2.1.0', sha: SHA_B },
    prepare: { version: '2.1.0', sha: SHA_B, finished: { ok: true } },
    request: { id: 'apr-1', version: '2.1.0', expiresAt: 10 }, aliveTs: 5, ...extra,
  }));
  fs.writeFileSync(path.join(stateDir, 'public-release', 'prepare-result.json'), JSON.stringify({ ok: true, version: '2.1.0', sha: SHA_B }));
}

test('a re-ask the approvals module keeps refusing fails the loop each time and stops after REASK_MAX_TRIES', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  lapsedState(stateDir);
  const clock = { t: DOWN_GAP_MS + 100 };
  const asks = []; const misses = [];
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({}), runRegistered: async () => ({ ok: false }),
    requestApproval: async (o) => { asks.push(o); return { ok: false, reason: 'unknown-action' }; },
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => 'expired', now: () => clock.t, reportMiss: (_, m) => misses.push(m),
  });
  for (let i = 1; i <= REASK_MAX_TRIES; i++) {
    await assert.rejects(pr.tick(), /re-ask refused: unknown-action/);
    assert.equal(asks.length, i);
    assert.equal(readState(stateDir).reaskDue, i < REASK_MAX_TRIES, `retry still due after try ${i}`);
    clock.t += 5 * 60_000;
  }
  const after = await pr.tick();
  assert.equal(after.outcome, 'nothing-to-do');
  assert.equal(asks.length, REASK_MAX_TRIES, 'no retry after giving up');
  assert.equal(readState(stateDir).reaskTries, 0);
  assert.equal(misses.length, REASK_MAX_TRIES);
});

test('a transient refusal (SCUT not up yet) waits quietly, but fails once the tries run out', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  lapsedState(stateDir);
  const clock = { t: DOWN_GAP_MS + 100 };
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({}), runRegistered: async () => ({ ok: false }),
    requestApproval: async () => ({ ok: false, reason: 'scut-not-running' }),
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => 'expired', now: () => clock.t,
  });
  for (let i = 1; i < REASK_MAX_TRIES; i++) {
    const r = await pr.tick();
    assert.equal(r.outcome, 'nothing-to-do');
    assert.equal(r.result.reason, 'scut-not-running');
    clock.t += 5 * 60_000;
  }
  await assert.rejects(pr.tick(), /re-ask refused: scut-not-running/);
  assert.equal(readState(stateDir).reaskDue, false);
});

test('a refused re-ask still lets the tick start a prepare that is due', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  // A newer patch on the pending minor with no prepare yet, while an old request's retry is still due.
  lapsedState(stateDir, { prepare: null, reaskDue: true });
  const runs = [];
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({ main: { sha: SHA_B } }),
    runRegistered: async (o) => { runs.push(o); return { ok: true, id: 'run-1' }; },
    requestApproval: async () => ({ ok: false, reason: 'scut-not-running' }),
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => 'expired', now: () => 1_000,
  });
  const r = await pr.tick();
  assert.equal(r.outcome, 'done');
  assert.equal(r.result.started, '2.1.0');
  assert.equal(runs.length, 1);
  assert.equal(readState(stateDir).reaskDue, true, 'the re-ask is still remembered');
});

test('a hard re-ask refusal on a tick that starts a prepare still fails the loop, and the prepare still starts', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  lapsedState(stateDir, { prepare: null, reaskDue: true });
  const runs = [];
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({ main: { sha: SHA_B } }),
    runRegistered: async (o) => { runs.push(o); return { ok: true, id: 'run-1' }; },
    requestApproval: async () => ({ ok: false, reason: 'unknown-action' }),
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => 'expired', now: () => 1_000,
  });
  await assert.rejects(pr.tick(), /re-ask refused: unknown-action/);
  assert.equal(runs.length, 1, 'the due prepare was started');
  assert.equal(readState(stateDir).prepare.version, '2.1.0');
});

test('a successful re-ask clears the try count', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'public-release-'));
  lapsedState(stateDir, { reaskDue: true, reaskTries: 2 });
  const pr = createPublicRelease({
    stateDir, getGreens: () => ({}), runRegistered: async () => ({ ok: false }),
    requestApproval: async () => ({ ok: true, id: 'apr-2' }),
    mainChannel: async () => 'CMAIN', postMain: async () => ({}),
    requestStatus: () => 'expired', now: () => 1_000,
  });
  const r = await pr.tick();
  assert.equal(r.outcome, 'done');
  assert.equal(readState(stateDir).reaskTries, 0);
});

test('a window that lapses while the machine is up is not re-asked, and an approved one never is', () => {
  const req = { id: 'a', version: '2.1.0', expiresAt: 100 };
  assert.equal(lapsedWhileDown({ request: req, aliveTs: 90 }, 120), false, 'up at expiry');
  assert.equal(lapsedWhileDown({ request: req, aliveTs: 50 }, 50 + DOWN_GAP_MS + 1), true);
  assert.equal(lapsedWhileDown({ request: req, aliveTs: 50 }, 50 + DOWN_GAP_MS + 1, () => 'used'), false);
  assert.equal(lapsedWhileDown({ request: null, aliveTs: 50 }, 1e9), false);
});

// Card glmps-2-0-259: requests and failures go to the standing releases channel.
async function preparedHarness(releasesChannel, result) {
  const h = harness({ greens: { main: { sha: SHA_B } }, releasesChannel });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await h.pr.tick();
  h.writeResult('prepare-result.json', result);
  await h.pr.onActionFinished({ action: 'prepare-public', ok: result.ok, result: result.ok ? {} : { error: result.reason } });
  return h;
}

test('the request and a prepare failure post in the releases channel when there is one', async () => {
  const ok = await preparedHarness(async () => 'CREL', { ok: true, version: '2.1.0', sha: SHA_B, lastPublic: '2.0.0', changelog: [], checks: [] });
  assert.equal(ok.requests[0].channel, 'CREL');
  const bad = await preparedHarness(async () => 'CREL', { ok: false, version: '2.1.0', reason: 'scan refused' });
  assert.equal(bad.posts[0].channel, 'CREL');
});

test('a releases channel that cannot be made falls back to the main channel', async () => {
  const h = await preparedHarness(async () => { throw new Error('missing_scope'); }, { ok: true, version: '2.1.0', sha: SHA_B, lastPublic: '2.0.0', changelog: [], checks: [] });
  assert.equal(h.requests[0].channel, 'CMAIN');
});

// Batched review glmps-2-0-261: a run for an earlier request that fails after a
// re-ask must not mark the fresh, unapproved request as failed.
test('a failed publish from an earlier request leaves the re-asked request pending', async () => {
  const requestReply = { ok: true, id: 'apr-old', thread_ts: '500.1', expiresAt: 9 };
  const h = harness({ greens: { main: { sha: SHA_B } }, requestReply });
  h.pr.noteRelease({ version: '2.1.0', sha: SHA_B, bump: 'minor', cardId: 'c-2' });
  await h.pr.tick();
  h.writeResult('prepare-result.json', { ok: true, version: '2.1.0', sha: SHA_B, lastPublic: '2.0.0', changelog: [] });
  await h.pr.onActionFinished({ action: 'prepare-public', ok: true });
  requestReply.id = 'apr-new';
  assert.equal((await h.pr.reask()).ok, true);
  await h.pr.onActionFinished({ action: 'publish-public', requestId: 'apr-old', ok: false, result: { error: 'identity check failed' } });
  assert.equal(readState(h.stateDir).request.id, 'apr-new');
  assert.equal(readState(h.stateDir).request.failed, undefined, 'the stale failure does not land on the new request');
  await h.pr.onActionFinished({ action: 'publish-public', requestId: 'apr-new', ok: false, result: { error: 'push rejected' } });
  assert.equal(readState(h.stateDir).request.failed.reason, 'push rejected', 'its own run still records the failure');
});
