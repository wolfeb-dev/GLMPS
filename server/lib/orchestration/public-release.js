// server/lib/orchestration/public-release.js
//
// The public mirror at each minor release, on the operator's approval (card
// glmps-2-0-252, spec docs/specs/glmps-2-0-252-public-mirror-at-minor.md).
// The kernel only decides and asks: a minor release becomes `pending`; once a
// green full-suite run is on that release, the `prepare-public` action builds
// and checks the export; a pass posts the `publish-public` approval request in
// the main channel. Both actions run as operator-login scheduled tasks, so
// nothing here pushes, and no agent can start either one.
import fs from 'node:fs';
import path from 'node:path';

export const PUBLIC_REPO = 'wolfeb-dev/glmps';
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const MAX_LINES = 15;
const DIR = 'public-release';

export const PUBLIC_RELEASE_LOOP = Object.freeze({
  name: 'public-release',
  trigger: { everyMs: 5 * 60_000 },
  ceiling: { maxAttempts: 1, maxModelCalls: 0, timeoutMs: 60_000 },
  sla: { maxAgeMs: 60 * 60_000 },
  about: { group: 'ship', why: 'A minor release is offered for the public repo once its full suite is green', produces: 'Prepare runs, one approval request per minor', steers: [] },
});

export function minorOf(version) {
  const m = SEMVER.exec(String(version ?? ''));
  return m ? `${m[1]}.${m[2]}` : null;
}

const EMPTY = Object.freeze({ latest: null, pending: null, prepare: null, request: null, published: null });

const fileIn = (stateDir, name) => path.join(stateDir, DIR, name);

export function readState(stateDir) {
  try { return { ...EMPTY, ...JSON.parse(fs.readFileSync(fileIn(stateDir, 'state.json'), 'utf8')) }; } catch { return { ...EMPTY }; }
}

function writeJson(stateDir, name, doc) {
  const f = fileIn(stateDir, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2));
  fs.renameSync(tmp, f);
}

function readJson(stateDir, name) {
  try { return JSON.parse(fs.readFileSync(fileIn(stateDir, name), 'utf8')); } catch { return null; }
}

/** Every release moves `latest`; only a minor bump opens a pending public release. Pure. */
export function noteRelease(state, { version, sha, bump, cardId } = {}, now = Date.now()) {
  const s = { ...EMPTY, ...state };
  const minor = minorOf(version);
  if (!minor || !/^[0-9a-f]{7,40}$/i.test(String(sha ?? ''))) return s;
  const next = { ...s, latest: { version, sha } };
  if (bump !== 'minor') return next;
  return { ...next, pending: { minor, version, sha, cardId: cardId ?? null, since: now }, prepare: null, request: null };
}

/** Prepare once, on the newest release of the pending minor, when a full-suite run is green on it. Pure. */
export function prepareDue(state, greens = {}) {
  const { pending, latest, prepare } = state ?? {};
  if (!pending) return { due: false, reason: 'no pending minor release' };
  if (prepare) return { due: false, reason: `prepare already started for v${prepare.version}` };
  if (!latest || minorOf(latest.version) !== pending.minor) return { due: false, reason: 'the newest release is not on the pending minor' };
  const green = Object.values(greens ?? {}).some((g) => g?.sha === latest.sha);
  if (!green) return { due: false, reason: `waiting for a green full-suite run on v${latest.version}` };
  return { due: true, version: latest.version, sha: latest.sha };
}

// Three missed 5-minute ticks: the kernel (or the machine) was not running.
export const DOWN_GAP_MS = 15 * 60_000;

/**
 * Operator rule (2026-12-01): an approval window that ran out while the machine
 * was off is opened again, and re-notified, on the next start. True when the
 * request is unapproved and expired and its expiry fell in a heartbeat gap. Pure.
 */
export function lapsedWhileDown(state, t, statusOf = () => null) {
  const req = state?.request;
  const alive = state?.aliveTs;
  if (!req || !Number.isFinite(req.expiresAt) || !Number.isFinite(alive)) return false;
  if (statusOf(req.id) === 'used') return false;
  return req.expiresAt <= t && req.expiresAt > alive && t - alive > DOWN_GAP_MS;
}

