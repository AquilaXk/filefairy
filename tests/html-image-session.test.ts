import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  currentImageFetchSession,
  HTML_IMAGE_FETCH_ENV,
  imageGateLookup,
  IMAGES_TURNED_OFF,
  ImageFetchRefusal,
  ImageFetchSession,
  overrideImageFetchRules,
  resolveImageFetchChildEntry,
  runWithImageFetchSession,
} from '../src/lib/conversions/html-image-fetch';
import { SandboxUnavailableError } from '../src/lib/types';
import { solidPng, startImageServer, type ImageServer } from './helpers/image-server';
import { isProcessRunning as isRunning } from './helpers/process-state';

/**
 * The session that drives the fetcher child process: the child's environment, the per-job caps, the job's abort
 * signal and the off switch. The guards inside the child are tested in html-image-fetch.test.ts. A local server on
 * 127.0.0.1 stands in for a public host: the child answers `images.test` from a table and lets only that address in.
 */

const LOOPBACK = '127.0.0.1';
const HOST = 'images.test';

let server: ImageServer;
let restore: (() => void) | undefined;
let png: Buffer;

const at = (pathAndQuery: string): string => `http://${HOST}:${server.port}${pathAndQuery}`;

async function refusal(promise: Promise<unknown>): Promise<ImageFetchRefusal> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(ImageFetchRefusal);
  return error as ImageFetchRefusal;
}

beforeEach(async () => {
  server = await startImageServer();
  png = await solidPng(4, 3, { r: 10, g: 200, b: 90 });
  server.serve('/a.png', png);
  restore = overrideImageFetchRules({ hosts: { [HOST]: [LOOPBACK] }, permitAddresses: [LOOPBACK], anyPort: true });
});

afterEach(async () => {
  restore?.();
  await server.close();
});

