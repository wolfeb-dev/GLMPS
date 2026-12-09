// The platform register (spec glmps-2-0-263 sync check 1, card glmps-2-0-269):
// every source file that branches on the OS, with what the Mac does there.
// server/test/platform-register.test.js fails on a file with an OS site that
// has no row, a row whose count no longer matches, or a row whose file has
// no site left, so a new Windows-only path cannot land without someone
// deciding the Mac's behaviour.
//
//   node scripts/platform-register.mjs     print what differs from docs/platform-register.json
import fs from 'node:fs';
import path from 'node:path';

export const REGISTER_FILE = 'docs/platform-register.json';
export const SCAN_DIRS = Object.freeze(['server', 'hooks', 'taps', 'plugins', 'scripts', 'apps/shell/src', 'apps/shell/scripts']);
export const DISPOSITIONS = Object.freeze(['darwin', 'posix-ok', 'windows-only']);
// process.platform or os.platform(), a win32 or darwin literal, path.win32,
// the Windows-only commands, and .exe names.
export const SITE_RE = /process\.platform|\bos\.platform\(\)|\bpath\.win32\b|['"`](?:win32|darwin)['"`]|\btaskkill\b|\btasklist\b|\bsc\.exe\b|\bschtasks\b|\bpowershell\b|\bcmd\.exe\b|\.exe['"`]/i;
// Setup and service scripts in PowerShell or sh branch on the OS their own way.
export const SCRIPT_SITE_RE = /\buname\b|\$OSTYPE\b|\$IsWindows\b|\$IsMacOS\b|\$IsLinux\b|\$env:OS\b|\.exe\b/i;
// Tests, vendored upstream code and fixtures are not the product's own branches.
const SKIP_DIR = /(^|\/)(test|tests|node_modules|vendor|fixtures)(\/|$)/;
const COMMENT = /^\s*(\/\/|\/\*|\*)/;
const SCRIPT_COMMENT = /^\s*#/;

function countSites(name, text) {
  const lines = text.split(/\r?\n/);
  if (/\.(m?js|cjs)$/.test(name)) return lines.filter((l) => !COMMENT.test(l) && SITE_RE.test(l)).length;
  if (/\.(ps1|sh)$/.test(name)) return lines.filter((l) => !SCRIPT_COMMENT.test(l) && (SITE_RE.test(l) || SCRIPT_SITE_RE.test(l))).length;
  return 0;
}

/** { file: lines } for every scanned file with at least one OS site. Comment lines do not count. */
export function scanPlatformSites(root, dirs = SCAN_DIRS) {
  const sites = {};
  const walk = (rel) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = `${rel}/${e.name}`;
      if (SKIP_DIR.test(child)) continue;
      if (e.isDirectory()) walk(child);
      else if (/\.(m?js|cjs|ps1|sh)$/.test(e.name)) {
        const n = countSites(e.name, fs.readFileSync(path.join(root, child), 'utf8'));
        if (n) sites[child] = n;
      }
    }
  };
  for (const d of dirs) walk(d);
  return sites;
}

/** Problems between the register rows and the scanned sites; empty when they agree. */
export function checkRegister(rows, sites) {
  const problems = [];
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.file)) problems.push(`${r.file}: listed twice`);
    seen.add(r.file);
    if (!DISPOSITIONS.includes(r.mac)) problems.push(`${r.file}: mac must be one of ${DISPOSITIONS.join(', ')}, not ${r.mac}`);
    if (!String(r.reason ?? '').trim()) problems.push(`${r.file}: give a reason for its Mac disposition`);
    if (!sites[r.file]) problems.push(`${r.file}: stale row, the file has no OS-specific site any more; remove the row`);
    else if (sites[r.file] !== r.sites) problems.push(`${r.file}: ${sites[r.file]} OS-specific lines, the register says ${r.sites}; check what the Mac does with the change, then update the row`);
  }
  for (const file of Object.keys(sites)) {
    if (!seen.has(file)) problems.push(`${file}: ${sites[file]} OS-specific lines and no register row; decide what the Mac does (darwin, posix-ok or windows-only with a reason) and add it`);
  }
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  const root = path.resolve(import.meta.dirname, '..');
  const rows = JSON.parse(fs.readFileSync(path.join(root, REGISTER_FILE), 'utf8')).rows;
  const problems = checkRegister(rows, scanPlatformSites(root));
  console.log(problems.length ? problems.join('\n') : `${REGISTER_FILE} matches the tree: ${rows.length} files`);
  process.exit(problems.length ? 1 : 0);
}
