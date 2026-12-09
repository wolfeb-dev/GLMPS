// apps/shell/test/shortcuts.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchShortcut } from '../src/lib/shortcuts.js';

const key = (k, mods = {}) => ({ type: 'keyDown', key: k, control: true, alt: true, shift: false, meta: false, isAutoRepeat: false, ...mods });

test('the three shell shortcuts', () => {
  assert.equal(matchShortcut(key('s')), 'toggle-slack');
  assert.equal(matchShortcut(key('S')), 'toggle-slack');
  assert.equal(matchShortcut(key('r')), 'reload-focused');
  assert.equal(matchShortcut(key('x')), 'swap-sides');
});

test('anything else passes through to the page (Slack keeps its own shortcuts)', () => {
  assert.equal(matchShortcut(key('k')), null);
  assert.equal(matchShortcut(key('s', { alt: false })), null);          // Ctrl+S
  assert.equal(matchShortcut(key('s', { shift: true })), null);         // Ctrl+Alt+Shift+S
  assert.equal(matchShortcut(key('r', { control: false })), null);      // Alt+R
  assert.equal(matchShortcut(key('s', { type: 'keyUp' })), null);
  assert.equal(matchShortcut(key('s', { isAutoRepeat: true })), null);
  assert.equal(matchShortcut(null), null);
});

test('Ctrl+Alt+1/2/3 are the 50/62/75 split presets', () => {
  assert.equal(matchShortcut(key('1')), 'split-50');
  assert.equal(matchShortcut(key('2')), 'split-62');
  assert.equal(matchShortcut(key('3')), 'split-75');
  assert.equal(matchShortcut(key('4')), null);
  assert.equal(matchShortcut(key('1', { alt: false })), null);
});

test('every shortcut action has a label', async () => {
  const { SHORTCUT_LABELS } = await import('../src/lib/shortcuts.js');
  for (const a of ['toggle-slack', 'reload-focused', 'swap-sides', 'split-50', 'split-62', 'split-75']) assert.ok(SHORTCUT_LABELS[a], a);
});

// Card glmps-2-0-267 (spec glmps-2-0-263 task 5): macOS uses Cmd+Option.
test('macOS: Cmd+Option chords, and Ctrl+Alt does nothing there', async () => {
  const mac = (k, mods = {}) => key(k, { control: false, meta: true, ...mods });
  assert.equal(matchShortcut(mac('s'), { platform: 'darwin' }), 'toggle-slack');
  assert.equal(matchShortcut(mac('2'), { platform: 'darwin' }), 'split-62');
  assert.equal(matchShortcut(key('s'), { platform: 'darwin' }), null);
  assert.equal(matchShortcut(mac('s', { control: true }), { platform: 'darwin' }), null);
  assert.equal(matchShortcut(mac('s'), { platform: 'win32' }), null);
  assert.equal(matchShortcut(key('s'), { platform: 'win32' }), 'toggle-slack');
});

test('labels name the platform chord', async () => {
  const { shortcutLabels, SHORTCUT_LABELS } = await import('../src/lib/shortcuts.js');
  assert.deepEqual(shortcutLabels('win32'), SHORTCUT_LABELS);
  assert.equal(shortcutLabels('darwin')['toggle-slack'], 'Cmd+Option+S');
  assert.equal(shortcutLabels('darwin')['split-75'], 'Cmd+Option+3');
});

// Review of glmps-2-0-267: Option composes a character on a Mac keyboard
// (Option+S is a sharp s, Option+1 an inverted exclamation mark), so the
// chord is matched on the physical key.
test('macOS: Option-composed characters still match on the physical key', () => {
  const mac = (k, code) => key(k, { control: false, meta: true, code });
  assert.equal(matchShortcut(mac('\u00df', 'KeyS'), { platform: 'darwin' }), 'toggle-slack');
  assert.equal(matchShortcut(mac('\u00ae', 'KeyR'), { platform: 'darwin' }), 'reload-focused');
  assert.equal(matchShortcut(mac('\u2248', 'KeyX'), { platform: 'darwin' }), 'swap-sides');
  assert.equal(matchShortcut(mac('\u00a1', 'Digit1'), { platform: 'darwin' }), 'split-50');
  assert.equal(matchShortcut(mac('\u2122', 'Digit2'), { platform: 'darwin' }), 'split-62');
  assert.equal(matchShortcut(mac('\u00a3', 'Digit3'), { platform: 'darwin' }), 'split-75');
  assert.equal(matchShortcut(mac('\u02da', 'KeyK'), { platform: 'darwin' }), null);
  assert.equal(matchShortcut(key('s', { code: 'KeyS' })), 'toggle-slack');
  assert.equal(matchShortcut(key('1', { code: 'Numpad1' })), null, 'only the top-row digits');
});