describe('a fetch runs in the child process', () => {
  it('returns the bytes and the signature type', async () => {
    const fetched = await new ImageFetchSession().fetch(at('/a.png'));
    expect(fetched.bytes.equals(png)).toBe(true);
    expect(fetched.mime).toBe('image/png');
    expect(server.requests[0].headers.host).toBe(`${HOST}:${server.port}`);
  });

  it('starts the child without the environment of the worker', async () => {
    // A preload named in NODE_OPTIONS would run in the child and leave this file; the child must not see the variable.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-env-'));
    const marker = path.join(dir, 'ran');
    const preload = path.join(dir, 'preload.cjs');
    fs.writeFileSync(preload, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`);
    const previous = { NODE_OPTIONS: process.env.NODE_OPTIONS, SECRET_TOKEN: process.env.SECRET_TOKEN, HTTPS_PROXY: process.env.HTTPS_PROXY };
    process.env.NODE_OPTIONS = `--require ${preload}`;
    process.env.SECRET_TOKEN = 'must-not-reach-the-child';
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    try {
      await new ImageFetchSession().fetch(at('/a.png'));
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    try {
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the production address rules inside the child', async () => {
    restore?.();
    restore = overrideImageFetchRules({ hosts: { [HOST]: [LOOPBACK] }, anyPort: true });
    const viaName = await refusal(new ImageFetchSession().fetch(at('/a.png')));
    const viaLiteral = await refusal(new ImageFetchSession().fetch(`http://${LOOPBACK}:${server.port}/a.png`));
    expect(viaName.message).toBe('the host is not a public address');
    expect(viaLiteral.message).toBe('the host is not a public address');
    expect(server.connections()).toBe(0);
  });

  it('reports a failure of the fetch as the reason the child gave', async () => {
    expect((await refusal(new ImageFetchSession().fetch(at('/missing.png')))).message).toBe('the server answered with status 404');
    expect((await refusal(new ImageFetchSession().fetch('http://nowhere.test/a.png'))).message).toBe('the host could not be resolved');
  });
});

async function until(condition: () => boolean, what: string): Promise<void> {
  const limit = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > limit) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('one child serves the whole session', () => {
  it('serves 20 images with one child process', async () => {
    const session = new ImageFetchSession();
    try {
      const fetched = await Promise.all(Array.from({ length: 20 }, (_, i) => session.fetch(at(`/a.png?n=${i}`))));
      expect(fetched.every((image) => image.bytes.equals(png))).toBe(true);
      expect(server.requests).toHaveLength(20);
      expect(session.childrenStarted).toBe(1);
    } finally {
      session.close();
    }
  });

  it('stops the child when the session ends', async () => {
    const session = new ImageFetchSession();
    await session.fetch(at('/a.png'));
    const pid = session.childPid as number;
    expect(isRunning(pid)).toBe(true);
    session.close();
    await until(() => !isRunning(pid), 'the child to end');
  });

  it('kills the child when the job is aborted in the middle of a batch', async () => {
    server.route('/hang.png', () => undefined);
    const controller = new AbortController();
    const session = new ImageFetchSession({}, { signal: controller.signal });
    const batch = [at('/a.png?n=1'), at('/a.png?n=2'), at('/hang.png'), at('/a.png?n=3'), at('/a.png?n=4')].map((target) =>
      session.fetch(target).then(
        () => 'loaded',
        (error: unknown) => (error as Error).message
      )
    );
    await until(() => server.requests.some((request) => request.url === '/hang.png'), 'the hanging request');
    const pid = session.childPid as number;
    controller.abort(new Error('job cancelled'));
    expect(await Promise.all(batch)).toEqual(['loaded', 'loaded', 'job cancelled', 'job cancelled', 'job cancelled']);
    await until(() => !isRunning(pid), 'the child to be killed');
    expect(session.childrenStarted).toBe(1);
    expect(server.requests.map((request) => request.url)).not.toContain('/a.png?n=3');
  });

  it('starts the child again when it died between two fetches', async () => {
    const session = new ImageFetchSession();
    try {
      await session.fetch(at('/a.png?n=1'));
      const pid = session.childPid as number;
      process.kill(pid, 'SIGKILL');
      await until(() => session.childPid === undefined, 'the death of the child');
      expect((await session.fetch(at('/a.png?n=2'))).mime).toBe('image/png');
      expect(session.childrenStarted).toBe(2);
    } finally {
      session.close();
    }
  });

  it('restarts a child that dies in the middle of a fetch once, then gives up', async () => {
    const session = new ImageFetchSession();
    server.route('/die.png', () => {
      process.kill(session.childPid as number, 'SIGKILL');
    });
    try {
      const error = await refusal(session.fetch(at('/die.png')));
      expect(error.message).toBe('the image could not be loaded');
      expect(session.childrenStarted).toBe(2);
      expect(server.requests.filter((request) => request.url === '/die.png')).toHaveLength(2);
      await refusal(session.fetch(at('/a.png')));
      expect(session.childrenStarted).toBe(2);
    } finally {
      session.close();
    }
  });

  it('restarts after a crash and completes the fetch when the second child lives', async () => {
    const session = new ImageFetchSession();
    let hits = 0;
    server.route('/once.png', (_request, response) => {
      hits++;
      if (hits === 1) {
        process.kill(session.childPid as number, 'SIGKILL');
        return;
      }
      response.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length });
      response.end(png);
    });
    try {
      expect((await session.fetch(at('/once.png'))).bytes.equals(png)).toBe(true);
      expect(session.childrenStarted).toBe(2);
    } finally {
      session.close();
    }
  });

  it('kills a child that does not answer in time and starts a new one for the next image', async () => {
    server.route('/stall.png', () => undefined);
    const session = new ImageFetchSession({ perFetchMs: 300 });
    try {
      // The child reports the time limit itself.
      expect((await refusal(session.fetch(at('/stall.png')))).message).toMatch(/too long/);
      expect((await session.fetch(at('/a.png'))).mime).toBe('image/png');
    } finally {
      session.close();
    }
  });
});

