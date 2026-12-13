import dns from 'node:dns';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as fetchUrlRoute } from '../src/app/api/fetch-url/route';
import { isPublicAddress } from '../src/lib/conversions/public-address';
import { convertWithWebCodecs } from '../src/lib/edge/pipelines/webcodecs-pipeline';
import * as webcodecsWorker from '../src/lib/edge/workers/webcodecs.worker';
import { OutboundRequestBlockedError, safeFetch } from '../src/lib/security/safe-fetch';
import { isBlockedIp, isBlockedIpv6, isPrivateOrRestrictedHost, ssrfSafeLookup } from '../src/lib/security/ssrf';

const ROOT = path.resolve(__dirname, '..');

function collectMessageLeaves(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      out.push([full, value]);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      out.push(...collectMessageLeaves(value as Record<string, unknown>, full));
    }
  }
  return out;
}

function listTsxFiles(dir: string): string[] {
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listTsxFiles(full));
    else if (entry.name.endsWith('.tsx') || entry.name.endsWith('.ts')) found.push(full);
  }
  return found.sort();
}

describe('P1-3 SSRF hardening audit across IPv6 zone IDs, embedded credentials, and DNS rebinding', () => {
  const PUBLIC_IP = '93.184.215.14';
  let agent: MockAgent;

  beforeEach(() => {
    vi.stubEnv('TRUSTED_PROXIES', '127.0.0.1/32');
    agent = new MockAgent();
    agent.disableNetConnect();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await agent.close();
  });

  it('refuses interface-scoped IPv6 zone-ID addresses even when their prefix is global unicast', () => {
    for (const zoned of [
      '2606:4700:4700::1111%lo0',
      '2606:4700:4700::1111%eth0',
      '2606:4700:4700::1111%25lo0',
      '[2606:4700:4700::1111%1]',
      'fe80::1%eth0',
      'fe80::1%en0',
      '[fe80::1%25lo0]',
      '127.0.0.1%eth0',
    ]) {
      expect(isPublicAddress(zoned), zoned).toBe(false);
      expect(isBlockedIpv6(zoned), zoned).toBe(true);
      expect(isBlockedIp(zoned), zoned).toBe(true);
      expect(isPrivateOrRestrictedHost(zoned), zoned).toBe(true);
    }
    // Unscoped global unicast remains allowed.
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    expect(isBlockedIpv6('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateOrRestrictedHost('2606:4700:4700::1111')).toBe(false);
  });

  it('refuses octal, hex, decimal, short IPv4, CGNAT, IPv4-mapped IPv6, and trailing-dot internal hosts', () => {
    for (const host of [
      'localhost.',
      'metadata.google.internal.',
      '0177.0.0.1',
      '0x7f000001',
      '2130706433',
      '127.1',
      '100.64.0.1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:169.254.169.254',
      '::ffff:0177.0.0.1',
      '::ffff:127.1',
      '0.0.0.0',
    ]) {
      expect(isPrivateOrRestrictedHost(host), host).toBe(true);
    }
  });

  it('refuses embedded URL credentials on both initial request and redirect hop in safeFetch without leaking them', async () => {
    vi.spyOn(dns.promises, 'lookup').mockImplementation((async () => [{ address: PUBLIC_IP, family: 4 }]) as never);

    let initialErr: unknown;
    try {
      await safeFetch('https://alice:s3cr3t-pass@files.example.org/data.csv', {}, { dispatcher: agent });
    } catch (err) {
      initialErr = err;
    }
    expect(initialErr).toBeInstanceOf(OutboundRequestBlockedError);
    expect((initialErr as OutboundRequestBlockedError).target).toBe('https://files.example.org/data.csv');
    expect((initialErr as Error).message).toBe(
      'Outbound request to "https://files.example.org/data.csv" blocked: embedded credentials in URL are not allowed'
    );

    // Redirect hop pointing at a URL with embedded credentials must also fail closed.
    agent
      .get('https://files.example.org')
      .intercept({ path: '/redir', method: 'GET' })
      .reply(302, '', { headers: { location: 'https://bob:topsecret@cdn.example.net/out.csv' } });

    let redirErr: unknown;
    try {
      await safeFetch('https://files.example.org/redir', {}, { dispatcher: agent });
    } catch (err) {
      redirErr = err;
    }
    expect(redirErr).toBeInstanceOf(OutboundRequestBlockedError);
    expect((redirErr as OutboundRequestBlockedError).target).toBe('https://cdn.example.net/out.csv');
    expect((redirErr as Error).message).toBe(
      'Outbound request to "https://cdn.example.net/out.csv" blocked: embedded credentials in URL are not allowed'
    );
  });

  it('refuses embedded URL credentials in POST /api/fetch-url with 400 invalid_url', async () => {
    const req = new NextRequest('http://127.0.0.1/api/fetch-url', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.42',
      },
      body: JSON.stringify({ url: 'https://alice:s3cr3t@files.example.org/doc.pdf' }),
    });
    const res = await fetchUrlRoute(req);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; error?: string };
    expect(body.code).toBe('invalid_url');
    expect(JSON.stringify(body)).not.toContain('s3cr3t');
  });

  it('rejects DNS rebinding responses containing both a public and a private IP in ssrfSafeLookup', async () => {
    vi.spyOn(dns, 'lookup').mockImplementation(((
      _host: string,
      _opts: unknown,
      cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void
    ) => {
      cb(null, [
        { address: PUBLIC_IP, family: 4 },
        { address: '10.0.0.12', family: 4 },
      ]);
    }) as never);

    const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      ssrfSafeLookup('rebind.example.org', { all: true }, (lookupErr) => resolve(lookupErr));
    });
    expect(err).not.toBeNull();
    expect(err?.code).toBe('ESSRFBLOCKED');
  });
});

