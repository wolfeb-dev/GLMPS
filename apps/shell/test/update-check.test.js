// The new-version notice (card glmps-2-0-269, spec glmps-2-0-263 task 9): both
// platforms read the same latest public release and each is offered only its
// own installer. No download or install happens here or anywhere in the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickUpdate, createUpdateChecker, LATEST_RELEASE_URL } from '../src/lib/update-check.js';

const release = (over = {}) => ({
  tag_name: 'v2.4.0', draft: false, prerelease: false, html_url: 'https://github.com/o/r/releases/tag/v2.4.0',
  assets: [
    { name: 'GLMPS.2.0.Setup.2.4.0.exe', browser_download_url: 'https://x/GLMPS.2.0.Setup.2.4.0.exe' },
    { name: 'GLMPS.2.0-2.4.0-arm64.dmg', browser_download_url: 'https://x/GLMPS.2.0-2.4.0-arm64.dmg' },
  ],
  ...over,
});

test('the latest public release is read from the public repo', () => {
  assert.equal(LATEST_RELEASE_URL, 'https://api.github.com/repos/wolfeb-dev/glmps/releases/latest');
});

test('each platform is offered its own installer from the same release', () => {
  assert.deepEqual(pickUpdate({ release: release(), current: '2.3.1', platform: 'win32' }),
    { version: '2.4.0', asset: 'GLMPS.2.0.Setup.2.4.0.exe', url: 'https://github.com/o/r/releases/tag/v2.4.0' });
  assert.deepEqual(pickUpdate({ release: release(), current: '2.3.1', platform: 'darwin' }),
    { version: '2.4.0', asset: 'GLMPS.2.0-2.4.0-arm64.dmg', url: 'https://github.com/o/r/releases/tag/v2.4.0' });
});

test('the spaced file names electron-builder writes match too', () => {
  const r = release({ assets: [{ name: 'GLMPS 2.0 Setup 2.4.0.exe' }, { name: 'GLMPS 2.0-2.4.0-arm64.dmg' }] });
  assert.equal(pickUpdate({ release: r, current: '2.3.1', platform: 'win32' }).asset, 'GLMPS 2.0 Setup 2.4.0.exe');
  assert.equal(pickUpdate({ release: r, current: '2.3.1', platform: 'darwin' }).asset, 'GLMPS 2.0-2.4.0-arm64.dmg');
});

test('no notice for the same or an older version, a draft, a prerelease, a missing asset or another platform', () => {
  assert.equal(pickUpdate({ release: release(), current: '2.4.0', platform: 'win32' }), null);
  assert.equal(pickUpdate({ release: release(), current: '2.10.0', platform: 'win32' }), null, 'numeric, not string, order');
  assert.equal(pickUpdate({ release: release({ draft: true }), current: '2.3.1', platform: 'win32' }), null);
  assert.equal(pickUpdate({ release: release({ prerelease: true }), current: '2.3.1', platform: 'win32' }), null);
  const winOnly = release({ assets: [{ name: 'GLMPS.2.0.Setup.2.4.0.exe' }] });
  assert.equal(pickUpdate({ release: winOnly, current: '2.3.1', platform: 'darwin' }), null);
  const staleDmg = release({ assets: [{ name: 'GLMPS.2.0-2.3.9-arm64.dmg' }] });
  assert.equal(pickUpdate({ release: staleDmg, current: '2.3.1', platform: 'darwin' }), null, 'the asset must be the tagged version');
  assert.equal(pickUpdate({ release: release(), current: '2.3.1', platform: 'linux' }), null);
  assert.equal(pickUpdate({ release: null, current: '2.3.1', platform: 'win32' }), null);
  assert.equal(pickUpdate({ release: release({ tag_name: 'nightly' }), current: '2.3.1', platform: 'win32' }), null);
  assert.equal(pickUpdate({ release: release({ html_url: 'https://evil.example/x' }), current: '2.3.1', platform: 'win32' }), null, 'only a GitHub page is opened');
});

test('the checker tells the app once per new version and fails quietly offline', async () => {
  const seen = [];
  const logs = [];
  let answer = { ok: true, status: 200, json: async () => release() };
  const fetchImpl = async (url, opts) => {
    assert.equal(url, LATEST_RELEASE_URL);
    assert.equal(opts.headers.Accept, 'application/vnd.github+json');
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const c = createUpdateChecker({ fetchImpl, current: '2.3.1', platform: 'darwin', onUpdate: (u) => seen.push(u.version), log: (...a) => logs.push(a) });
  assert.equal((await c.check()).version, '2.4.0');
  await c.check();
  assert.deepEqual(seen, ['2.4.0'], 'the same version is announced once');
  assert.equal(c.latest().version, '2.4.0');
  answer = new Error('getaddrinfo ENOTFOUND');
  assert.equal(await c.check(), null);
  answer = { ok: false, status: 403, json: async () => ({}) };
  assert.equal(await c.check(), null);
  assert.equal(c.latest().version, '2.4.0', 'a failed check keeps the last known notice');
  assert.equal(logs.filter(([level]) => level === 'warn').length, 2);
});
