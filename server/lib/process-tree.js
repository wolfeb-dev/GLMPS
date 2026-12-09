// The one process-tree kill the kernel's spawning modules share. A spawned
// child (claude via a .cmd shim, a wiki build, a merge-queue test run) has
// children of its own, and child.kill() alone leaves them running past a
// timeout. Windows: taskkill /T walks the tree. Elsewhere: the child is
// spawned as a process-group leader (treeSpawnOptions) and the whole group is
// SIGKILLed with a negative pid.
import { spawn as nodeSpawn, ChildProcess } from 'node:child_process';

export function treeSpawnOptions(platform = process.platform) {
  return platform === 'win32' ? {} : { detached: true };
}

// Resolves null on success (including "already gone") or a short reason
// string when the kill itself failed, so a caller can fold it into its own
// failure. Never rejects. Without an injected killImpl the group is only
// signalled for a real ChildProcess: a test fake's made-up pid must never
// reach a real process group.
export function killProcessTree(child, { platform = process.platform, spawnImpl = nodeSpawn, killImpl } = {}) {
  const groupKill = killImpl ?? (child instanceof ChildProcess ? (pid, sig) => process.kill(pid, sig) : null);
  if (platform === 'win32' && child.pid) {
    return new Promise((resolve) => {
      const done = (status) => resolve(status === 0 || status === 128 ? null : `taskkill /T exited ${status} for pid ${child.pid}`);
      try {
        const k = spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        k.on('error', () => done(1));
        k.on('close', done);
      } catch { done(1); }
    });
  }
  let reason = null;
  if (child.pid && groupKill) {
    // ESRCH: the child was not a group leader or the group already exited;
    // the child.kill below still covers the direct child.
    try { groupKill(-child.pid, 'SIGKILL'); }
    catch (e) { if (e?.code !== 'ESRCH') reason = `process-group kill failed for pid ${child.pid}: ${e.message}`; }
  }
  try { child.kill('SIGKILL'); } catch { /* already exited */ }
  return Promise.resolve(reason);
}

// For a process the kernel did not spawn (so no group of its own): the pids
// of rootPid's tree from `ps -A -o pid=,ppid=` output, deepest first, root
// last, so nothing is reparented to init before it is reached.
export function posixTreeOf(psText, rootPid) {
  const kids = new Map();
  for (const line of String(psText ?? '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const [pid, ppid] = [Number(m[1]), Number(m[2])];
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  const order = [];
  const seen = new Set();
  const walk = (pid) => {
    if (seen.has(pid)) return;
    seen.add(pid);
    for (const k of kids.get(pid) ?? []) walk(k);
    order.push(pid);
  };
  walk(rootPid);
  return order;
}