// A refused re-ask is retried on later ticks at most this many times in all.
// Only SCUT not being up yet (it starts after the loops, and until then the main
// channel also reads as missing, which is why no-main-channel is quiet too) is
// expected to clear by itself; every other refusal, and the last try of any,
// fails the loop. A channel that is missing for good therefore alerts about 10
// minutes late. Once the cap is hit nothing re-asks on its own again (aliveTs
// has moved past the old expiry, so lapsedWhileDown no longer matches): the
// loop alert is the operator's cue to fix the cause and POST the re-ask.
export const REASK_MAX_TRIES = 3;
const TRANSIENT_REFUSALS = new Set(['scut-not-running', 'no-main-channel']);

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The approval request's detail block: the version and the changes since the last public release. */
export function requestDetail({ version, sha, lastPublic, changelog = [] }) {
  const at = /^[0-9a-f]{7,40}$/i.test(String(sha ?? '')) ? ` (commit ${String(sha).slice(0, 7)})` : '';
  const lines = (Array.isArray(changelog) ? changelog : []).map(oneLine).filter(Boolean);
  const head = lastPublic
    ? `GLMPS v${version}${at} is ready for the public repo ${PUBLIC_REPO} (last public release v${lastPublic}). Changes since then:`
    : `GLMPS v${version}${at} is ready for the public repo ${PUBLIC_REPO} (no earlier public release). Changes:`;
  const shown = lines.slice(0, MAX_LINES).map((l) => `- ${l}`);
  if (lines.length > MAX_LINES) shown.push(`and ${lines.length - MAX_LINES} more in CHANGELOG.md`);
  if (!lines.length) shown.push('- (no changelog entries found)');
  return [head, ...shown].join('\n');
}

export function failureText(version, reason) {
  return `:x: GLMPS v${version ?? '?'} was not offered for public release: ${oneLine(reason) || 'the prepare run failed'}. Fix it and ask any agent to re-ask (POST /api/public-release/reask).`;
}

/**
 * The stateful seam server.js wires. Every dependency is injected.
 * runRegistered/requestApproval are the approvals module's; postMain(channel, text) posts a top-level message.
 */
