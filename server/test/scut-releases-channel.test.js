// Tests for the standing releases channel (server/lib/scut/releases-channel.js), card glmps-2-0-259.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReleasesChannel, readReleasesChannel, releasesStatusText } from '../lib/scut/releases-channel.js';

const slackErr = (c) => Object.assign(new Error(c), { code: c });

function fakeWeb({ create = async () => ({ channel: { id: 'CREL' } }), list = async () => ({ channels: [] }), invite = async () => ({}) } = {}) {
  const calls = [];
  return {
    calls,
    conversationsCreate: async (name) => { calls.push(['create', name]); return create(name); },
    conversationsList: async (p) => { calls.push(['list', p]); return list(p); },
    conversationsInvite: async (p) => { calls.push(['invite', p]); return invite(p); },
  };
}

test('ensure creates the channel once, invites the operators and stores the id', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rel-'));
  const web = fakeWeb();
  const rc = createReleasesChannel({ stateDir, web, getOperators: () => ['UOP'] });
  const [a, b] = await Promise.all([rc.ensure(), rc.ensure()]);
  assert.equal(a, 'CREL');
  assert.equal(b, 'CREL');
  assert.equal(await rc.ensure(), 'CREL');
  assert.deepEqual(web.calls.filter((c) => c[0] === 'create'), [['create', 'glmps-releases']]);
  assert.deepEqual(web.calls.find((c) => c[0] === 'invite')[1], { channel: 'CREL', users: 'UOP' });
  assert.equal(readReleasesChannel(stateDir), 'CREL');
  assert.equal(rc.id(), 'CREL');
});

test('a taken name is reused only when the bot is already in that channel', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rel-'));
  const taken = async () => { throw slackErr('name_taken'); };
  const mine = createReleasesChannel({ stateDir, web: fakeWeb({ create: taken, list: async () => ({ channels: [{ id: 'CX', name: 'glmps-releases', is_member: true }] }), invite: async () => { throw slackErr('already_in_channel'); } }), getOperators: () => ['UOP'] });
  assert.equal(await mine.ensure(), 'CX');
  const other = createReleasesChannel({ stateDir: mkdtempSync(join(tmpdir(), 'rel-')), web: fakeWeb({ create: taken, list: async () => ({ channels: [{ id: 'CY', name: 'glmps-releases', is_member: false }] }) }) });
  await assert.rejects(other.ensure(), /bot is not in it/);
});

test('a create failure other than a taken name is thrown and nothing is stored', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rel-'));
  const rc = createReleasesChannel({ stateDir, web: fakeWeb({ create: async () => { throw slackErr('missing_scope'); } }) });
  await assert.rejects(rc.ensure(), /missing_scope/);
  assert.equal(rc.id(), null);
});

test('the status answer names what is waiting, in each state', () => {
  const now = Date.UTC(2026, 11, 2, 20, 0);
  const req = { id: 'apr-1', version: '2.2.0', expiresAt: now + 3_600_000 };
  assert.match(releasesStatusText({ state: { request: req }, requestStatus: () => 'pending', now }), /Waiting for your approval: v2\.2\.0.*Tap Approve/);
  assert.match(releasesStatusText({ state: { request: req }, requestStatus: () => 'used', now }), /approved and is publishing/);
  assert.match(releasesStatusText({ state: { request: req }, requestStatus: () => 'expired', now }), /expired unapproved/);
  const failed = releasesStatusText({ state: { request: { ...req, failed: { ts: now - 60_000, reason: 'identity check failed' } } }, requestStatus: () => 'used', now });
  assert.match(failed, /v2\.2\.0 was approved but its publish failed: identity check failed/);
  assert.match(failed, /re-ask/);
  assert.doesNotMatch(failed, /is publishing/);
  assert.match(releasesStatusText({ state: { prepare: { version: '2.2.0', finished: null } }, now }), /being prepared/);
  assert.match(releasesStatusText({ state: { prepare: { version: '2.2.0', finished: { ok: false, reason: 'scan refused' } } }, now }), /failed its checks: scan refused/);
  assert.match(releasesStatusText({ state: { pending: { version: '2.2.0' } }, now }), /green full test run/);
  const idle = releasesStatusText({ state: { published: { version: '2.1.2', ts: now - 60_000 }, latest: { version: '2.1.3' } }, now });
  assert.match(idle, /Nothing is waiting/);
  assert.match(idle, /Last public release: v2\.1\.2/);
  assert.match(idle, /Latest internal release: v2\.1\.3/);
  assert.match(releasesStatusText({}), /Nothing is waiting/);
});
