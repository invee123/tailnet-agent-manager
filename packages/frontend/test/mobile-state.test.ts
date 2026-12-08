import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PendingDeviceRegistration } from '@tailnet-console/shared';
import {
  detectNewRegistrations,
  formatRelativeTime,
  getApprovalRootWarning,
  isSelfRegistration,
  normalizeNodeHostname,
  parseInitialView,
} from '../src/mobile-state.js';

function makeReg(hostname: string): PendingDeviceRegistration {
  return {
    id: `id-${hostname}`,
    hostname,
    displayName: hostname,
    sshUser: 'grant',
    sshPort: 22,
    tags: [],
    suggestedRoots: [`/home/grant`],
    suggestedOps: ['exec'],
    submittedBy: 'grant',
    submittedFromNode: 'other.ts.net',
    submittedFromIp: '100.64.0.9',
    submittedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

describe('parseInitialView', () => {
  it('prefers the ?view= query parameter over the hash', () => {
    assert.equal(parseInitialView('?view=files', '#terminal', false, 0), 'files');
    assert.equal(parseInitialView('?view=approvals', '#devices', true, 0), 'approvals');
  });

  it('reads valid views from the hash, normalizing case', () => {
    assert.equal(parseInitialView('', '#terminal', false, 0), 'terminal');
    assert.equal(parseInitialView('', '#FILES', false, 0), 'files');
    assert.equal(parseInitialView('', '#devices', true, 3), 'devices');
  });

  it('aliases #quick-run to exec', () => {
    assert.equal(parseInitialView('', '#quick-run', false, 0), 'exec');
    assert.equal(parseInitialView('?view=quick-run', '', true, 0), 'exec');
  });

  it('falls back to terminal on desktop when unspecified or invalid', () => {
    assert.equal(parseInitialView('', '', false, 0), 'terminal');
    assert.equal(parseInitialView('?view=bogus', '#nope', false, 2), 'terminal');
  });

  it('falls back to approvals on mobile with pending requests, else devices', () => {
    assert.equal(parseInitialView('', '', true, 1), 'approvals');
    assert.equal(parseInitialView('?view=bogus', '#nope', true, 4), 'approvals');
    assert.equal(parseInitialView('', '', true, 0), 'devices');
  });
});

describe('normalizeNodeHostname', () => {
  it('strips trailing dots and lowercases MagicDNS names', () => {
    assert.equal(normalizeNodeHostname('Hub.Tailnet.TS.Net.'), 'hub.tailnet.ts.net');
    assert.equal(normalizeNodeHostname('node..'), 'node');
  });

  it('trims surrounding whitespace', () => {
    assert.equal(normalizeNodeHostname('  Mac-Book  '), 'mac-book');
  });

  it('returns null for empty, dot-only, or missing input', () => {
    assert.equal(normalizeNodeHostname(''), null);
    assert.equal(normalizeNodeHostname('   '), null);
    assert.equal(normalizeNodeHostname('...'), null);
    assert.equal(normalizeNodeHostname(undefined), null);
  });
});

describe('isSelfRegistration', () => {
  it('matches across trailing dots and case differences', () => {
    assert.equal(isSelfRegistration('Hub.TS.Net.', 'hub.ts.net'), true);
    assert.equal(isSelfRegistration('hub.ts.net', 'HUB.TS.NET'), true);
  });

  it('returns false for mismatches or missing identity', () => {
    assert.equal(isSelfRegistration('hub.ts.net', 'other.ts.net'), false);
    assert.equal(isSelfRegistration(undefined, 'hub.ts.net'), false);
    assert.equal(isSelfRegistration('', 'hub.ts.net'), false);
    assert.equal(isSelfRegistration('hub.ts.net', ''), false);
  });
});

describe('formatRelativeTime', () => {
  const now = Date.parse('2026-12-08T12:00:00.000Z');
  const iso = (msAgo: number): string => new Date(now - msAgo).toISOString();

  it('reports just now under 45 seconds, including small clock skew', () => {
    assert.equal(formatRelativeTime(iso(0), now), 'just now');
    assert.equal(formatRelativeTime(iso(44_000), now), 'just now');
    assert.equal(formatRelativeTime(new Date(now + 30_000).toISOString(), now), 'just now');
  });

  it('reports minutes, hours, and days', () => {
    assert.equal(formatRelativeTime(iso(60_000), now), '1m ago');
    assert.equal(formatRelativeTime(iso(5 * 60_000), now), '5m ago');
    assert.equal(formatRelativeTime(iso(3 * 3_600_000), now), '3h ago');
    assert.equal(formatRelativeTime(iso(23 * 3_600_000), now), '23h ago');
    assert.equal(formatRelativeTime(iso(2 * 86_400_000), now), '2d ago');
    assert.equal(formatRelativeTime(iso(29 * 86_400_000), now), '29d ago');
  });

  it('falls back to YYYY-MM-DD at 30 days or older', () => {
    const old = formatRelativeTime(iso(45 * 86_400_000), now);
    assert.match(old, /^\d{4}-\d{2}-\d{2}$/);
    const expected = new Date(now - 45 * 86_400_000);
    const pad = (n: number): string => String(n).padStart(2, '0');
    assert.equal(
      old,
      `${expected.getFullYear()}-${pad(expected.getMonth() + 1)}-${pad(expected.getDate())}`,
    );
  });

  it('returns an empty string for invalid timestamps', () => {
    assert.equal(formatRelativeTime('not-a-date', now), '');
    assert.equal(formatRelativeTime('', now), '');
  });
});

describe('detectNewRegistrations', () => {
  it('returns only hostnames absent from the previous snapshot', () => {
    const a = makeReg('a.ts.net');
    const b = makeReg('b.ts.net');
    const c = makeReg('c.ts.net');
    assert.deepEqual(detectNewRegistrations(new Set(['a.ts.net']), [a, b, c]), [b, c]);
    assert.deepEqual(detectNewRegistrations(new Set(), [a]), [a]);
    assert.deepEqual(detectNewRegistrations(new Set(['a.ts.net', 'b.ts.net']), [a, b]), []);
  });
});

describe('getApprovalRootWarning', () => {
  it('errors when no roots are provided', () => {
    assert.deepEqual(getApprovalRootWarning([]), {
      level: 'error',
      message: 'At least one Allowed Root path is required before approving.',
    });
  });

  it('warns on a broad root', () => {
    assert.deepEqual(getApprovalRootWarning(['/']), {
      level: 'warn',
      message: 'Broad root (/) requested — consider narrowing to a home or project directory.',
    });
    assert.equal(getApprovalRootWarning(['/home/grant', '/']).level, 'warn');
  });

  it('returns null for narrowed roots', () => {
    assert.equal(getApprovalRootWarning(['/home/grant']), null);
    assert.equal(getApprovalRootWarning(['/home/grant', '/Projects']), null);
  });
});