describe('P1-3 Media client WebCodecs abort and resource-cleanup audit', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('aborts cleanly before invoking processWebCodecsConversion when AbortSignal fires during arrayBuffer read', async () => {
    const processSpy = vi.spyOn(webcodecsWorker, 'processWebCodecsConversion');
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:should-not-be-created');
    vi.stubGlobal('window', {});
    vi.stubGlobal(
      'Worker',
      class ThrowingWorker {
        constructor() {
          throw new Error('Worker unavailable in test runtime');
        }
      }
    );

    const ac = new AbortController();
    const slowBlob = {
      arrayBuffer: async () => {
        ac.abort(new Error('cancelled while reading file'));
        return new ArrayBuffer(16);
      },
    } as unknown as Blob;

    await expect(convertWithWebCodecs(slowBlob, 'mp4', 'webm', {}, undefined, ac.signal)).rejects.toThrow(
      'cancelled while reading file'
    );
    expect(processSpy).not.toHaveBeenCalled();
    expect(createObjectUrlSpy).not.toHaveBeenCalled();
  });

  it('terminates WebCodecs worker and allocates zero blob URLs when AbortSignal fires before completion', async () => {
    let terminated = false;
    const workerHook: { onmessage: ((e: MessageEvent) => void) | null } = { onmessage: null };
    let capturedJobId = '';
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:leaked');

    vi.stubGlobal('window', {});
    vi.stubGlobal(
      'Worker',
      class FakeWorker {
        set onmessage(fn: ((e: MessageEvent) => void) | null) {
          workerHook.onmessage = fn;
        }
        onerror: ((e: ErrorEvent) => void) | null = null;
        postMessage(msg: { jobId: string }) {
          capturedJobId = msg.jobId;
        }
        terminate() {
          terminated = true;
        }
      }
    );

    const progressEvents: number[] = [];
    const ac = new AbortController();
    const pending = convertWithWebCodecs(new Blob(['abc']), 'mp4', 'webm', {}, (pct) => progressEvents.push(pct), ac.signal);
    ac.abort(new Error('user aborted media job'));

    await expect(pending).rejects.toThrow('user aborted media job');
    expect(terminated).toBe(true);
    expect(workerHook.onmessage).toBeTypeOf('function');
    const progressBeforeLateMessages = progressEvents.length;
    // Late worker PROGRESS and COMPLETED messages arriving after abort must be ignored and allocate zero object URLs.
    workerHook.onmessage?.({
      data: { type: 'PROGRESS', jobId: capturedJobId, progress: 88 },
    } as MessageEvent);
    workerHook.onmessage?.({
      data: { type: 'COMPLETED', jobId: capturedJobId, buffer: new ArrayBuffer(4), mimeType: 'video/webm' },
    } as MessageEvent);
    expect(progressEvents.length).toBe(progressBeforeLateMessages);
    expect(createObjectUrlSpy).not.toHaveBeenCalled();
  });

  it('rejects immediately on AbortSignal during in-process fallback conversion without leaking blob URLs or late progress', async () => {
    let finishSlowEncode: ((value: { buffer: ArrayBuffer; mimeType: string }) => void) | null = null;
    let capturedProgress: ((pct: number) => void) | undefined;
    vi.spyOn(webcodecsWorker, 'processWebCodecsConversion').mockImplementation(
      (_req, onProgress) =>
        new Promise((resolve) => {
          capturedProgress = onProgress;
          finishSlowEncode = resolve;
        })
    );
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:should-never-exist');
    vi.stubGlobal('window', {});
    vi.stubGlobal(
      'Worker',
      class ThrowingWorker {
        constructor() {
          throw new Error('Worker unavailable');
        }
      }
    );

    const progressEvents: number[] = [];
    const ac = new AbortController();
    const pending = convertWithWebCodecs(new Blob(['abc']), 'mp4', 'webm', {}, (pct) => progressEvents.push(pct), ac.signal);
    // Let arrayBuffer() settle so processWebCodecsConversion is in flight.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finishSlowEncode).toBeTypeOf('function');

    const countBeforeAbort = progressEvents.length;
    ac.abort(new Error('aborted during fallback encode'));
    // Must reject immediately without waiting for finishSlowEncode to resolve.
    await expect(pending).rejects.toThrow('aborted during fallback encode');

    // Late progress and completion from the orphaned in-process promise must have zero side effects.
    capturedProgress?.(95);
    finishSlowEncode!({ buffer: new ArrayBuffer(8), mimeType: 'video/webm' });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(progressEvents.length).toBe(countBeforeAbort);
    expect(createObjectUrlSpy).not.toHaveBeenCalled();
  });
});

