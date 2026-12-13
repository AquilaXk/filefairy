import { describe, it, expect, afterEach, vi } from 'vitest';
import dns, { type LookupAddress, type LookupOptions } from 'node:dns';
import net from 'node:net';
import {
  isBlockedIp,
  isBlockedIpv4,
  isBlockedIpv6,
  isPrivateOrRestrictedHost,
  parseIpv4MappedIpv6,
  ssrfSafeLookup,
} from '../src/lib/security/ssrf';

/**
 * The connect-time lookup must speak both shapes of the Node lookup contract: a single
 * (address, family) pair, and the `{ all: true }` array that Happy Eyeballs
 * (autoSelectFamily, on by default since Node 20) requests. Restricted IPs are refused either way.
 */

const PUBLIC_V4 = '93.184.215.14';
const PUBLIC_V6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';
const PUBLIC_ADDRESSES: LookupAddress[] = [
  { address: PUBLIC_V4, family: 4 },
  { address: PUBLIC_V6, family: 6 },
];
const HTTP_PORT = 80;

type LookupResult = { err: NodeJS.ErrnoException | null; address: string | LookupAddress[]; family?: number };

function mockResolver(addresses: LookupAddress[]) {
  return vi.spyOn(dns, 'lookup').mockImplementation(((
    _host: string,
    _opts: unknown,
    cb: (err: NodeJS.ErrnoException | null, addrs: LookupAddress[]) => void
  ) => {
    process.nextTick(() => cb(null, addresses));
  }) as never);
}

