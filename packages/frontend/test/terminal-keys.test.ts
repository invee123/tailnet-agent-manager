import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { applyStickyCtrl, MOBILE_TERM_KEYS } from '../src/terminal-keys.js';

describe('applyStickyCtrl', () => {
  it('maps lowercase a-z to control codes \\x01-\\x1a', () => {
    for (let i = 0; i < 26; i += 1) {
      const letter = String.fromCharCode(97 + i);
      assert.equal(applyStickyCtrl(letter), String.fromCharCode(i + 1), `ctrl+${letter}`);
    }
    assert.equal(applyStickyCtrl('a'), '\x01');
    assert.equal(applyStickyCtrl('c'), '\x03');
    assert.equal(applyStickyCtrl('z'), '\x1a');
  });

  it('maps uppercase A-Z to the same control codes as lowercase', () => {
    for (let i = 0; i < 26; i += 1) {
      const letter = String.fromCharCode(65 + i);
      assert.equal(applyStickyCtrl(letter), String.fromCharCode(i + 1), `ctrl+${letter}`);
    }
    assert.equal(applyStickyCtrl('A'), '\x01');
    assert.equal(applyStickyCtrl('Z'), '\x1a');
  });

  it('maps bracket, backslash, caret, and underscore to their control codes', () => {
    assert.equal(applyStickyCtrl('['), '\x1b');
    assert.equal(applyStickyCtrl('\\'), '\x1c');
    assert.equal(applyStickyCtrl(']'), '\x1d');
    assert.equal(applyStickyCtrl('^'), '\x1e');
    assert.equal(applyStickyCtrl('_'), '\x1f');
  });

  it('returns null for multi-character input', () => {
    assert.equal(applyStickyCtrl(''), null);
    assert.equal(applyStickyCtrl('ab'), null);
    assert.equal(applyStickyCtrl('abc'), null);
    assert.equal(applyStickyCtrl('\x1b[D'), null);
  });

  it('returns null for digits, whitespace, and unmapped punctuation', () => {
    assert.equal(applyStickyCtrl('0'), null);
    assert.equal(applyStickyCtrl('1'), null);
    assert.equal(applyStickyCtrl('9'), null);
    assert.equal(applyStickyCtrl(' '), null);
    assert.equal(applyStickyCtrl('.'), null);
    assert.equal(applyStickyCtrl(';'), null);
    assert.equal(applyStickyCtrl('='), null);
  });
});

describe('MOBILE_TERM_KEYS', () => {
  const byLabel = new Map(MOBILE_TERM_KEYS.map((key) => [key.label, key]));

  it('includes the core editing and signal keys', () => {
    for (const label of ['Esc', 'Tab', 'Ctrl', '^C', '^D', '^B', '^Z']) {
      assert.ok(byLabel.has(label), `missing key ${label}`);
    }
  });

  it('includes all four arrow keys with xterm escape sequences', () => {
    assert.equal(byLabel.get('←')?.sequence, '\x1b[D');
    assert.equal(byLabel.get('↓')?.sequence, '\x1b[B');
    assert.equal(byLabel.get('↑')?.sequence, '\x1b[A');
    assert.equal(byLabel.get('→')?.sequence, '\x1b[C');
  });

  it('declares Ctrl as a sticky modifier without a sequence', () => {
    const ctrl = byLabel.get('Ctrl');
    assert.ok(ctrl);
    assert.equal(ctrl.modifier, 'ctrl');
    assert.equal(ctrl.sequence, undefined);
  });

  it('maps Esc, Tab, ^C, and ^B to their terminal sequences', () => {
    assert.equal(byLabel.get('Esc')?.sequence, '\x1b');
    assert.equal(byLabel.get('Tab')?.sequence, '\t');
    assert.equal(byLabel.get('^C')?.sequence, '\x03');
    assert.equal(byLabel.get('^B')?.sequence, '\x02');
  });

  it('gives every key a unique id, label, and aria-label', () => {
    const ids = new Set<string>();
    for (const key of MOBILE_TERM_KEYS) {
      assert.ok(key.id && key.label && key.ariaLabel, `incomplete spec ${key.id}`);
      assert.ok(!ids.has(key.id), `duplicate id ${key.id}`);
      ids.add(key.id);
    }
  });
});
