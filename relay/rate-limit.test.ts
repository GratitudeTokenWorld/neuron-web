import './test-data-dir.js';
import { describe, it, expect, beforeEach } from 'vitest';
import type { IncomingMessage } from 'http';
import {
  ipBucket, isLoopbackIp, isTrustedProxy, getClientIp, checkAndRecordIp, checkIpLimit, recordIpVerification,
  ipVerifyLog, IP_WINDOW_MS, IP_MAX_PER_DAY,
} from './rate-limit.js';
import type { WindowEntry } from '../src/engine/net/window-limiter.js';

/** The two fields getClientIp reads, nothing else. */
function req(remoteAddress: string | undefined, xff?: string) {
  return {
    socket: { remoteAddress },
    headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
  } as unknown as Pick<IncomingMessage, 'socket' | 'headers'>;
}

describe('isLoopbackIp — the only per-IP exemption (SCREENING.md S21)', () => {
  it('exempts IPv4 loopback, the whole 127/8, IPv6 ::1 and the v4-mapped form', () => {
    for (const ip of ['127.0.0.1', '127.1.2.3', '::1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1']) {
      expect(isLoopbackIp(ip), ip).toBe(true);
    }
  });

  it('does NOT exempt LAN ranges — every client of a home/office relay would skip the Sybil cap', () => {
    for (const ip of ['10.0.0.5', '192.168.1.10', '172.16.0.1', '::ffff:192.168.1.10', 'fe80::1']) {
      expect(isLoopbackIp(ip), ip).toBe(false);
    }
  });

  it("does NOT exempt 'unknown' (no socket address) — it is a limited shared bucket, never a free pass", () => {
    expect(isLoopbackIp('unknown')).toBe(false);
    expect(isLoopbackIp('')).toBe(false);
  });

  it('is anchored: a string merely CONTAINING a loopback address is not loopback', () => {
    for (const ip of ['127.0.0.1.evil', 'x127.0.0.1', '127.0.0.1:80', '::1:2', '1127.0.0.1']) {
      expect(isLoopbackIp(ip), ip).toBe(false);
    }
  });
});

describe('isTrustedProxy / getClientIp — who may set X-Forwarded-For', () => {
  const none = new Set<string>();

  it('trusts loopback (incl. v4-mapped) and the configured proxies only', () => {
    expect(isTrustedProxy('127.0.0.1', none)).toBe(true);
    expect(isTrustedProxy('::1', none)).toBe(true);
    expect(isTrustedProxy('::ffff:127.0.0.1', none)).toBe(true);
    expect(isTrustedProxy('203.0.113.7', none)).toBe(false);
    expect(isTrustedProxy('203.0.113.7', new Set(['203.0.113.7']))).toBe(true);
    expect(isTrustedProxy('::ffff:203.0.113.7', new Set(['203.0.113.7']))).toBe(true);
    expect(isTrustedProxy('', none)).toBe(false);
  });

  it('IGNORES X-Forwarded-For from an untrusted peer — else every request picks a fresh bucket', () => {
    expect(getClientIp(req('203.0.113.7', '1.2.3.4'), none)).toBe('203.0.113.7');
    // The forged header cannot claim loopback either.
    expect(getClientIp(req('203.0.113.7', '127.0.0.1'), none)).toBe('203.0.113.7');
  });

  it('honours the FIRST X-Forwarded-For entry from loopback or a trusted proxy, trimmed', () => {
    expect(getClientIp(req('127.0.0.1', ' 198.51.100.9 , 10.0.0.1'), none)).toBe('198.51.100.9');
    expect(getClientIp(req('::ffff:10.1.1.1', '198.51.100.9'), new Set(['10.1.1.1']))).toBe('198.51.100.9');
  });

  it('falls back to the socket address when a trusted peer sends no header', () => {
    expect(getClientIp(req('127.0.0.1'), none)).toBe('127.0.0.1');
    expect(getClientIp(req('::ffff:127.0.0.1', ''), none)).toBe('127.0.0.1');
  });

  it('strips the v4-mapped prefix, and answers "unknown" with no address at all', () => {
    expect(getClientIp(req('::ffff:203.0.113.7'), none)).toBe('203.0.113.7');
    expect(getClientIp(req(undefined), none)).toBe('unknown');
    expect(getClientIp(req(''), none)).toBe('unknown');
  });
});