function lookup(hostname: string, options: LookupOptions): Promise<LookupResult> {
  return new Promise((resolve) => {
    ssrfSafeLookup(hostname, options, (err, address, family) => resolve({ err, address, family }));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ssrfSafeLookup', () => {
  it('returns every validated address when called with { all: true }', async () => {
    mockResolver(PUBLIC_ADDRESSES);
    const result = await lookup('pinned.example', { all: true });
    expect(result.err).toBeNull();
    expect(result.address).toEqual([
      { address: PUBLIC_V4, family: 4 },
      { address: PUBLIC_V6, family: 6 },
    ]);
  });

  it('returns a single address and family without { all: true }', async () => {
    mockResolver(PUBLIC_ADDRESSES);
    const result = await lookup('pinned.example', {});
    expect(result.err).toBeNull();
    expect(result.address).toBe(PUBLIC_V4);
    expect(result.family).toBe(4);
  });

  it('honours a requested address family', async () => {
    mockResolver(PUBLIC_ADDRESSES);
    const single = await lookup('pinned.example', { family: 6 });
    expect(single.err).toBeNull();
    expect(single.address).toBe(PUBLIC_V6);
    expect(single.family).toBe(6);

    const all = await lookup('pinned.example', { family: 6, all: true });
    expect(all.address).toEqual([{ address: PUBLIC_V6, family: 6 }]);
  });

  it('refuses a literal loopback host without resolving it', async () => {
    const resolver = mockResolver(PUBLIC_ADDRESSES);
    const result = await lookup('127.0.0.1', { all: true });
    expect(result.err?.message).toMatch(/SSRF blocked: host 127\.0\.0\.1 is restricted/);
    expect(resolver).not.toHaveBeenCalled();
  });

  it('refuses a hostname when any resolved address is private', async () => {
    mockResolver([{ address: PUBLIC_V4, family: 4 }, { address: '10.0.0.7', family: 4 }]);
    const result = await lookup('rebind.example', { all: true });
    expect(result.err?.message).toMatch(/SSRF blocked: resolved IP 10\.0\.0\.7 is restricted/);
  });

  it('refuses a hostname that resolves to no address', async () => {
    mockResolver([]);
    const result = await lookup('empty.example', {});
    expect(result.err?.message).toMatch(/could not resolve host empty\.example/);
  });

  it('lets net.connect with autoSelectFamily attempt the validated address', async () => {
    mockResolver(PUBLIC_ADDRESSES);
    expect(typeof ssrfSafeLookup).toBe('function');
    const lookupSpy = vi.fn(ssrfSafeLookup);
    const attempt = await new Promise<{ ip: string; port: number; family: number }>((resolve, reject) => {
      const socket = net.connect({ host: 'pinned.example', port: HTTP_PORT, lookup: lookupSpy, autoSelectFamily: true });
      socket.once('connectionAttempt', (ip: string, port: number, family: number) => {
        // Destroy after the attempt has started; destroying inside the event races Node's connect call.
        setImmediate(() => socket.destroy());
        resolve({ ip, port, family });
      });
      socket.once('error', (err) => {
        socket.destroy();
        reject(err);
      });
    });
    expect(lookupSpy).toHaveBeenCalledWith('pinned.example', expect.objectContaining({ all: true }), expect.any(Function));
    expect(attempt).toEqual({ ip: PUBLIC_V4, port: HTTP_PORT, family: 4 });
  });

  it('strips repeated trailing dots linearly before host restriction checks', async () => {
    const resolver = mockResolver(PUBLIC_ADDRESSES);
    const blocked = await lookup(`localhost${'.'.repeat(20_000)}`, { all: true });
    expect(blocked.err?.message).toMatch(/SSRF blocked/);
    expect(resolver).not.toHaveBeenCalled();

    const allowed = await lookup(`pinned.example${'.'.repeat(20_000)}`, {});
    expect(allowed.err).toBeNull();
    expect(allowed.address).toBe(PUBLIC_V4);
  });
});

describe('parseIpv4MappedIpv6 and IPv4-mapped IPv6 blocking', () => {
  it('parses compressed and expanded hex IPv4-mapped IPv6 addresses to dotted IPv4', () => {
    expect(parseIpv4MappedIpv6('::ffff:7f00:0001')).toBe('127.0.0.1');
    expect(parseIpv4MappedIpv6('::FFFF:a9fe:a9fe')).toBe('169.254.169.254');
    expect(parseIpv4MappedIpv6('::ffff:0a00:0001')).toBe('10.0.0.1');
    expect(parseIpv4MappedIpv6('0:0:0:0:0:ffff:c0a8:0101')).toBe('192.168.1.1');
    expect(parseIpv4MappedIpv6('::ffff:5db8:d70e')).toBe('93.184.215.14');
    expect(parseIpv4MappedIpv6('::ffff:127.0.0.1')).toBe('127.0.0.1');
  });

  it('returns null for non-mapped IPv6 and malformed mapped suffixes', () => {
    expect(parseIpv4MappedIpv6('::1')).toBeNull();
    expect(parseIpv4MappedIpv6(PUBLIC_V6)).toBeNull();
    expect(parseIpv4MappedIpv6('::ffff:7f00')).toBeNull();
    expect(parseIpv4MappedIpv6('::ffff:zzzz:0001')).toBeNull();
  });

  it('blocks private/loopback/metadata IPv4-mapped IPv6 hex addresses and allows public ones', () => {
    for (const restricted of [
      '::ffff:7f00:0001',
      '::ffff:a9fe:a9fe',
      '::ffff:0a00:0001',
      '0:0:0:0:0:ffff:c0a8:0101',
      '[::ffff:7f00:0001]',
      '::ffff:zzzz:0001',
    ]) {
      expect(isBlockedIpv6(restricted), restricted).toBe(true);
      expect(isBlockedIp(restricted), restricted).toBe(true);
    }
    expect(isBlockedIpv6('::ffff:5db8:d70e')).toBe(false);
    expect(isBlockedIp('::ffff:5db8:d70e')).toBe(false);
  });

  it('refuses non-canonical IPs, IPv6 zone IDs, malformed host inputs, and all restricted host suffixes', () => {
    expect(isBlockedIpv4('93.184.215.14')).toBe(false);
    expect(isBlockedIpv4('127.0.0.1')).toBe(true);
    expect(isBlockedIpv4('not-an-ip')).toBe(true);
    expect(isBlockedIpv4('2130706433')).toBe(true);

    expect(isBlockedIpv6('fe80::1%eth0')).toBe(true);
    expect(isBlockedIpv6(`${PUBLIC_V6}%en0`)).toBe(true);
    expect(isBlockedIpv6(PUBLIC_V6)).toBe(false);

    expect(isBlockedIp(PUBLIC_V4)).toBe(false);
    expect(isBlockedIp(PUBLIC_V6)).toBe(false);
    expect(isBlockedIp('::1')).toBe(true);
    expect(isBlockedIp('2130706433')).toBe(true);
    expect(isBlockedIp('127.1')).toBe(true);
    expect(isBlockedIp('not-an-ip')).toBe(true);

    expect(isPrivateOrRestrictedHost('')).toBe(true);
    expect(isPrivateOrRestrictedHost(null as unknown as string)).toBe(true);
    expect(isPrivateOrRestrictedHost('...')).toBe(true);
    expect(isPrivateOrRestrictedHost('[93.184.215.14]')).toBe(false);
    expect(isPrivateOrRestrictedHost(`[${PUBLIC_V6}]`)).toBe(false);
    expect(isPrivateOrRestrictedHost('[::1]')).toBe(true);
    expect(isPrivateOrRestrictedHost('[a.local')).toBe(true);
    expect(isPrivateOrRestrictedHost('a.local]')).toBe(false);

    for (const restrictedHost of [
      'localhost',
      'metadata',
      'metadata.google.internal',
      'instance-data',
      'printer.local',
      'service.internal',
      'sub.localhost',
      '1.0.0.127.in-addr.arpa',
      'router.lan',
      'nas.home',
      'intranet.corp',
      'hidden.onion',
      'example.invalid',
      'site.test',
      'fe80::1%eth0',
      '2130706433',
    ]) {
      expect(isPrivateOrRestrictedHost(restrictedHost), restrictedHost).toBe(true);
    }
    expect(isPrivateOrRestrictedHost('public.example.org')).toBe(false);
  });
});
