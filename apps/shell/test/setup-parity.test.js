// Wizard parity (sync check 3 of docs/specs/glmps-2-0-263-mac-desktop-app.md):
// one wizard for Windows and Mac. Fails when a step, a dependency recipe or a
// sign-in action exists for one platform and not the other, so a tool added
// for Windows cannot ship without its Mac install.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  DEP_COMMANDS, CLAUDE_LOGIN, GH_LOGIN, GH_SETUP_GIT, GH_SCOPES, depArgv, ghRefreshArgv, uvInstallArgv, runVisible, createSetupHandlers,
} from '../src/lib/setup/actions.js';
import { STEP_ORDER } from '../src/lib/setup/plan.js';
import { DEP_MANIFEST, depCommand } from '../../../server/lib/chassis/deps.js';

const PLATFORMS = ['win32', 'darwin'];

// Whether the visible runner has a recipe for argv on this platform: it is run
// with a fake spawn, so nothing starts.
async function visibleRecipe(argv, platform) {
  if (!argv) return null;
  let spawned = null;
  const r = await runVisible([...argv], {
    platform, env: { SystemRoot: 'C:\\Windows', PATH: '' }, exists: () => false, tmpDir: '/tmp',
    fsImpl: { readFileSync: () => '0', rmSync() {} },
    spawnImpl: (file) => { spawned = file; const c = new EventEmitter(); queueMicrotask(() => c.emit('exit', 0)); return c; },
  });
  return r.error ? null : spawned;
}

async function wizardTable(platform) {
  const handlers = createSetupHandlers({ platform, kernel: { node: 'N', kernelDir: 'K' }, userData: '/tmp' });
  const signIns = { 'claude:sign-in': CLAUDE_LOGIN, 'github:sign-in': GH_LOGIN, 'github:setup-git': GH_SETUP_GIT, 'github:refresh-scopes': ghRefreshArgv([...GH_SCOPES]) };
  const deps = {};
  for (const name of Object.keys(DEP_COMMANDS)) {
    for (const verb of ['install', 'update']) {
      deps[`${name}:${verb}`] = await visibleRecipe(depArgv(name, verb, platform), platform);
      deps[`${name}:${verb}:kernel`] = depCommand(DEP_MANIFEST.find((d) => d.name === name), verb, platform);
    }
  }
  deps['uv:install'] = await visibleRecipe(uvInstallArgv(platform), platform);
  const recipes = {};
  for (const [id, argv] of Object.entries(signIns)) recipes[id] = await visibleRecipe(argv, platform);
  return { steps: [...STEP_ORDER], handlers: Object.keys(handlers), deps, signIns: recipes };
}

// Every way one platform's wizard can differ from another's, as readable lines.
function parityGaps(tables) {
  const gaps = [];
  const names = Object.keys(tables);
  const [first] = names;
  for (const p of names) {
    if (tables[p].steps.join(',') !== tables[first].steps.join(',')) gaps.push(`steps differ: ${first} [${tables[first].steps}] vs ${p} [${tables[p].steps}]`);
  }
  for (const kind of ['handlers']) {
    const all = new Set(names.flatMap((p) => tables[p][kind]));
    for (const id of all) for (const p of names) if (!tables[p][kind].includes(id)) gaps.push(`${kind}: ${id} missing on ${p}`);
  }
  for (const kind of ['deps', 'signIns']) {
    const all = new Set(names.flatMap((p) => Object.keys(tables[p][kind])));
    for (const id of all) for (const p of names) if (!tables[p][kind][id]) gaps.push(`${kind}: ${id} has no recipe on ${p}`);
  }
  return gaps;
}

test('wizard parity: Windows and Mac have the same steps, actions, dependency recipes and sign-ins', async () => {
  const tables = Object.fromEntries(await Promise.all(PLATFORMS.map(async (p) => [p, await wizardTable(p)])));
  assert.deepEqual(parityGaps(tables), []);
  assert.deepEqual(tables.darwin.steps, ['welcome', 'deps', 'claude', 'github', 'slack', 'ide', 'editor', 'repos', 'health']);
  assert.equal(tables.darwin.signIns['claude:sign-in'], 'osascript');
  assert.equal(tables.win32.signIns['claude:sign-in'], 'C:\\Windows\\System32\\cmd.exe');
  // The kernel's list and the shell's table name the same tools.
  assert.deepEqual(DEP_MANIFEST.map((d) => d.name).sort(), Object.keys(DEP_COMMANDS).sort());
});

test('wizard parity: a dependency, step or sign-in present on one platform only is caught', async () => {
  const win32 = await wizardTable('win32');
  const darwin = await wizardTable('darwin');
  const lopsided = {
    win32: { ...win32, deps: { ...win32.deps, 'rustup:install': 'cmd.exe' } },
    darwin: {
      ...darwin,
      steps: darwin.steps.filter((s) => s !== 'slack'),
      handlers: darwin.handlers.filter((h) => h !== 'deps:install-gh'),
      deps: { ...darwin.deps, 'gh:update': null },
      signIns: { ...darwin.signIns, 'claude:sign-in': null },
    },
  };
  const gaps = parityGaps(lopsided);
  assert.ok(gaps.some((g) => g.startsWith('steps differ')), 'step');
  assert.ok(gaps.includes('handlers: deps:install-gh missing on darwin'), 'handler');
  assert.ok(gaps.includes('deps: rustup:install has no recipe on darwin'), 'dependency only on Windows');
  assert.ok(gaps.includes('deps: gh:update has no recipe on darwin'), 'dependency recipe missing');
  assert.ok(gaps.includes('signIns: claude:sign-in has no recipe on darwin'), 'sign-in');
  assert.equal(gaps.length, 5);
});

test('wizard parity: a platform the runner has no recipe for shows up as gaps', async () => {
  const gaps = parityGaps({ win32: await wizardTable('win32'), linux: await wizardTable('linux') });
  assert.ok(gaps.includes('signIns: claude:sign-in has no recipe on linux'));
});