describe('checkAndRecordIp — release / key-blob windows', () => {
  let log: Map<string, WindowEntry>;
  beforeEach(() => { log = new Map(); });

  it('admits exactly `max` per window, then refuses', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(checkAndRecordIp(log, '203.0.113.7', 3, t0 + i)).toBe(true);
    expect(checkAndRecordIp(log, '203.0.113.7', 3, t0 + 10)).toBe(false);
    expect(checkAndRecordIp(log, '203.0.113.7', 3, t0 + 11)).toBe(false);
    expect(log.get('203.0.113.7')!.count).toBe(3);   // a refusal does not count
  });

  it('opens a fresh window only after the old one fully elapses', () => {
    const t0 = 1_000_000;
    expect(checkAndRecordIp(log, 'a', 1, t0)).toBe(true);
    expect(checkAndRecordIp(log, 'a', 1, t0 + IP_WINDOW_MS)).toBe(false);       // boundary: still inside
    expect(checkAndRecordIp(log, 'a', 1, t0 + IP_WINDOW_MS + 1)).toBe(true);
    expect(log.get('a')).toEqual({ count: 1, windowStart: t0 + IP_WINDOW_MS + 1 });
  });

  it('keys per IP — one address exhausting its quota does not touch another', () => {
    expect(checkAndRecordIp(log, 'a', 1, 1)).toBe(true);
    expect(checkAndRecordIp(log, 'a', 1, 2)).toBe(false);
    expect(checkAndRecordIp(log, 'b', 1, 3)).toBe(true);
  });

  it("limits 'unknown' as ONE bucket shared by every address-less request", () => {
    expect(checkAndRecordIp(log, 'unknown', 2, 1)).toBe(true);
    expect(checkAndRecordIp(log, 'unknown', 2, 2)).toBe(true);
    expect(checkAndRecordIp(log, 'unknown', 2, 3)).toBe(false);
  });

  it('exempts loopback without recording it (so the map cannot grow from dev traffic)', () => {
    for (let i = 0; i < 10; i++) expect(checkAndRecordIp(log, '127.0.0.1', 1, i)).toBe(true);
    expect(log.size).toBe(0);
  });
});

describe('ipBucket', () => {
  it('leaves loopback recognisable, so a bucketed limit exempts it too, and buckets every other IPv6 address by its /64', () => {
    const log = new Map();
    for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) for (let i = 0; i < 3; i++) expect(checkAndRecordIp(log, ipBucket(ip), 1), ip).toBe(true);
    expect(log.size).toBe(0);
    expect(ipBucket('2a02:2f00:1:2:3:4:5:6')).toBe(ipBucket('2a02:2f00:1:2::9'));
    expect(checkAndRecordIp(log, ipBucket('::2'), 1)).toBe(true);
    expect(checkAndRecordIp(log, ipBucket('::3'), 1)).toBe(false);
  });
});

describe('checkIpLimit / recordIpVerification — the attestation cap', () => {
  beforeEach(() => { ipVerifyLog.clear(); });

  it('CHECKING never counts; only a recorded (successful) verification does', () => {
    for (let i = 0; i < 100; i++) expect(checkIpLimit('203.0.113.7', 'mainnet', 1_000)).toBe(true);
    expect(ipVerifyLog.size).toBe(0);
  });

  it('refuses once the per-network cap of recorded verifications is reached', () => {
    const t0 = 5_000;
    for (let i = 0; i < IP_MAX_PER_DAY.mainnet; i++) {
      expect(checkIpLimit('203.0.113.7', 'mainnet', t0)).toBe(true);
      recordIpVerification('203.0.113.7', t0);
    }
    expect(checkIpLimit('203.0.113.7', 'mainnet', t0)).toBe(false);
    // The same log is read against the looser testnet cap.
    expect(IP_MAX_PER_DAY.testnet).toBeGreaterThan(IP_MAX_PER_DAY.mainnet);
    expect(checkIpLimit('203.0.113.7', 'testnet', t0)).toBe(true);
  });

  it('re-admits after the window elapses, and the next record restarts the count', () => {
    const t0 = 5_000;
    for (let i = 0; i < IP_MAX_PER_DAY.mainnet; i++) recordIpVerification('x', t0);
    expect(checkIpLimit('x', 'mainnet', t0 + IP_WINDOW_MS)).toBe(false);
    expect(checkIpLimit('x', 'mainnet', t0 + IP_WINDOW_MS + 1)).toBe(true);
    recordIpVerification('x', t0 + IP_WINDOW_MS + 1);
    expect(ipVerifyLog.get('x')).toEqual({ count: 1, windowStart: t0 + IP_WINDOW_MS + 1 });
  });

  it('exempts loopback from the check however many are recorded', () => {
    for (let i = 0; i < 50; i++) recordIpVerification('127.0.0.1', 1);
    expect(checkIpLimit('127.0.0.1', 'mainnet', 1)).toBe(true);
  });
});
