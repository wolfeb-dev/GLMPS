// POST /api/scut/operator-post: a local scheduled job posts one message into the
// operator's roll-up channel. It calls scut.postToOperator directly so that
// "Slack is off" answers 503 instead of a silent success.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../server.js';
import { claudeTmp } from './fixtures/claude-dir.js';

// A fake Slack workspace just deep enough for startScut() to boot a facade.
// Tests then swap facade.postToOperator for a recorder.
class FakeWebSocket {
  constructor(url) { this.url = url; this.onmessage = null; this.onclose = null; this.onerror = null; }
  send() {}
  close() { const f = this.onclose; this.onclose = null; if (f) f(); }
}

function fakeSlack() {
  const origFetch = globalThis.fetch;
  const origWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  globalThis.fetch = async (url) => {
    const method = String(url).replace('https://slack.com/api/', '');
    const data = method === 'auth.test' ? { user: 'scut', user_id: 'UBOT', team: 'T1' }
      : method === 'apps.connections.open' ? { url: 'ws://localhost/fake' }
      : method === 'conversations.list' ? { channels: [] }
      : {};
    return { status: 200, json: async () => ({ ok: true, ...data }) };
  };
  return () => { globalThis.fetch = origFetch; globalThis.WebSocket = origWebSocket; };
}

// node:http, because the fake slack replaces global fetch.
function post(port, payload) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/scut/operator-post', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let body; try { body = JSON.parse(data); } catch { body = data; } resolve({ status: res.statusCode, body }); });
    });
    req.on('error', reject);
    req.end(raw);
  });
}

async function boot({ scutOn }) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-op-post-'));
  const claudeDir = claudeTmp();
  const env = {
    ...process.env, GLMPS_STATE_DIR: stateDir, GLMPS_CLAUDE_DIR: claudeDir, GLMPS_RUNNER_DRYRUN: '1', GLMPS_UNMERGED_SCAN: 'off',
    SCUT_BOT_TOKEN: 'xoxb-fake', SCUT_APP_TOKEN: 'xapp-fake',
    SCUT_SETTINGS_FILE: path.join(stateDir, 'scut-settings.json'), SCUT_ROOMS_FILE: path.join(stateDir, 'scut-rooms.json'),
    SCUT_CHANNELS_FILE: path.join(stateDir, 'scut-channels.json'), SCUT_CREDS_FILE: path.join(stateDir, 'scut-creds-unused.json'),
    ...(scutOn ? {} : { GLMPS_SCUT: 'off' }),
  };
  const restore = scutOn ? fakeSlack() : () => {};
  const h = await startServer({ port: 0, env, configFile: path.join(stateDir, 'no-config.json') });
  return {
    h,
    async close() {
      await h.close?.();
      restore();
      try { fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
      try { fs.rmSync(claudeDir, { recursive: true, force: true }); } catch {}
    },
  };
}

test('operator-post relays text (and the mention flag) to scut.postToOperator and answers 200', async () => {
  const b = await boot({ scutOn: true });
  try {
    const calls = [];
    b.h.scut.postToOperator = async (text, opts) => { calls.push([text, opts]); };
    const r = await post(b.h.port, { text: 'EOD sync done', source: 'dashboard-sync' });
    assert.deepEqual([r.status, r.body], [200, { ok: true }]);
    const m = await post(b.h.port, { text: 'drift <!channel>', mention: true });
    assert.equal(m.status, 200);
    assert.deepEqual(calls, [
      ['Local post from dashboard-sync:\nEOD sync done', { mention: false }],
      ['Local post from an unnamed local caller:\ndrift @channel', { mention: true }],
    ]);
  } finally { await b.close(); }
});

test('operator-post answers 400 for a missing, non-string, blank or over-long text, and posts nothing', async () => {
  const b = await boot({ scutOn: true });
  try {
    let n = 0;
    b.h.scut.postToOperator = async () => { n++; };
    for (const body of [{}, { text: 5 }, { text: '   ' }, { text: 'x'.repeat(4001) }]) {
      const r = await post(b.h.port, body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 40));
      assert.equal(typeof r.body.error, 'string');
    }
    assert.equal((await post(b.h.port, { text: 'x'.repeat(4000) })).status, 200, '4000 chars is allowed');
    assert.equal(n, 1);
  } finally { await b.close(); }
});

test('operator-post answers 503 when Slack is not connected, not a silent success', async () => {
  const off = await boot({ scutOn: false });
  try {
    assert.equal(off.h.scut, null);
    const r = await post(off.h.port, { text: 'hello' });
    assert.deepEqual([r.status, r.body], [503, { error: 'Slack is not connected' }]);
  } finally { await off.close(); }

  const on = await boot({ scutOn: true });
  try {
    on.h.scut.postToOperator = undefined;
    const r = await post(on.h.port, { text: 'hello' });
    assert.deepEqual([r.status, r.body], [503, { error: 'Slack is not connected' }]);
  } finally { await on.close(); }
});

test('operator-post answers 502 with the message when the post rejects', async () => {
  const b = await boot({ scutOn: true });
  try {
    b.h.scut.postToOperator = async () => { throw new Error('no SCUT channel'); };
    const r = await post(b.h.port, { text: 'hello' });
    assert.deepEqual([r.status, r.body], [502, { error: 'no SCUT channel' }]);
  } finally { await b.close(); }
});
