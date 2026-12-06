import { ALL_DEVICE_OPS, type DeviceOp } from '@tailnet-console/shared';

export type ElChild = Node | string | null | undefined | false;

export interface ElOptions {
  className?: string;
  text?: string;
  attrs?: Record<string, string>;
  dataset?: Record<string, string>;
  on?: Partial<{ [E in keyof HTMLElementEventMap]: (ev: HTMLElementEventMap[E]) => void }>;
  type?: string;
  value?: string;
  placeholder?: string;
  title?: string;
  disabled?: boolean;
  required?: boolean;
  readOnly?: boolean;
  checked?: boolean;
  rows?: number;
  min?: string;
  max?: string;
  colSpan?: number;
  href?: string;
  download?: string;
  label?: string;
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts?: ElOptions | null,
  ...children: ElChild[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (opts) {
    if (opts.className !== undefined) node.className = opts.className;
    if (opts.text !== undefined) node.textContent = opts.text;
    if (opts.title !== undefined) node.title = opts.title;
    if (opts.attrs) {
      for (const [k, v] of Object.entries(opts.attrs)) {
        node.setAttribute(k, v);
      }
    }
    if (opts.dataset) {
      for (const [k, v] of Object.entries(opts.dataset)) {
        node.dataset[k] = v;
      }
    }
    if (opts.on) {
      for (const [ev, handler] of Object.entries(opts.on)) {
        if (handler) node.addEventListener(ev, handler as EventListener);
      }
    }
    const target = node as unknown as Record<string, unknown>;
    for (const key of [
      'type',
      'value',
      'placeholder',
      'disabled',
      'required',
      'readOnly',
      'checked',
      'rows',
      'min',
      'max',
      'colSpan',
      'href',
      'download',
      'label',
    ] as const) {
      if (opts[key] !== undefined) {
        target[key] = opts[key];
      }
    }
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child);
    }
  }
  return node;
}

export function makeInput(placeholder: string, opts?: ElOptions): HTMLInputElement {
  return el('input', { type: 'text', className: 'input', placeholder, ...opts });
}

export function makeField(labelText: string, control: HTMLElement): HTMLLabelElement {
  return el(
    'label',
    { className: 'form-field' },
    el('span', { className: 'field-label', text: labelText }),
    control,
  );
}

export function makeChip(text: string, className = 'chip'): HTMLSpanElement {
  return el('span', { className, text });
}

export function makeOpsCheckboxes(isChecked: (op: DeviceOp) => boolean): {
  row: HTMLDivElement;
  map: Map<DeviceOp, HTMLInputElement>;
} {
  const map = new Map<DeviceOp, HTMLInputElement>();
  const row = el('div', { className: 'ops-row' });
  for (const op of ALL_DEVICE_OPS) {
    const cb = el('input', { type: 'checkbox', checked: isChecked(op) });
    map.set(op, cb);
    row.append(el('label', { className: 'check-label' }, cb, op));
  }
  return { row, map };
}

export function parseLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}
