// apps/shell/src/lib/shortcuts.js
// The shell reserves a few Ctrl+Alt chords (Cmd+Option on macOS, card
// glmps-2-0-267); every other key reaches the page, so Slack's own shortcuts
// work as they do in a browser. Windows has no app menu (main.js), so the
// split presets live here rather than in a menu.
const KEYS = Object.freeze({
  s: 'toggle-slack', r: 'reload-focused', x: 'swap-sides',
  1: 'split-50', 2: 'split-62', 3: 'split-75',
});

const labels = (prefix) => Object.freeze(Object.fromEntries(
  Object.entries(KEYS).map(([k, action]) => [action, `${prefix}+${k.toUpperCase()}`]),
));

export const SHORTCUT_LABELS = labels('Ctrl+Alt');
const MAC_LABELS = labels('Cmd+Option');

export function shortcutLabels(platform = 'win32') {
  return platform === 'darwin' ? MAC_LABELS : SHORTCUT_LABELS;
}

export function matchShortcut(input, { platform = 'win32' } = {}) {
  if (!input || input.type !== 'keyDown' || input.isAutoRepeat) return null;
  const mac = platform === 'darwin';
  const primary = mac ? input.meta : input.control;
  const other = mac ? input.control : input.meta;
  if (!primary || !input.alt || input.shift || other) return null;
  return KEYS[physicalKey(input)] ?? null;
}

// Option composes a character on a Mac (Option+S types a sharp s), so the
// physical key decides; key is the fallback when no code is reported.
function physicalKey(input) {
  const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(String(input.code ?? ''));
  if (m) return (m[1] ?? m[2]).toLowerCase();
  return input.code ? null : String(input.key).toLowerCase();
}
