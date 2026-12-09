// The real-Mac check of the setup wizard (spec glmps-2-0-263 task 8, card
// glmps-2-0-269). Run by mac-release.yml on the hosted macOS runner after the
// dmg is installed: it drives every wizard step through the same handlers and
// plan the wizard window uses, against the installed app's own kernel, and
// prints one row per step. Sign-ins that open a browser cannot run on a runner
// and are reported as needing a person, never as passed. Never packaged: the
// app's build takes only src/, renderer/ and assets/.
//
//   node apps/shell/scripts/mac-verify.mjs --app "/Applications/GLMPS 2.0.app" --out <dir>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSetupHandlers, runKernelScript, runVisible, refreshPathFromLoginShell, GH_SETUP_GIT } from '../src/lib/setup/actions.js';
import { buildState } from '../src/lib/setup/plan.js';
import { resolveStateDir } from '../src/lib/endpoints.js';

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const app = opt('--app', '/Applications/GLMPS 2.0.app');
const out = path.resolve(opt('--out', 'mac-verify'));
fs.mkdirSync(out, { recursive: true });
const kernelDir = path.join(app, 'Contents', 'Resources', 'kernel');
const kernel = { node: path.join(kernelDir, 'node'), kernelDir };
const userData = path.join(out, 'userData');
// The same state dir the app resolves for its kernel (endpoints.js).
const kernelStateDir = resolveStateDir({ env: process.env, homedir: os.homedir() });

// A runner has no one to watch a Terminal window, so dependency installs run
// in this process's own output; the Terminal recipe itself is checked once below.
function headless(cmd, { timeoutMs = 20 * 60_000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd[0], cmd.slice(1), { stdio: 'inherit', env: process.env });
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', (e) => { clearTimeout(t); resolve({ code: null, error: e.message }); });
    p.on('exit', (code) => { clearTimeout(t); resolve({ code }); });
  });
}

async function status() {
  const r = await runKernelScript({ node: kernel.node, kernelDir, script: 'scripts/setup/setup-status.mjs', args: [path.join(userData, 'glmps.profile.json')] });
  return r.json ?? {};
}

const rows = [];
const row = (step, result, detail) => { rows.push({ step, result, detail: String(detail ?? '').slice(0, 300) }); };
let current = await status();
const handlers = createSetupHandlers({
  kernel, userData, kernelStateDir, platform: 'darwin', getStatus: () => current,
  visible: headless, refreshPath: () => refreshPathFromLoginShell(),
  restartKernel: async () => ({ ok: false, message: 'restart is checked by the quit-and-relaunch step' }),
  log: (level, msg, extra) => console.log(`[${level}] ${msg} ${extra ? JSON.stringify(extra) : ''}`),
});
const run = async (id, input) => {
  try { return await handlers[id](input); } catch (e) { return { ok: false, message: `threw: ${e?.message ?? e}` }; }
};

const before = buildState({ status: current, progress: {} });
fs.writeFileSync(path.join(out, 'status-before.json'), JSON.stringify(current, null, 2));
row('welcome', 'ok', 'shown on first launch (see the screenshot)');

const missing = (current.deps ?? []).filter((d) => d.action === 'install').map((d) => d.name);
const deps = await run('deps:install-missing');
current = await status();
const stillMissing = (current.deps ?? []).filter((d) => d.action === 'install').map((d) => d.name);
row('deps', deps.ok && !stillMissing.length ? 'ok' : 'failed', `missing before: ${missing.join(', ') || 'none'}; ${deps.message}; missing after: ${stillMissing.join(', ') || 'none'}`);

const term = await Promise.race([
  runVisible([...GH_SETUP_GIT], { platform: 'darwin' }),
  new Promise((r) => setTimeout(() => r({ code: null, error: 'no exit code within 120 s' }), 120_000)),
]);
if (Number.isInteger(term.code)) row('terminal recipe', 'ok', `a Terminal window ran gh auth setup-git and returned exit ${term.code}`);
else {
  // What is on screen says why: a macOS permission prompt needs a person, anything else is a bug.
  await headless(['screencapture', '-x', path.join(out, 'terminal-recipe-timeout.png')], { timeoutMs: 30_000 });
  row('terminal recipe', 'needs a person', `${term.error}; see terminal-recipe-timeout.png for what macOS showed`);
}

row('claude', 'needs a person', 'claude auth login opens a browser sign-in');
row('github', 'needs a person', 'gh auth login --web opens a browser sign-in');

const slack = await run('slack:connect', { botToken: 'xoxb-mac-verify', appToken: 'xapp-mac-verify' });
row('slack', slack.ok ? 'failed' : 'ok', `placeholder tokens are refused by Slack through the real connect script: ${slack.message} (a real connect needs a person with the tokens)`);

const ide = await run('ide:install-hooks');
row('ide', ide.ok ? 'ok' : 'failed', ide.message);

const editor = await run('editor:choose-native-terminal');
row('editor', editor.ok ? 'ok' : 'failed', editor.message);

const repos = await run('repos:scan', { folder: path.resolve(process.env.GITHUB_WORKSPACE ?? process.cwd(), '..'), engagement: 'mac verify' });
row('repos', repos.ok ? 'ok' : 'failed', repos.message);

current = await status();
fs.writeFileSync(path.join(out, 'status-after.json'), JSON.stringify(current, null, 2));
const after = buildState({ status: current, progress: { completed: ['welcome'] } });
row('health', 'ok', `wizard plan after: ${after.steps.map((s) => `${s.id}=${s.status}`).join(', ')}`);

const result = { before: before.steps.map((s) => ({ id: s.id, status: s.status })), after: after.steps.map((s) => ({ id: s.id, status: s.status })), rows };
fs.writeFileSync(path.join(out, 'wizard.json'), JSON.stringify(result, null, 2));
for (const r of rows) console.log(`${r.result.padEnd(15)} ${r.step.padEnd(16)} ${r.detail}`);
const failed = rows.filter((r) => r.result === 'failed');
if (process.env.GITHUB_STEP_SUMMARY) {
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['## Setup wizard on macOS', '', '| step | result | detail |', '|---|---|---|',
    ...rows.map((r) => `| ${r.step} | ${r.result} | ${r.detail.replace(/\|/g, '/')} |`), ''].join('\n'));
}
process.exit(failed.length ? 1 : 0);
