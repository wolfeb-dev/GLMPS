// The one process-tree kill every spawning kernel module shares: taskkill /T
// on Windows, a process-group SIGKILL elsewhere (macOS, Linux).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { killProcessTree, treeSpawnOptions } from '../lib/process-tree.js';
import { waitFor } from './helpers/wait-for.js';

function fakeSpawn(exitCode) {
  const calls = [];
  const impl = (file, args, opts) => {
    calls.push({ file, args, opts });
    const ee = new EventEmitter();
    setTimeout(() => ee.emit('close', exitCode), 5);
    return ee;
  };
  return { impl, calls };
}

test('win32: taskkill /T /F on the child pid; exit 0 and 128 (already gone) are success', async () => {
  for (const code of [0, 128]) {
    const t = fakeSpawn(code);
    assert.equal(await killProcessTree({ pid: 41, kill() {} }, { platform: 'win32', spawnImpl: t.impl }), null);
    assert.equal(t.calls[0].file, 'taskkill');
    assert.deepEqual(t.calls[0].args, ['/pid', '41', '/T', '/F']);
  }
});

test('win32: a failing taskkill returns a named reason', async () => {
  const t = fakeSpawn(1);
  assert.equal(await killProcessTree({ pid: 41, kill() {} }, { platform: 'win32', spawnImpl: t.impl }), 'taskkill /T exited 1 for pid 41');
});

test('darwin: SIGKILLs the process group (negative pid), then the child itself, and never runs taskkill', async () => {
  const kills = []; let childSignal = null;
  const r = await killProcessTree({ pid: 512, kill: (s) => { childSignal = s; } }, {
    platform: 'darwin', spawnImpl: () => { throw new Error('no spawn off Windows'); }, killImpl: (pid, sig) => { kills.push([pid, sig]); },
  });
  assert.equal(r, null);
  assert.deepEqual(kills, [[-512, 'SIGKILL']]);
  assert.equal(childSignal, 'SIGKILL');
});

test('darwin: a group that is already gone (ESRCH) is success; any other failure is a named reason', async () => {
  const esrch = Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  const eperm = Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  assert.equal(await killProcessTree({ pid: 7, kill() {} }, { platform: 'darwin', killImpl: () => { throw esrch; } }), null);
  assert.equal(await killProcessTree({ pid: 7, kill() {} }, { platform: 'darwin', killImpl: () => { throw eperm; } }), 'process-group kill failed for pid 7: kill EPERM');
});

test('a child with no pid (never started, or a test fake) just gets child.kill', async () => {
  let s = null;
  assert.equal(await killProcessTree({ kill: (sig) => { s = sig; } }, { platform: 'darwin', killImpl: () => { throw new Error('unreached'); } }), null);
  assert.equal(s, 'SIGKILL');
});

test('treeSpawnOptions makes the child a group leader off Windows only', () => {
  assert.deepEqual(treeSpawnOptions('darwin'), { detached: true });
  assert.deepEqual(treeSpawnOptions('linux'), { detached: true });
  assert.deepEqual(treeSpawnOptions('win32'), {});
});

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a real grandchild process dies with the tree (on the platform running the test)', async () => {
  const grand = "setInterval(()=>{},1000)";
  const parent = `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(grand)}],{stdio:'ignore'});console.log(c.pid);setInterval(()=>{},1000)`;
  const child = spawn(process.execPath, ['-e', parent], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, ...treeSpawnOptions() });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await waitFor(() => /^\d+\s/.test(out), { timeoutMs: 15000, message: 'grandchild pid printed' });
  const gpid = Number(/^(\d+)/.exec(out)[1]);
  assert.equal(alive(gpid), true, 'grandchild started');
  assert.equal(await killProcessTree(child), null);
  await waitFor(() => !alive(gpid), { timeoutMs: 10000, intervalMs: 50, message: `grandchild ${gpid} gone after the tree kill` });
});

test('without an injected killImpl, a fake child (not a real ChildProcess) never has a group signalled', async () => {
  let s = null; const realKill = process.kill;
  let groupCalls = 0;
  process.kill = (...a) => { groupCalls += 1; return realKill.apply(process, a); };
  try { assert.equal(await killProcessTree({ pid: 111, kill: (sig) => { s = sig; } }, { platform: 'linux' }), null); }
  finally { process.kill = realKill; }
  assert.equal(groupCalls, 0);
  assert.equal(s, 'SIGKILL');
});
