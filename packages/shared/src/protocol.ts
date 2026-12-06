export type TerminalClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'ping' };

export type TerminalServerMessage =
  | { type: 'ready'; device: string; session: string; cols: number; rows: number }
  | { type: 'output'; data: string }
  | { type: 'exit'; code: number | null; signal: string | null }
  | { type: 'error'; message: string }
  | { type: 'pong' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function clampTerminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } {
  const parsedCols = typeof cols === 'number' && Number.isFinite(cols) ? Math.trunc(cols) : 100;
  const parsedRows = typeof rows === 'number' && Number.isFinite(rows) ? Math.trunc(rows) : 30;
  return {
    cols: Math.min(400, Math.max(20, parsedCols)),
    rows: Math.min(200, Math.max(5, parsedRows)),
  };
}

export function parseTerminalClientMessage(raw: string): TerminalClientMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return null;
  }
  switch (parsed.type) {
    case 'input':
      return typeof parsed.data === 'string' ? { type: 'input', data: parsed.data } : null;
    case 'resize': {
      if (typeof parsed.cols !== 'number' || typeof parsed.rows !== 'number') {
        return null;
      }
      const size = clampTerminalSize(parsed.cols, parsed.rows);
      return { type: 'resize', cols: size.cols, rows: size.rows };
    }
    case 'ping':
      return { type: 'ping' };
    default:
      return null;
  }
}

export function parseTerminalServerMessage(raw: string): TerminalServerMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    return null;
  }
  switch (parsed.type) {
    case 'ready':
      if (
        typeof parsed.device === 'string' &&
        typeof parsed.session === 'string' &&
        typeof parsed.cols === 'number' &&
        typeof parsed.rows === 'number'
      ) {
        return {
          type: 'ready',
          device: parsed.device,
          session: parsed.session,
          cols: parsed.cols,
          rows: parsed.rows,
        };
      }
      return null;
    case 'output':
      return typeof parsed.data === 'string' ? { type: 'output', data: parsed.data } : null;
    case 'exit':
      return {
        type: 'exit',
        code: typeof parsed.code === 'number' ? parsed.code : null,
        signal: typeof parsed.signal === 'string' ? parsed.signal : null,
      };
    case 'error':
      return typeof parsed.message === 'string' ? { type: 'error', message: parsed.message } : null;
    case 'pong':
      return { type: 'pong' };
    default:
      return null;
  }
}
