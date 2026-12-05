import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { HIDDEN_ARG, closeAction, isHiddenStart, loginItemSettings } = require('../electron/startup.cjs');

test('the installed app registers to start with Windows in the background', () => {
  assert.deepEqual(loginItemSettings(), { openAtLogin: true, args: [HIDDEN_ARG] });
});

test('only a start from Windows (with the argument) hides the window', () => {
  const exe = 'C:\Programs\LP Media Center\LP Media Center.exe';
  assert.equal(isHiddenStart([exe, HIDDEN_ARG]), true);
  assert.equal(isHiddenStart([exe], { wasOpenedAtLogin: true }), true);
  assert.equal(isHiddenStart([exe]), false);
  assert.equal(isHiddenStart([exe, '--updated'], { wasOpenedAtLogin: false }), false);
  assert.equal(isHiddenStart(), false);
});

test('the X hides the installed app to the tray, unless it is really quitting', () => {
  assert.equal(closeAction({ packaged: true, quitting: false }), 'hide');
  assert.equal(closeAction({ packaged: true, quitting: true }), 'close');
  assert.equal(closeAction({ packaged: false, quitting: false }), 'close');
});