export function createPublicRelease({ stateDir, getGreens, runRegistered, requestApproval, mainChannel, postMain, releasesChannel = null, requestStatus = () => null, now = Date.now, reportMiss = () => {} }) {
  const load = () => readState(stateDir);
  const save = (s) => writeJson(stateDir, 'state.json', s);

  // Card glmps-2-0-259: the standing releases channel, else the main channel.
  async function releaseChannel() {
    if (releasesChannel) {
      try { const id = await releasesChannel(); if (id) return id; }
      catch (e) { reportMiss('public-release', `no releases channel, asking in the main channel: ${e?.message ?? e}`); }
    }
    return mainChannel();
  }

  function onRelease(r) {
    save(noteRelease(load(), r, now()));
  }

  async function startPrepare(s, d) {
    writeJson(stateDir, 'prepare-job.json', { version: d.version, sha: d.sha });
    const r = await runRegistered({ action: 'prepare-public', ticketId: null, trigger: 'public-release' });
    if (!r?.ok) return { outcome: 'nothing-to-do', result: { waiting: r?.reason ?? 'not started' } };
    save({ ...load(), prepare: { version: d.version, sha: d.sha, startedTs: now(), runId: r.id ?? null, finished: null } });
    return { outcome: 'done', result: { started: d.version } };
  }

  /**
   * The loop's maker. A refused re-ask throws, which the registry records as
   * failed:<reason>, so its alert and diagnosis card can fire.
   */
  async function tick() {
    const t = now();
    const before = load();
    // aliveTs moves on every tick, so a re-ask that fails (SCUT starts after the
    // loops) is remembered in reaskDue until one succeeds, the request is used,
    // or REASK_MAX_TRIES attempts have been refused.
    const retry = before.reaskDue === true && before.request && requestStatus(before.request.id) !== 'used';
    save({ ...before, aliveTs: t, reaskDue: false });
    let refused = null;
    if (retry || lapsedWhileDown(before, t, requestStatus)) {
      const prep = readJson(stateDir, 'prepare-result.json');
      if (prep?.ok && prep.version === before.request.version) {
        const r = await ask(load(), prep);
        if (r.ok) return { outcome: 'done', result: { reasked: prep.version } };
        const tries = (Number(before.reaskTries) || 0) + 1;
        const giveUp = tries >= REASK_MAX_TRIES;
        save({ ...load(), reaskDue: !giveUp, reaskTries: giveUp ? 0 : tries });
        refused = { reason: r.reason, quiet: !giveUp && TRANSIENT_REFUSALS.has(r.reason) };
      }
    }
    const s = load();
    const d = prepareDue(s, getGreens());
    const started = d.due ? await startPrepare(s, d) : null;
    // Thrown even when a prepare started, or a hard refusal on that tick would
    // never reach the registry as a failed outcome. The cost: the registry skips
    // check() on a thrown tick, so that prepare gets no public-release:<version>
    // verifierRef and shows only in the error text. Its state is already saved,
    // and prepareFinished still drives it to an ask or a failure post.
    if (refused && !refused.quiet) throw new Error(`re-ask refused: ${refused.reason}${started?.result?.started ? ` (prepare for v${started.result.started} started)` : ''}`);
    if (started) return started;
    return { outcome: 'nothing-to-do', result: { reason: refused?.reason ?? d.reason } };
  }

  /** The loop's checker: a started prepare is recorded on the pending minor; a re-ask posted a new request. */
  function check(result) {
    if (result?.reasked) {
      const s = load();
      return s.request?.version === result.reasked && requestStatus(s.request.id) === 'pending'
        ? { ok: true, verifierRef: `public-release:reask:${s.request.id}` }
        : { ok: false, reason: `the re-asked request for v${result.reasked} is not pending` };
    }
    if (!result?.started) return { ok: true };
    const s = load();
    const ok = s.prepare?.version === result.started && minorOf(s.prepare.version) === s.pending?.minor;
    return ok ? { ok: true, verifierRef: `public-release:${result.started}` } : { ok: false, reason: `prepare for v${result.started} is not recorded on the pending minor` };
  }

  async function ask(s, prep) {
    const channel = await releaseChannel();
    if (!channel) { reportMiss('public-release', 'no releases or main Slack channel to ask in'); return { ok: false, reason: 'no-main-channel' }; }
    const r = await requestApproval({ action: 'publish-public', channel, detail: requestDetail(prep), bind: { version: prep.version, sha: prep.sha } });
    if (!r?.ok) { reportMiss('public-release', `publish request refused: ${r?.reason}`); return { ok: false, reason: r?.reason ?? 'request failed' }; }
    writeJson(stateDir, 'publish-job.json', { version: prep.version, sha: prep.sha, requestId: r.id, lastPublic: prep.lastPublic ?? null });
    save({ ...load(), reaskDue: false, reaskTries: 0, request: { id: r.id, version: prep.version, thread_ts: r.thread_ts ?? null, expiresAt: r.expiresAt ?? null } });
    return { ok: true, id: r.id };
  }

  async function prepareFinished({ ok, result }) {
    const s = load();
    if (!s.prepare || s.prepare.finished) return;
    const prep = readJson(stateDir, 'prepare-result.json');
    const matches = prep && prep.version === s.prepare.version;
    const passed = ok && matches && prep.ok === true;
    save({ ...s, prepare: { ...s.prepare, finished: { ok: passed, ts: now(), reason: passed ? null : (matches ? prep.reason : null) ?? result?.error ?? 'no prepare result for this version' } } });
    if (passed) { await ask(load(), prep); return; }
    const channel = await releaseChannel();
    const reason = (matches && prep.reason) || result?.error || 'no prepare result for this version';
    if (channel) await postMain(channel, failureText(s.prepare.version, reason));
    else reportMiss('public-release', `prepare failed with no releases or main channel to report in: ${reason}`);
  }

  // A failed publish stays on the request so the releases channel can say so
  // (card glmps-2-0-260); a re-ask writes a fresh request, which clears it. A
  // failure lands only on its own request: a run left over from before a re-ask
  // must not mark the fresh, unapproved one failed (batched review glmps-2-0-261).
  // A success still clears, since that version did publish.
  function publishFinished({ ok, result, requestId }) {
    const s = load();
    if (!s.request) return;
    if (!ok && requestId && requestId !== s.request.id) return;
    if (!ok) { save({ ...s, request: { ...s.request, failed: { ts: now(), reason: oneLine(result?.error) || 'the publish run failed' } } }); return; }
    save({ ...s, published: { version: s.request.version, ts: now() }, pending: null, prepare: null, request: null });
  }

  /** Called with every finished approval run; only the two public actions matter. */
  async function onActionFinished(run) {
    try {
      if (run?.action === 'prepare-public') await prepareFinished(run);
      else if (run?.action === 'publish-public') publishFinished(run);
    } catch (e) { reportMiss('public-release', e?.message ?? String(e)); }
  }

  /** Post the prepared request again, or restart a failed prepare. Never publishes. */
  async function reask() {
    const s = load();
    if (!s.pending) return { ok: false, reason: 'nothing pending' };
    const fin = s.prepare?.finished;
    if (fin?.ok) {
      const prep = readJson(stateDir, 'prepare-result.json');
      if (!prep || prep.version !== s.prepare.version) return { ok: false, reason: 'the prepared result is missing' };
      return ask(s, prep);
    }
    if (fin && !fin.ok) {
      save({ ...s, prepare: null });
      let r;
      try { r = await tick(); } catch (e) { return { ok: false, reason: e?.message ?? String(e) }; }
      return r.outcome === 'done' ? { ok: true, restarted: r.result.started } : { ok: false, reason: r.result?.reason ?? r.result?.waiting ?? 'not due' };
    }
    return { ok: false, reason: s.prepare ? 'prepare is still running' : 'waiting for a green full-suite run' };
  }

  return { noteRelease: onRelease, tick, check, onActionFinished, reask, view: load };
}