describe('the caps of a session', () => {
  it('fetches the same URL once', async () => {
    const session = new ImageFetchSession();
    await Promise.all([session.fetch(at('/a.png')), session.fetch(at('/a.png'))]);
    await session.fetch(at('/a.png'));
    expect(server.requests).toHaveLength(1);
  });

  it('counts a refused fetch too, and refuses the fetch past the limit without starting a child', async () => {
    const session = new ImageFetchSession({ maxImages: 2 });
    await refusal(session.fetch(at('/missing.png')));
    await session.fetch(at('/a.png'));
    const before = server.requests.length;
    expect((await refusal(session.fetch(at('/b.png')))).message).toBe('the limit of 2 images per document was reached');
    expect(server.requests).toHaveLength(before);
  });

  it('refuses images past the total size', async () => {
    server.serve('/b.png', png);
    const session = new ImageFetchSession({ maxTotalBytes: png.length + 10 });
    await session.fetch(at('/a.png'));
    expect((await refusal(session.fetch(at('/b.png')))).message).toMatch(/total size/);
  });

  it('refuses an image above the per-image size', async () => {
    const error = await refusal(new ImageFetchSession({ maxImageBytes: png.length - 1 }).fetch(at('/a.png')));
    expect(error.message).toBe(`the image is larger than ${png.length - 1} bytes`);
  });

  it('shares one total time across the fetches', async () => {
    server.route('/hang.png', () => undefined);
    const session = new ImageFetchSession({ perFetchMs: 5000, totalMs: 1500 });
    const started = Date.now();
    await refusal(session.fetch(at('/hang.png')));
    expect(Date.now() - started).toBeLessThan(8000);
    expect((await refusal(session.fetch(at('/a.png')))).message).toMatch(/too long/);
  });
});

/** A loopback port nothing listens on, so a connection to it is refused at once. */
async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, LOOPBACK, resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

describe('a host that cannot be reached', () => {
  const DEAD_HOST = 'dead.test';
  const deadAt = (port: number, pathAndQuery: string): string => `http://${DEAD_HOST}:${port}${pathAndQuery}`;

  beforeEach(() => {
    restore?.();
    restore = overrideImageFetchRules({ hosts: { [HOST]: [LOOPBACK], [DEAD_HOST]: [LOOPBACK], 'dead2.test': [LOOPBACK] }, permitAddresses: [LOOPBACK], anyPort: true });
  });

  it('is asked once: the other images of the host are given up without a request', async () => {
    const port = await closedPort();
    const session = new ImageFetchSession();
    try {
      const first = await refusal(session.fetch(deadAt(port, '/a.png')));
      expect(first.unreachableHost).toBe(`${DEAD_HOST}:${port}`);
      // The host comes up on the same port: the session still does not ask it, so nothing reaches this server.
      const connections: net.Socket[] = [];
      const revived = net.createServer((socket) => connections.push(socket));
      await new Promise<void>((resolve) => revived.listen(port, LOOPBACK, resolve));
      try {
        const second = await refusal(session.fetch(deadAt(port, '/b.png')));
        expect(second.message).toBe(first.message);
        expect(second.unreachableHost).toBe(`${DEAD_HOST}:${port}`);
        expect(connections).toHaveLength(0);
      } finally {
        connections.forEach((socket) => socket.destroy());
        await new Promise((resolve) => revived.close(resolve));
      }
      // A host that answers is still fetched.
      expect((await session.fetch(at('/a.png'))).mime).toBe('image/png');
    } finally {
      session.close();
    }
  });

  it('does not stop the fetches from a host that answered with an error status', async () => {
    const session = new ImageFetchSession();
    try {
      expect((await refusal(session.fetch(at('/missing.png')))).unreachableHost).toBeUndefined();
      expect((await session.fetch(at('/a.png'))).mime).toBe('image/png');
    } finally {
      session.close();
    }
  });

  it('ends the attempts on new hosts once the most hosts of a session were found unreachable', async () => {
    const port = await closedPort();
    const session = new ImageFetchSession({ maxUnreachableHosts: 1 });
    try {
      await refusal(session.fetch(deadAt(port, '/a.png')));
      const error = await refusal(session.fetch(`http://dead2.test:${port}/a.png`));
      expect(error.message).toBe('the limit of 1 unreachable hosts per document was reached');
      expect(error.unreachableHost).toBeUndefined();
      expect(server.requests).toHaveLength(0);
    } finally {
      session.close();
    }
  });
});