describe('P1-3 Web UI accessibility, Tab traversal, and Korean copy-voice audit', () => {
  it('enforces full en.json <-> ko.json key parity, zero 해요체, and zero raw HTTP codes outside apiDocs', () => {
    const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', 'en.json'), 'utf8')) as Record<string, unknown>;
    const ko = JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', 'ko.json'), 'utf8')) as Record<string, unknown>;

    const enLeaves = collectMessageLeaves(en);
    const koLeaves = collectMessageLeaves(ko);
    const enKeys = enLeaves.map(([k]) => k).sort();
    const koCoreKeys = koLeaves
      .map(([k]) => k)
      .filter((k) => !k.startsWith('formatCategories.') && !k.startsWith('formatDescriptions.'))
      .sort();
    expect(koCoreKeys).toEqual(enKeys);

    const haeyoPattern = /(?:해요|예요|이에요|돼요|네요|어요|아요|줘요|볼까요|할까요)[.!?]?$/;
    const rawHttpCodePattern = /\bHTTP\s+[45]\d{2}\b|\b(?:400|401|403|404|413|422|429|500|502|503|504)\b/;

    const haeyoViolations = koLeaves.filter(([, text]) => haeyoPattern.test(text.trim()));
    expect(haeyoViolations).toEqual([]);

    const uiHttpCodeLeaks = koLeaves.filter(
      ([key, text]) => !key.startsWith('apiDocs.') && key !== 'notFound.code' && rawHttpCodePattern.test(text)
    );
    expect(uiHttpCodeLeaks).toEqual([]);
  });

  it('keeps every hidden file input out of Tab order (tabIndex=-1) and preserves documented Tab/Escape overrides', () => {
    const componentFiles = listTsxFiles(path.join(ROOT, 'src', 'components'));
    const fileInputFiles: string[] = [];

    for (const file of componentFiles) {
      const src = fs.readFileSync(file, 'utf8');
      if (src.includes('type="file"') || src.includes("type: 'file'")) {
        fileInputFiles.push(path.relative(ROOT, file));
        expect(src, `${path.relative(ROOT, file)} must set tabIndex=-1 on hidden file input`).toMatch(
          /tabIndex\s*(?:=\s*\{-1\}|:\s*-1)/
        );
      }
    }
    expect(fileInputFiles.length).toBeGreaterThanOrEqual(1);

    // Verify primary Tab/focus override owners retain Escape exit paths.
    const mobileMenu = fs.readFileSync(path.join(ROOT, 'src', 'components', 'MobileMenu.tsx'), 'utf8');
    expect(mobileMenu).toContain("event.key === 'Escape'");
    expect(mobileMenu).toContain("event.key !== 'Tab'");

    const popoverDismiss = fs.readFileSync(
      path.join(ROOT, 'src', 'components', 'workbench', 'usePopoverDismiss.ts'),
      'utf8'
    );
    expect(popoverDismiss).toContain("event.key === 'Escape'");
    expect(popoverDismiss).toContain('closeToTrigger()');

    // Every scrollable <pre> block under src/components or src/app must be keyboard-focusable (WCAG 2.1.1 / scrollable-region-focusable).
    const uiFiles = [...componentFiles, ...listTsxFiles(path.join(ROOT, 'src', 'app'))];
    const preBlocksWithoutTabIndex: string[] = [];
    for (const file of uiFiles) {
      const src = fs.readFileSync(file, 'utf8');
      for (const match of src.matchAll(/<pre\b[^>]*>/g)) {
        const tag = match[0];
        if (/\boverflow(?:-[xy])?-(?:auto|scroll)\b/.test(tag) && !/tabIndex\s*=\s*\{0\}/.test(tag)) {
          preBlocksWithoutTabIndex.push(`${path.relative(ROOT, file)}: ${tag}`);
        }
      }
    }
    expect(preBlocksWithoutTabIndex).toEqual([]);

    // Copied button states in IntegrationGuide and DlqPayloadDialog must omit aria-label so visible "Copied"/"복사됨" stays in the accessible name (WCAG 2.5.3).
    const guideSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'dashboard', 'IntegrationGuide.tsx'), 'utf8');
    expect(guideSrc).toContain('aria-label={copiedSnippet ? undefined :');
    const dlqDialogSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'dashboard', 'DlqPayloadDialog.tsx'), 'utf8');
    expect(dlqDialogSrc).toContain('aria-label={copiedPayload ? undefined :');
  });
});
