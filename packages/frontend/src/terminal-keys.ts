import { el } from './dom.js';

/**
 * Mobile touch keybar for the terminal view.
 *
 * The key specs and the sticky-Ctrl helper are DOM-free so they stay
 * unit-testable under `node --test`; only `TerminalKeybar` touches the DOM.
 */

export interface TerminalKeySpec {
  id: string;
  label: string;
  ariaLabel: string;
  /** Raw bytes sent to the terminal when the key is tapped. */
  sequence?: string;
  /** Sticky modifier: arms Ctrl until the next keystroke. */
  modifier?: 'ctrl';
}

export const MOBILE_TERM_KEYS: readonly TerminalKeySpec[] = [
  { id: 'esc', label: 'Esc', ariaLabel: 'Escape', sequence: '\x1b' },
  { id: 'tab', label: 'Tab', ariaLabel: 'Tab', sequence: '\t' },
  { id: 'ctrl', label: 'Ctrl', ariaLabel: 'Sticky Ctrl', modifier: 'ctrl' },
  { id: 'ctrl-c', label: '^C', ariaLabel: 'Ctrl+C interrupt', sequence: '\x03' },
  { id: 'ctrl-d', label: '^D', ariaLabel: 'Ctrl+D end of input', sequence: '\x04' },
  { id: 'ctrl-b', label: '^B', ariaLabel: 'tmux prefix Ctrl+B', sequence: '\x02' },
  { id: 'ctrl-z', label: '^Z', ariaLabel: 'Ctrl+Z suspend', sequence: '\x1a' },
  { id: 'arrow-left', label: '←', ariaLabel: 'Left arrow', sequence: '\x1b[D' },
  { id: 'arrow-down', label: '↓', ariaLabel: 'Down arrow', sequence: '\x1b[B' },
  { id: 'arrow-up', label: '↑', ariaLabel: 'Up arrow', sequence: '\x1b[A' },
  { id: 'arrow-right', label: '→', ariaLabel: 'Right arrow', sequence: '\x1b[C' },
  { id: 'pipe', label: '|', ariaLabel: 'Pipe', sequence: '|' },
  { id: 'slash', label: '/', ariaLabel: 'Slash', sequence: '/' },
  { id: 'tilde', label: '~', ariaLabel: 'Tilde', sequence: '~' },
  { id: 'dash', label: '-', ariaLabel: 'Dash', sequence: '-' },
];

/**
 * Applies sticky Ctrl to a single keystroke: `a`–`z` / `A`–`Z` become their
 * control codes (`& 0x1f`), plus the standard bracket/caret/underscore codes.
 * Returns null when the input cannot be combined with Ctrl (multi-char paste,
 * digits, punctuation) so the caller can fall through to a plain send.
 */
export function applyStickyCtrl(input: string): string | null {
  if (input.length !== 1) return null;
  const char = input;
  const code = char.charCodeAt(0);
  if (code >= 97 && code <= 122) return String.fromCharCode(code & 0x1f); // a-z
  if (code >= 65 && code <= 90) return String.fromCharCode(code & 0x1f); // A-Z
  switch (char) {
    case '[':
      return '\x1b';
    case '\\':
      return '\x1c';
    case ']':
      return '\x1d';
    case '^':
      return '\x1e';
    case '_':
      return '\x1f';
    default:
      return null;
  }
}

export interface TerminalKeybarCallbacks {
  onSendData: (data: string) => void;
  onAdjustFont: (delta: number) => void;
}

export class TerminalKeybar {
  readonly element: HTMLDivElement;
  private readonly ctrlButton: HTMLButtonElement;
  private readonly keys: readonly TerminalKeySpec[];
  private readonly buttons: HTMLButtonElement[] = [];
  private ctrlArmed = false;

  constructor(private readonly callbacks: TerminalKeybarCallbacks) {
    this.keys = MOBILE_TERM_KEYS;
    this.ctrlButton = el('button', { type: 'button', className: 'term-key term-key-ctrl hidden' });
    this.element = el(
      'div',
      {
        className: 'term-keybar',
        attrs: { role: 'toolbar', 'aria-label': 'Terminal touch keys' },
      },
      ...this.buildButtons(),
    );
  }

  /** True while the sticky-Ctrl modifier is armed. */
  isCtrlArmed(): boolean {
    return this.ctrlArmed;
  }

  /** Clears the sticky-Ctrl state (after one converted keystroke, or on detach). */
  disarmCtrl(): void {
    this.ctrlArmed = false;
    this.ctrlButton.classList.remove('active');
    this.ctrlButton.setAttribute('aria-pressed', 'false');
  }

  /** Enables/disables every key; disabling also clears the armed Ctrl. */
  setEnabled(enabled: boolean): void {
    for (const button of this.buttons) button.disabled = !enabled;
    if (!enabled) this.disarmCtrl();
  }

  private buildButtons(): HTMLButtonElement[] {
    const fontMinus = el('button', {
      type: 'button',
      className: 'term-key term-key-font',
      text: 'A-',
      attrs: { 'aria-label': 'Decrease font size' },
    });
    this.attachHandlers(fontMinus, () => this.callbacks.onAdjustFont(-1));
    const fontPlus = el('button', {
      type: 'button',
      className: 'term-key term-key-font',
      text: 'A+',
      attrs: { 'aria-label': 'Increase font size' },
    });
    this.attachHandlers(fontPlus, () => this.callbacks.onAdjustFont(1));
    const buttons: HTMLButtonElement[] = [];
    for (const key of this.keys) {
      buttons.push(this.buildKeyButton(key));
    }
    buttons.push(fontMinus, fontPlus);
    this.buttons.push(...buttons);
    return buttons;
  }

  private buildKeyButton(key: TerminalKeySpec): HTMLButtonElement {
    const isCtrl = key.modifier === 'ctrl';
    if (isCtrl) {
      // Keep the single shared Ctrl instance so external state stays in sync.
      this.ctrlButton.textContent = key.label;
      this.ctrlButton.setAttribute('aria-label', key.ariaLabel);
      this.ctrlButton.setAttribute('aria-pressed', 'false');
      this.ctrlButton.classList.remove('hidden');
      this.attachHandlers(this.ctrlButton, () => this.toggleCtrl());
      return this.ctrlButton;
    }
    const button = el('button', {
      type: 'button',
      className: 'term-key',
      text: key.label,
      attrs: { 'aria-label': key.ariaLabel },
    });
    this.attachHandlers(button, () => {
      if (key.sequence === undefined) return;
      // Any regular key press cancels a pending sticky Ctrl.
      this.disarmCtrl();
      this.callbacks.onSendData(key.sequence);
    });
    return button;
  }

  private toggleCtrl(): void {
    if (this.ctrlArmed) {
      this.disarmCtrl();
      return;
    }
    this.ctrlArmed = true;
    this.ctrlButton.classList.add('active');
    this.ctrlButton.setAttribute('aria-pressed', 'true');
  }

  /**
   * Taps must never move focus away from xterm.js (which drops the soft
   * keyboard on iOS/Android), so pointerdown and mousedown are cancelled
   * before the click fires.
   */
  private attachHandlers(button: HTMLButtonElement, onClick: () => void): void {
    const prevent = (event: Event): void => event.preventDefault();
    button.addEventListener('pointerdown', prevent);
    button.addEventListener('mousedown', prevent);
    button.addEventListener('click', () => {
      if (button.disabled) return;
      onClick();
    });
  }
}