describe('the job', () => {
  it('shares one session for everything inside runWithImageFetchSession, so the caps hold across routes', async () => {
    const outside = currentImageFetchSession();
    await runWithImageFetchSession(undefined, async () => {
      const first = currentImageFetchSession();
      await first.fetch(at('/a.png'));
      // A later route of the same job asks for the same image: it is not fetched again.
      await currentImageFetchSession().fetch(at('/a.png'));
      expect(currentImageFetchSession()).toBe(first);
      expect(first).not.toBe(outside);
    });
    expect(server.requests).toHaveLength(1);
  });

  it('starts no fetch once the job signal has fired', async () => {
    const controller = new AbortController();
    controller.abort(new Error('job cancelled'));
    const session = new ImageFetchSession({}, { signal: controller.signal });
    await expect(session.fetch(at('/a.png'))).rejects.toThrow('job cancelled');
    expect(server.requests).toHaveLength(0);
  });

  it('stops a fetch in flight when the job signal fires', async () => {
    server.route('/hang.png', () => undefined);
    const controller = new AbortController();
    const session = new ImageFetchSession({}, { signal: controller.signal });
    const pending = session.fetch(at('/hang.png'));
    const settled = pending.then(
      () => 'resolved',
      (error: unknown) => (error as Error).message
    );
    while (server.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
    const started = Date.now();
    controller.abort(new Error('job cancelled'));
    expect(await settled).toBe('job cancelled');
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe(HTML_IMAGE_FETCH_ENV, () => {
  const previous = process.env[HTML_IMAGE_FETCH_ENV];
  afterEach(() => {
    if (previous === undefined) delete process.env[HTML_IMAGE_FETCH_ENV];
    else process.env[HTML_IMAGE_FETCH_ENV] = previous;
  });

  it.each(['off', 'OFF', ' Off '])('%j turns fetching off: nothing is fetched and the reason says so', async (value) => {
    process.env[HTML_IMAGE_FETCH_ENV] = value;
    expect((await refusal(new ImageFetchSession().fetch(at('/a.png')))).message).toBe(IMAGES_TURNED_OFF);
    expect(server.requests).toHaveLength(0);
  });

  it.each(['on', 'ON', ''])('%j leaves fetching on', async (value) => {
    process.env[HTML_IMAGE_FETCH_ENV] = value;
    expect((await new ImageFetchSession().fetch(at('/a.png'))).mime).toBe('image/png');
  });
});

describe('fetcher child confinement and fail-closed strict sandbox handling', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('scopes readable paths narrowly without exposing process.cwd(), filesystem root, or os.tmpdir()', () => {
    const entry = resolveImageFetchChildEntry();
    const cwd = fs.realpathSync(process.cwd());
    const tmp = fs.realpathSync(os.tmpdir());
    expect(entry.readDirs.length).toBeGreaterThan(0);
    for (const dir of entry.readDirs) {
      expect(path.isAbsolute(dir)).toBe(true);
      expect(dir).not.toBe(cwd);
      expect(dir).not.toBe(tmp);
      expect(dir).not.toBe(path.parse(dir).root);
    }
  });

  it('propagates SandboxUnavailableError instead of ImageFetchRefusal when STRICT_SANDBOX confinement fails', async () => {
    vi.stubEnv('STRICT_SANDBOX', 'true');
    const isLinux = process.platform === 'linux';
    const { resetUnshareCapabilityCache } = await import('../src/lib/security/process-sandbox');
    if (isLinux) {
      // Force pid-init confinement refusal via missing PID_INIT_PATH on Linux
      vi.stubEnv('PID_INIT_PATH', '/nonexistent/pid-init-missing');
      resetUnshareCapabilityCache();
    }
    let caught: unknown;
    try {
      await new ImageFetchSession().fetch(at('/a.png'));
    } catch (error) {
      caught = error;
    } finally {
      vi.unstubAllEnvs();
      if (isLinux) resetUnshareCapabilityCache();
    }
    expect(caught).toBeInstanceOf(SandboxUnavailableError);
    expect(caught).not.toBeInstanceOf(ImageFetchRefusal);
    const err = caught as SandboxUnavailableError;
    expect(err.name).toBe('SandboxUnavailableError');
    expect(err.engineName).toBe('sandbox');
    if (isLinux) {
      expect(err.message).toMatch(/STRICT_SANDBOX|pid-init|Landlock|sandbox/i);
    } else {
      expect(err.message).toContain(process.platform);
      expect(err.message).toContain('Linux network namespaces');
    }
  });

  it('spawns the fetcher child with networkIsolated=true (no keepNetwork) over a permissioned AF_UNIX gate and cleans up the gate dir on close', async () => {
    const processSandbox = await import('../src/lib/security/process-sandbox');
    const spy = vi.spyOn(processSandbox, 'resolveSandboxedCommand');
    const session = new ImageFetchSession();
    let gateDir: string | undefined;
    try {
      const fetched = await session.fetch(at('/a.png'));
      expect(fetched.bytes.equals(png)).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      const opts = spy.mock.calls[0][2] as { networkIsolated?: boolean; sandboxOptions?: { keepNetwork?: boolean }; workDir?: string | null };
      expect(opts.networkIsolated).toBe(true);
      expect(opts.sandboxOptions?.keepNetwork).toBeUndefined();
      expect(opts.workDir).toBeNull();
      const sock = session.gateSocketPath;
      expect(sock).toBeTruthy();
      gateDir = path.dirname(sock!);
      expect(fs.statSync(sock!).isSocket()).toBe(true);
      if (process.platform !== 'win32') {
        expect(fs.statSync(sock!).mode & 0o777).toBe(0o600);
        expect(fs.statSync(gateDir).mode & 0o777).toBe(0o700);
      }
    } finally {
      session.close();
      spy.mockRestore();
    }
    await until(() => gateDir !== undefined && !fs.existsSync(gateDir), 'gate socket directory cleanup');
  });

  it('tunnels HTTPS images through the host-side AF_UNIX CONNECT gate with TLS certificate verification and SNI', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-https-'));
    const keyPath = path.join(certDir, 'key.pem');
    const certPath = path.join(certDir, 'cert.pem');
    let tlsServer: https.Server | undefined;
    try {
      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-subj', `/CN=${HOST}`,
        '-addext', `subjectAltName=DNS:${HOST}`,
      ], { stdio: 'ignore' });
      const key = fs.readFileSync(keyPath, 'utf-8');
      const cert = fs.readFileSync(certPath, 'utf-8');
      tlsServer = https.createServer({ key, cert }, (req, res) => {
        if (req.url === '/secure.png') {
          res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
          res.end(png);
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => tlsServer!.listen(0, LOOPBACK, resolve));
      const tlsPort = (tlsServer.address() as net.AddressInfo).port;

      restore?.();
      restore = overrideImageFetchRules({ hosts: { [HOST]: [LOOPBACK] }, permitAddresses: [LOOPBACK], anyPort: true, ca: cert });

      const session = new ImageFetchSession();
      try {
        const fetched = await session.fetch(`https://${HOST}:${tlsPort}/secure.png`);
        expect(fetched.mime).toBe('image/png');
        expect(fetched.bytes.equals(png)).toBe(true);
        const missing = await refusal(session.fetch(`https://${HOST}:${tlsPort}/missing.png`));
        expect(missing.message).toBe('the server answered with status 404');
      } finally {
        session.close();
      }

      // Without trusting the test CA, the child must reject the untrusted self-signed certificate fail-closed.
      restore?.();
      restore = overrideImageFetchRules({ hosts: { [HOST]: [LOOPBACK] }, permitAddresses: [LOOPBACK], anyPort: true });
      const untrustedSession = new ImageFetchSession();
      try {
        const err = await refusal(untrustedSession.fetch(`https://${HOST}:${tlsPort}/secure.png`));
        expect(err.message).toBe('the server could not be reached');
      } finally {
        untrustedSession.close();
      }
    } finally {
      if (tlsServer) await new Promise<void>((resolve) => tlsServer!.close(() => resolve()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('verifies IPv6 literal HTTPS SAN certificates through AF_UNIX CONNECT and rejects mismatched SAN certs signed by the same CA', async () => {
    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-https-v6-'));
    const caKeyPath = path.join(certDir, 'ca.key');
    const caCertPath = path.join(certDir, 'ca.pem');
    const okKeyPath = path.join(certDir, 'ok.key');
    const okCsrPath = path.join(certDir, 'ok.csr');
    const okCertPath = path.join(certDir, 'ok.pem');
    const badKeyPath = path.join(certDir, 'bad.key');
    const badCsrPath = path.join(certDir, 'bad.csr');
    const badCertPath = path.join(certDir, 'bad.pem');
    const okExtPath = path.join(certDir, 'ok.ext');
    const badExtPath = path.join(certDir, 'bad.ext');
    let okServer: https.Server | undefined;
    let badServer: https.Server | undefined;
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKeyPath, '-out', caCertPath, '-days', '1', '-subj', '/CN=TestImageCA'], { stdio: 'ignore' });
      execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', okKeyPath, '-out', okCsrPath, '-subj', '/CN=::1'], { stdio: 'ignore' });
      fs.writeFileSync(okExtPath, 'subjectAltName=IP:::1\n');
      execFileSync('openssl', ['x509', '-req', '-in', okCsrPath, '-CA', caCertPath, '-CAkey', caKeyPath, '-CAcreateserial', '-out', okCertPath, '-days', '1', '-extfile', okExtPath], { stdio: 'ignore' });
      execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', badKeyPath, '-out', badCsrPath, '-subj', '/CN=wrong.example'], { stdio: 'ignore' });
      fs.writeFileSync(badExtPath, 'subjectAltName=DNS:wrong.example\n');
      execFileSync('openssl', ['x509', '-req', '-in', badCsrPath, '-CA', caCertPath, '-CAkey', caKeyPath, '-CAcreateserial', '-out', badCertPath, '-days', '1', '-extfile', badExtPath], { stdio: 'ignore' });

      const caCert = fs.readFileSync(caCertPath, 'utf-8');
      okServer = https.createServer({ key: fs.readFileSync(okKeyPath), cert: fs.readFileSync(okCertPath) }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
        res.end(png);
      });
      badServer = https.createServer({ key: fs.readFileSync(badKeyPath), cert: fs.readFileSync(badCertPath) }, (_req, res) => {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png.length) });
        res.end(png);
      });
      await new Promise<void>((resolve) => okServer!.listen(0, '::1', resolve));
      await new Promise<void>((resolve) => badServer!.listen(0, '::1', resolve));
      const okPort = (okServer.address() as net.AddressInfo).port;
      const badPort = (badServer.address() as net.AddressInfo).port;

      restore?.();
      restore = overrideImageFetchRules({ permitAddresses: ['::1'], anyPort: true, ca: caCert });
      const session = new ImageFetchSession();
      try {
        const fetched = await session.fetch(`https://[::1]:${okPort}/secure.png`);
        expect(fetched.mime).toBe('image/png');
        expect(fetched.bytes.equals(png)).toBe(true);
        // Same CA, but cert SAN is DNS:wrong.example (not IP:::1): checkServerIdentity must reject it.
        const mismatch = await refusal(session.fetch(`https://[::1]:${badPort}/secure.png`));
        expect(mismatch.message).toBe('the server could not be reached');
      } finally {
        session.close();
      }
    } finally {
      if (okServer) await new Promise<void>((resolve) => okServer!.close(() => resolve()));
      if (badServer) await new Promise<void>((resolve) => badServer!.close(() => resolve()));
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });

  it('refuses single-label and internal-suffix names in both production imageGateLookup and ImageFetchSession without DNS lookup or exhausting unreachableHost cap', async () => {
    for (const host of [
      'redis',
      'redis.',
      'redis..',
      'worker',
      'foo.localdomain',
      'foo.localdomain..',
      '  foo.localdomain..  ',
      'foo.intranet',
      'foo.intranet..',
      'localhost',
      'box.internal',
      'box.internal..',
      'router.lan',
      'host.home.arpa',
      '...',
    ]) {
      const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        imageGateLookup(host, { all: true }, (lookupErr) => resolve(lookupErr));
      });
      expect(err, host).not.toBeNull();
      expect(err?.code, host).toBe('ESSRFBLOCKED');
      expect(err?.message, host).not.toMatch(/could not resolve/);
    }

    // Production session (no overrideImageFetchRules) must refuse distinct internal names without recording unreachableHost.
    restore?.();
    restore = undefined;
    const session = new ImageFetchSession({ maxUnreachableHosts: 2 });
    try {
      for (const u of [
        'http://redis/a.png',
        'http://redis../a.png',
        'http://foo.localdomain/a.png',
        'http://foo.localdomain../a.png',
        'http://foo.intranet../a.png',
        'http://localhost/a.png',
      ]) {
        const err = await refusal(session.fetch(u));
        expect(err.message, u).toBe('the host name is not allowed');
        expect(err.unreachableHost, u).toBeUndefined();
      }
    } finally {
      session.close();
    }
  });

  it('does not create or restart a gate socket when closed mid-fetch or fetched after close()', async () => {
    server.route('/slow-close.png', () => undefined);
    const session = new ImageFetchSession();
    const pending = session.fetch(at('/slow-close.png'));
    await until(() => server.requests.length === 1 && session.gateSocketPath !== undefined, 'in-flight fetch reached server');
    const firstGateDir = path.dirname(session.gateSocketPath!);
    session.close();
    const midCloseErr = await refusal(pending);
    expect(midCloseErr.message).toBe('the image could not be loaded');
    expect(session.childrenStarted).toBe(1);
    expect(session.gateSocketPath).toBeUndefined();
    await until(() => !fs.existsSync(firstGateDir), 'first gate dir removed after close');

    // Subsequent fetch on a closed session must refuse immediately without creating a new gate or child.
    const postCloseErr = await refusal(session.fetch(at('/a.png')));
    expect(postCloseErr.message).toBe('the image could not be loaded');
    expect(session.childrenStarted).toBe(1);
    expect(session.gateSocketPath).toBeUndefined();
  });

  it('ignores forged x-capture-gate headers sent by an upstream origin server', async () => {
    server.route('/forged-ok.png', (_req, res) => {
      res.writeHead(200, { 'content-type': 'image/png', 'x-capture-gate': 'blocked' });
      res.end(png);
    });
    server.route('/forged-403.png', (_req, res) => {
      res.writeHead(403, { 'x-capture-gate': 'blocked' });
      res.end();
    });
    const session = new ImageFetchSession();
    try {
      const ok = await session.fetch(at('/forged-ok.png'));
      expect(ok.bytes.equals(png)).toBe(true);
      const denied = await refusal(session.fetch(at('/forged-403.png')));
      expect(denied.message).toBe('the server answered with status 403');
    } finally {
      session.close();
    }
  });

  it('fails closed immediately if html-image-fetch-child lacks a valid unique --gate-socket flag', () => {
    const entry = resolveImageFetchChildEntry();
    const run = (extraArgs: string[]) =>
      spawnSync(entry.binary, [...entry.args, ...extraArgs], {
        encoding: 'utf-8',
        env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', ...entry.env },
        input: '',
        timeout: 10_000,
      });

    const missing = run([]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('--gate-socket');

    const relative = run(['--', '--gate-socket', 'relative.sock']);
    expect(relative.status).toBe(1);
    expect(relative.stderr).toContain('--gate-socket');

    const duplicate = run(['--', '--gate-socket', '/tmp/one.sock', '--gate-socket', '/tmp/two.sock']);
    expect(duplicate.status).toBe(1);
    expect(duplicate.stderr).toContain('duplicate --gate-socket');
  });

  it('surfaces pid-init exit 125 confinement refusals from child stderr as SandboxUnavailableError without restarting', async () => {
    const processSandbox = await import('../src/lib/security/process-sandbox');
    const spy = vi.spyOn(processSandbox, 'resolveSandboxedCommand').mockReturnValue({
      binary: process.execPath,
      args: [
        '-e',
        'process.stderr.write("pid-init: /proc not hidden: ignored\\npid-init: cannot confine: landlock_restrict_self was refused\\n"); process.exit(125);',
      ],
      wrapped: true,
      levelsAboveProgram: 1,
    });
    const session = new ImageFetchSession();
    let caught: unknown;
    try {
      await session.fetch(at('/a.png'));
    } catch (error) {
      caught = error;
    } finally {
      session.close();
      spy.mockRestore();
    }
    expect(caught).toBeInstanceOf(SandboxUnavailableError);
    expect(caught).not.toBeInstanceOf(ImageFetchRefusal);
    const err = caught as SandboxUnavailableError;
    expect(err.name).toBe('SandboxUnavailableError');
    expect(err.message).toContain('landlock_restrict_self was refused');
    expect(session.childrenStarted).toBe(1);
  });

  it.each([
    [
      'PID namespace creation failure',
      'pid-init: cannot make a PID namespace: Operation not permitted\n',
      'cannot make a PID namespace: Operation not permitted',
    ],
    [
      'rlimit failure after /proc notice',
      'pid-init: /proc not hidden: ignored\npid-init: cannot set the cpu limit: Operation not permitted\n',
      'cannot set the cpu limit: Operation not permitted',
    ],
  ])(
    'maps non-confinement pid-init exit 125 startup refusal (%s) to SandboxUnavailableError under STRICT_SANDBOX without restarting',
    async (_label, stderrText, expectedDetail) => {
      vi.stubEnv('STRICT_SANDBOX', 'true');
      const processSandbox = await import('../src/lib/security/process-sandbox');
      const spy = vi.spyOn(processSandbox, 'resolveSandboxedCommand').mockReturnValue({
        binary: process.execPath,
        args: ['-e', `process.stderr.write(${JSON.stringify(stderrText)}); process.exit(125);`],
        wrapped: true,
        levelsAboveProgram: 1,
      });
      const session = new ImageFetchSession();
      let caught: unknown;
      try {
        await session.fetch(at('/a.png'));
      } catch (error) {
        caught = error;
      } finally {
        session.close();
        spy.mockRestore();
      }
      expect(caught).toBeInstanceOf(SandboxUnavailableError);
      expect(caught).not.toBeInstanceOf(ImageFetchRefusal);
      const err = caught as SandboxUnavailableError;
      expect(err.name).toBe('SandboxUnavailableError');
      expect(err.message).toContain(expectedDetail);
      expect(session.childrenStarted).toBe(1);
    }
  );

  it('does not treat unrelated exit 125 stderr or non-strict pid-init namespace exits as SandboxUnavailableError', async () => {
    const processSandbox = await import('../src/lib/security/process-sandbox');

    vi.stubEnv('STRICT_SANDBOX', 'true');
    const unrelatedSpy = vi.spyOn(processSandbox, 'resolveSandboxedCommand').mockReturnValue({
      binary: process.execPath,
      args: ['-e', 'process.stderr.write("unrelated tool crash\\n"); process.exit(125);'],
      wrapped: true,
      levelsAboveProgram: 1,
    });
    const strictSession = new ImageFetchSession();
    try {
      const err = await refusal(strictSession.fetch(at('/a.png')));
      expect(err.message).toBe('the image could not be loaded');
      expect(strictSession.childrenStarted).toBe(2);
    } finally {
      strictSession.close();
      unrelatedSpy.mockRestore();
    }

    vi.stubEnv('STRICT_SANDBOX', 'false');
    const nonStrictSpy = vi.spyOn(processSandbox, 'resolveSandboxedCommand').mockReturnValue({
      binary: process.execPath,
      args: ['-e', 'process.stderr.write("pid-init: cannot make a PID namespace: Operation not permitted\\n"); process.exit(125);'],
      wrapped: true,
      levelsAboveProgram: 1,
    });
    const nonStrictSession = new ImageFetchSession();
    try {
      const err = await refusal(nonStrictSession.fetch(at('/a.png')));
      expect(err.message).toBe('the image could not be loaded');
      expect(nonStrictSession.childrenStarted).toBe(2);
    } finally {
      nonStrictSession.close();
      nonStrictSpy.mockRestore();
    }
  });
});
