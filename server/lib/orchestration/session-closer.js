// server/lib/orchestration/session-closer.js
// Finds and ends the Claude sessions the runner started for a card (card
// glmps-2-0-85). An interactive claude waits for input after its last turn, so
// its console window outlives the card unless something closes it. A session
// is recognized by the card's own prompt file in its command line
// (<stateDir>/runner/<id>.prompt.md, runner-store.js), which every launch of
// the card, new or resumed, carries. GLMPS 1.0 shares that runner folder, so
// the session id the card recorded must match too (close-sync.js).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { posixTreeOf } from '../process-tree.js';

// When a session last wrote anything: its transcript, or a helper (subagent)
// transcript in <transcript without .jsonl>/subagents/. A session waiting on
// background helpers writes nothing to its own transcript (card
// glmps-2-0-runtime-89). null when the transcript cannot be read.
export function lastWriteWithHelpers(transcriptPath) {
  if (!transcriptPath) return null;
  let last;
  try { last = fs.statSync(transcriptPath).mtimeMs; } catch { return null; }
  const dir = path.join(transcriptPath.replace(/\.jsonl$/i, ''), 'subagents');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return last; }
  for (const n of names) {
    try { last = Math.max(last, fs.statSync(path.join(dir, n)).mtimeMs); } catch { /* removed mid-scan */ }
  }
  return last;
}

const PROMPT_RE = /[\\/]runner[\\/]([a-z0-9][a-z0-9-]*)\.prompt\.md/i;
const SESSION_RE = /--(?:session-id|resume)[ =]"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
// Names compare without a directory or .exe, so one set serves Windows
// (claude.exe, sh.exe) and macOS (~/.local/bin/claude, /bin/zsh).
const LAUNCHERS = new Set(['sh', 'bash', 'cmd', 'zsh']);
const imageName = (n) => String(n ?? '').split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
const QUERY = "Get-CimInstance Win32_Process -Filter \"Name='claude.exe' OR Name='sh.exe' OR Name='bash.exe' OR Name='cmd.exe'\" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";

export function sessionIdOf(commandLine) {
  const m = SESSION_RE.exec(String(commandLine ?? ''));
  return m ? m[1].toLowerCase() : null;
}

export function promptTicketOf(commandLine) {
  const m = PROMPT_RE.exec(String(commandLine ?? ''));
  return m ? m[1].toLowerCase() : null;
}

// The tree is ended from the topmost launcher started for the same prompt
// file, so the console window goes with it; an ancestor that does not name
// the file (the operator's own shell, the desktop app) is never touched.
export function planSessions(procs) {
  const byPid = new Map(procs.map((p) => [p.ProcessId, p]));
  const out = [];
  for (const p of procs) {
    if (imageName(p.Name) !== 'claude') continue;
    const ticketId = promptTicketOf(p.CommandLine);
    if (!ticketId) continue;
    let root = p;
    for (let up = byPid.get(root.ParentProcessId), hops = 0; up && hops < 4; up = byPid.get(up.ParentProcessId), hops++) {
      if (!LAUNCHERS.has(imageName(up.Name)) ||promptTicketOf(up.CommandLine) !== ticketId) break;
      root = up;
    }
    out.push({ ticketId, sessionId: sessionIdOf(p.CommandLine), pid: p.ProcessId, rootPid: root.ProcessId });
  }
  return out;
}

const run = (execFileImpl, file, args, timeoutMs) => new Promise((resolve) => {
  execFileImpl(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout = '', stderr = '') => {
    resolve({ err, stdout: String(stdout), stderr: String(stderr) });
  });
});

const listFailed = (r) => new Error(`process list failed: ${r.err.message}${r.stderr ? `: ${r.stderr.trim().slice(0, 200)}` : ''}`);

// comm (which may hold spaces) and args come from two ps calls joined by pid,
// since one line cannot carry two free-text columns unambiguously.
async function listPosix(execFileImpl, timeoutMs) {
  const names = await run(execFileImpl, 'ps', ['-A', '-ww', '-o', 'pid=,ppid=,comm='], timeoutMs);
  if (names.err) throw listFailed(names);
  const procs = new Map();
  for (const line of names.stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m) procs.set(Number(m[1]), { ProcessId: Number(m[1]), ParentProcessId: Number(m[2]), Name: m[3], CommandLine: '' });
  }
  if (!procs.size) return [];
  const args = await run(execFileImpl, 'ps', ['-A', '-ww', '-o', 'pid=,args='], timeoutMs);
  if (args.err) throw listFailed(args);
  for (const line of args.stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    const p = m && procs.get(Number(m[1]));
    if (p) p.CommandLine = m[2];
  }
  return planSessions([...procs.values()]);
}

// A session the runner launched is not the kernel's child, so it has no group
// of its own to signal: its tree is read from ps and killed leaf first.
async function closePosix(rootPid, execFileImpl, killImpl, timeoutMs) {
  const r = await run(execFileImpl, 'ps', ['-A', '-o', 'pid=,ppid='], timeoutMs);
  if (r.err) return { ok: false, error: (r.stderr || r.err.message).trim().slice(0, 200) };
  for (const pid of posixTreeOf(r.stdout, rootPid)) {
    try { killImpl(pid, 'SIGKILL'); }
    catch (e) { if (e?.code !== 'ESRCH') return { ok: false, error: String(e.message).slice(0, 200) }; }
  }
  return { ok: true };
}

export function createSessionCloser({ execFileImpl = execFile, platform = process.platform, timeoutMs = 20_000, killImpl = (pid, sig) => process.kill(pid, sig) } = {}) {
  async function list() {
    if (platform !== 'win32') return listPosix(execFileImpl, timeoutMs);
    const r = await run(execFileImpl, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', QUERY], timeoutMs);
    if (r.err) throw listFailed(r);
    const text = r.stdout.trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return planSessions(Array.isArray(parsed) ? parsed : [parsed]);
  }
  async function close({ rootPid }) {
    if (!Number.isInteger(rootPid) || rootPid <= 0) return { ok: false, error: `bad pid: ${rootPid}` };
    if (platform !== 'win32') return closePosix(rootPid, execFileImpl, killImpl, timeoutMs);
    const r = await run(execFileImpl, 'taskkill.exe', ['/PID', String(rootPid), '/T', '/F'], timeoutMs);
    // 128: the process already exited between the list and the kill.
    if (r.err && r.err.code !== 128) return { ok: false, error: (r.stderr || r.err.message).trim().slice(0, 200) };
    return { ok: true };
  }
  return { list, close };
}
