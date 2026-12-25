import dns from 'node:dns';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SpawnCall = {
  command: string;
  args: string[];
  sftpArgs: string[];
  options: { env: NodeJS.ProcessEnv; timeout?: number; shell?: boolean; detached?: boolean };
  stdin: string;
  keyDirMode?: number;
  keyFileMode?: number;
  keyContent?: string;
  keyPath?: string;
  knownHosts?: string;
  knownHostsPath?: string;
  killed?: boolean;
  floodedBytes?: number;
  signals?: string[];
  spoolPath?: string;
  spoolExistedAtSpawn?: boolean;
  /** Whether the key directory and the spool were still there when the client exited. */
  atExit?: { keyDir: boolean; spool: boolean };
};

type ChildBehavior =
  | 'ok'
  | 'exit-1'
  | 'connect-refused'
  | 'confinement-refused'
  | 'spawn-error'
  | 'spawn-throws'
  | 'killed-by-timeout'
  | 'command-fails'
  | 'command-fails-not-found'
  | 'auth-fails'
  | 'listing'
  | 'listing-missing'
  | 'download'
  | 'long-error'
  | 'flood-stdout'
  | 'flood-stderr'
  | 'spool-grows'
  | 'hangs'
  | 'spool-grows-slow-exit'
  | 'spool-grows-ignores-sigterm';

interface QueuedSpawnBehavior {
  behavior: ChildBehavior;
  tofuLine?: string;
}

const FLOOD_CHUNK_BYTES = 16 * 1024;
const FLOOD_MAX_CHUNKS = 4000;

const mocks = vi.hoisted(() => ({
  calls: [] as SpawnCall[],
  behavior: { current: 'ok' as ChildBehavior },
  behaviorQueue: [] as QueuedSpawnBehavior[],
  tofuLine: undefined as string | undefined,
  linuxProbe: { enabled: false, pidInitPath: '/usr/local/bin/pid-init' },
  spoolCap: 0,
  exitDelayMs: 150,
}));

function sftpArgsOf(call: SpawnCall): string[] {
  return call.sftpArgs;
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const fs = await import('node:fs');
  const nodePath = await import('node:path');
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const extractSftpArgs = (command: string, args: string[]): string[] => {
    if (nodePath.basename(command) === 'sftp') return args;
    const sepIndex = args.findIndex(
      (arg, index) => index > 0 && args[index - 1] === '--' && nodePath.basename(arg) === 'sftp',
    );
    return sepIndex !== -1 ? args.slice(sepIndex + 1) : args;
  };
  const execFileSync = ((file: string, args?: readonly string[], options?: unknown) => {
    if (mocks.linuxProbe.enabled) {
      return Buffer.alloc(0);
    }
    return actual.execFileSync(file, args as string[], options as never);
  }) as typeof actual.execFileSync;
  const spawn = (command: string, args: string[], options: SpawnCall['options']) => {
    const sftpArgs = extractSftpArgs(command, args);
    const call: SpawnCall = { command, args, sftpArgs, options, stdin: '' };
    const queued = mocks.behaviorQueue.shift();
    const spawnBehavior = queued?.behavior ?? mocks.behavior.current;
    const spawnTofuLine = queued?.tofuLine ?? mocks.tofuLine;
    const identityIndex = sftpArgs.indexOf('-i');
    if (identityIndex !== -1) {
      const keyPath = sftpArgs[identityIndex + 1];
      call.keyPath = keyPath;
      call.keyDirMode = fs.statSync(nodePath.dirname(keyPath)).mode & 0o777;
      call.keyFileMode = fs.statSync(keyPath).mode & 0o777;
      call.keyContent = fs.readFileSync(keyPath, 'utf8');
    }
    const knownHostsOption = sftpArgs.find((arg) => arg.startsWith('UserKnownHostsFile='));
    if (knownHostsOption) {
      const knownHostsPath = knownHostsOption.slice('UserKnownHostsFile='.length);
      call.knownHostsPath = knownHostsPath;
      if (fs.existsSync(knownHostsPath)) {
        call.knownHosts = fs.readFileSync(knownHostsPath, 'utf8');
      }
    }
    mocks.calls.push(call);
    if (spawnBehavior === 'spawn-throws') throw new Error('spawn EACCES');
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: (signal: string) => {
        call.killed = true;
        (call.signals ??= []).push(signal);
        const exit = () => {
          call.atExit = {
            keyDir: call.keyPath !== undefined && fs.existsSync(nodePath.dirname(call.keyPath)),
            spool: call.spoolPath !== undefined && fs.existsSync(nodePath.dirname(call.spoolPath)),
          };
          child.emit('close', null, signal);
        };
        if (spawnBehavior === 'spool-grows-ignores-sigterm') {
          if (signal === 'SIGKILL') setImmediate(exit);
        } else if (spawnBehavior === 'spool-grows-slow-exit') setTimeout(exit, mocks.exitDelayMs);
        else setImmediate(exit);
        return true;
      },
    });
    child.stdin.on('data', (chunk: Buffer) => {
      call.stdin += chunk.toString();
    });
    const batchMode = sftpArgs.includes('-b');
    const quotedArgs = () => [...call.stdin.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    const maybeRecordSpoolAtSpawn = () => {
      const target = quotedArgs()[1]?.replace(/\\(.)/g, '$1');
      if (call.stdin.startsWith('get ') && target) {
        call.spoolPath = target;
        call.spoolExistedAtSpawn = fs.existsSync(target);
      }
    };
    const maybeWriteTofuKnownHosts = () => {
      if (
        spawnTofuLine !== undefined &&
        call.knownHostsPath !== undefined &&
        sftpArgs.includes('StrictHostKeyChecking=accept-new')
      ) {
        fs.writeFileSync(call.knownHostsPath, spawnTofuLine, { mode: 0o600 });
      }
    };
    const flood = (stream: PassThrough) => {
      call.floodedBytes = 0;
      let chunks = 0;
      const pump = () => {
        if (call.killed || chunks++ >= FLOOD_MAX_CHUNKS) return;
        call.floodedBytes = (call.floodedBytes as number) + FLOOD_CHUNK_BYTES;
        stream.write(Buffer.alloc(FLOOD_CHUNK_BYTES, 0x78));
        setImmediate(pump);
      };
      pump();
    };
    const finish = (code: number, stderr = '', stdout = '') => {
      if (stdout) child.stdout.write(stdout);
      if (stderr) child.stderr.write(stderr);
      setImmediate(() => child.emit('close', code, null));
    };
    const echoed = () => `sftp> ${call.stdin.split('\n')[0]}\n`;
    if (spawnBehavior === 'spawn-error') {
      setImmediate(() => {
        child.emit('error', new Error('spawn sftp ENOENT'));
        child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      });
    } else {
      child.stdin.on('end', () => {
        setImmediate(() => {
          maybeRecordSpoolAtSpawn();
          if (spawnBehavior === 'killed-by-timeout') child.emit('close', null, 'SIGTERM');
          else if (spawnBehavior === 'confinement-refused') {
            maybeWriteTofuKnownHosts();
            finish(125, 'pid-init: /proc not hidden: disabled\npid-init: cannot confine: missing landlock\n');
          } else if (spawnBehavior === 'connect-refused') {
            if (call.spoolPath) {
              fs.writeFileSync(call.spoolPath, 'partial-bytes-before-drop');
            }
            finish(255, 'ssh: connect to host 93.184.216.10 port 22: Connection refused\nConnection closed\n');
          } else if (spawnBehavior === 'exit-1') {
            finish(1, 'Connection closed');
          } else if (spawnBehavior === 'long-error') {
            finish(255, 'x'.repeat(5000));
          } else if (spawnBehavior === 'command-fails') {
            maybeWriteTofuKnownHosts();
            finish(batchMode ? 1 : 0, 'dest open "/srv/data/nodir/x": No such file or directory\n');
          } else if (spawnBehavior === 'command-fails-not-found') {
            maybeWriteTofuKnownHosts();
            finish(batchMode ? 1 : 0, `File "${quotedArgs()[0]}" not found.\n`);
          } else if (spawnBehavior === 'auth-fails') {
            maybeWriteTofuKnownHosts();
            finish(255, 'sftpuser@93.184.216.34: Permission denied (publickey).\n');
          } else if (spawnBehavior === 'listing') {
            maybeWriteTofuKnownHosts();
            finish(0, '', `${echoed()}-rw-r--r--    ?  1000  1000      1234 Oct 25 13:57 f\nsftp> quit\n`);
          } else if (spawnBehavior === 'listing-missing') {
            maybeWriteTofuKnownHosts();
            finish(0, '', `${echoed()}sftp> quit\n`);
          } else if (spawnBehavior === 'download') {
            maybeWriteTofuKnownHosts();
            fs.writeFileSync(nodePath.resolve(quotedArgs()[1].replace(/\\(.)/g, '$1')), 'payload');
            finish(0);
          } else if (spawnBehavior === 'hangs') {
            // the client never answers and never exits until it is signalled
          } else if (spawnBehavior === 'flood-stdout') {
            maybeWriteTofuKnownHosts();
            flood(child.stdout);
          } else if (spawnBehavior === 'flood-stderr') {
            maybeWriteTofuKnownHosts();
            flood(child.stderr);
          } else if (spawnBehavior === 'spool-grows' || spawnBehavior === 'spool-grows-slow-exit' || spawnBehavior === 'spool-grows-ignores-sigterm') {
            maybeWriteTofuKnownHosts();
            call.spoolPath = quotedArgs()[1].replace(/\\(.)/g, '$1');
            const fd = fs.openSync(call.spoolPath, 'w');
            fs.ftruncateSync(fd, mocks.spoolCap + 1);
            fs.closeSync(fd);
          } else {
            maybeWriteTofuKnownHosts();
            finish(0);
          }
        });
      });
    }
    return child;
  };
  return { ...actual, spawn, execFileSync, default: { ...actual, spawn, execFileSync } };
});

import { SFTP_DOWNLOAD_IDLE_SWEEP_MS, MAX_SFTP_RESOLVED_ADDRESSES, SftpStorageAdapter } from '../src/lib/storage/adapters/sftp';
import {
  MAX_IN_MEMORY_TOFU_KEYS,
  MAX_KNOWN_HOSTS_BYTES,
  SFTP_TOFU_REDIS_PREFIX,
  SFTP_TOFU_TTL_SECONDS,
  getPersistedSftpHostKey,
  persistSftpHostKeyFirstUse,
  resetSftpHostKeyStoreForTests,
} from '../src/lib/storage/adapters/sftp-host-key-store';
import { resetUnshareCapabilityCache, resolveSandboxedCommand } from '../src/lib/security/process-sandbox';
import { SandboxUnavailableError } from '../src/lib/types';
import {
  StorageAdapterError,
  StorageAuthenticationError,
  StorageInputError,
  StorageInvalidKeyError,
  StorageNotFoundError,
  StorageSizeLimitError,
  StorageSsrfError,
} from '../src/lib/storage/adapters/adapter-interface';
import {
  SFTP_BATCH_ARGS,
  SFTP_MAX_OUTPUT_BYTES,
  parseSftpListingSize,
  sftpBatch,
  sftpCommandLine,
} from '../src/lib/storage/adapters/sftp-protocol';
import { REMOTE_STAGED_OBJECT_MAX_BYTES } from '../src/lib/storage/remote-storage-backend';
import { spyOnServerLog } from './helpers/log-capture';

const PRIVATE_KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA-test-key-material\n-----END OPENSSH PRIVATE KEY-----\n';
const PUBLIC_ADDRESS = [{ address: '93.184.216.34', family: 4 }];

function adapter(overrides: Partial<ConstructorParameters<typeof SftpStorageAdapter>[0]> = {}) {
  return new SftpStorageAdapter({
    type: 'sftp',
    host: 'sftp.customer.example.com',
    username: 'sftpuser',
    privateKey: PRIVATE_KEY,
    basePath: '/srv/data',
    ...overrides,
  });
}

function leftoverWorkDirs(): string[] {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('easyconvert-sftp-') || name.startsWith('sftp-key-'));
}

describe('SFTP adapter: the boundary between caller data and the sftp client', () => {
  const originalTmpdir = os.tmpdir();
  let suiteTmpDir: string;
  let before: string[];

  beforeEach(async () => {
    suiteTmpDir = fs.mkdtempSync(path.join(originalTmpdir, 'sftp-inj-suite-'));
    vi.stubEnv('TMPDIR', suiteTmpDir);
    mocks.calls.length = 0;
    mocks.behavior.current = 'ok';
    mocks.behaviorQueue.length = 0;
    mocks.tofuLine = undefined;
    mocks.linuxProbe.enabled = false;
    resetUnshareCapabilityCache();
    await resetSftpHostKeyStoreForTests();
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue(PUBLIC_ADDRESS as never);
    before = leftoverWorkDirs();
  });

  afterEach(async () => {
    mocks.linuxProbe.enabled = false;
    resetUnshareCapabilityCache();
    await resetSftpHostKeyStoreForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(suiteTmpDir, { recursive: true, force: true });
  });

  describe('remote paths', () => {
    const hostile = [
      'a\n!touch /tmp/pwned',
      'a"\n!id',
      'a\r\n!id',
      'a\u0000b',
      'a\u0085!id',
      'a\u2028!id',
      'a\tb',
      'a\ud800b',
    ];

    it.each(hostile)('refuses %j in every operation before any sftp process starts', async (remotePath) => {
      const target = adapter();
      await expect(target.downloadStream(remotePath)).rejects.toThrow(StorageInvalidKeyError);
      await expect(target.uploadStream(remotePath, new PassThrough())).rejects.toThrow(StorageInvalidKeyError);
      await expect(target.head(remotePath)).rejects.toThrow(StorageInvalidKeyError);
      await expect(target.delete(remotePath)).rejects.toThrow(StorageInvalidKeyError);
      expect(mocks.calls).toHaveLength(0);
    });

    it('refuses a path too long for one sftp line in every operation', async () => {
      const target = adapter();
      const tooLong = 'x'.repeat(2100);
      await expect(target.downloadStream(tooLong)).rejects.toThrow(StorageInvalidKeyError);
      await expect(target.uploadStream(tooLong, new PassThrough())).rejects.toThrow(StorageInvalidKeyError);
      await expect(target.head(tooLong)).rejects.toThrow(StorageInvalidKeyError);
      await expect(target.delete(tooLong)).rejects.toThrow(StorageInvalidKeyError);
      expect(mocks.calls).toHaveLength(0);
    });

    it.each(['../../etc/passwd', '../x', 'a/../../x', '/../etc/passwd', '//..//etc', '..', '', '/', 'a/..'])(
      'refuses %j, which leaves the base path or names the base path itself',
      async (remotePath) => {
        const target = adapter();
        await expect(target.delete(remotePath)).rejects.toThrow(StorageInvalidKeyError);
        await expect(target.head(remotePath)).rejects.toThrow(StorageInvalidKeyError);
        expect(mocks.calls).toHaveLength(0);
      },
    );

    it('keeps a path whose dot segments stay below the base path, resolved with POSIX rules', async () => {
      await adapter().delete('/a/../b//c.txt');
      expect(mocks.calls[0].stdin).toBe('rm "/srv/data/b/c.txt"\nquit\n');
    });

    it('quotes a double quote, a backslash and a space so they stay inside the one argument', async () => {
      await adapter().delete('say "hi" \\ there');
      expect(mocks.calls[0].stdin).toBe('rm "/srv/data/say \\"hi\\" \\\\ there"\nquit\n');
    });

    it('turns a relative base path into a path that cannot be read as an option', async () => {
      await adapter({ basePath: 'uploads' }).delete('-rf');
      await adapter({ basePath: '-weird' }).delete('x');
      expect(mocks.calls[0].stdin).toBe('rm "./uploads/-rf"\nquit\n');
      expect(mocks.calls[1].stdin).toBe('rm "./-weird/x"\nquit\n');
    });

    it('refuses a key that climbs above the server root instead of clamping it, and keeps a key below it', async () => {
      await expect(adapter({ basePath: undefined }).delete('../../etc/passwd')).rejects.toThrow(StorageInvalidKeyError);
      await adapter({ basePath: undefined }).delete('a/b');
      expect(mocks.calls.map((call) => call.stdin)).toEqual(['rm "/a/b"\nquit\n']);
    });

    it.each(['/srv/da\nta', '../escape', 'a/../../escape', '/srv/da\u0000ta'])('refuses the base path %j when the adapter is built', (basePath) => {
      expect(() => adapter({ basePath })).toThrow(StorageInputError);
    });
  });

  describe('destination', () => {
    it.each([
      '-oProxyCommand=touch /tmp/x',
      '-oProxyCommand=touch${IFS}/tmp/x',
      '-o',
      'user name',
      'user\nname',
      'a:b',
      'a/b',
      'a;b',
      '',
    ])('refuses the user name %j', (username) => {
      expect(() => adapter({ username })).toThrow(StorageInputError);
    });

    it.each([
      '-oProxyCommand=touch /tmp/x',
      '-host.example.com',
      'host name.example.com',
      'host\n.example.com',
      'host.example.com:22',
      'host.example.com/path',
      'user@host.example.com',
      'a..example.com',
      '[::1]',
      'fe80::1%eth0',
      '',
    ])('refuses the host %j', (host) => {
      expect(() => adapter({ host })).toThrow(StorageInputError);
    });

    it('refuses a user name over 100 characters and a host label over 63', () => {
      expect(() => adapter({ username: 'x'.repeat(101) })).toThrow(StorageInputError);
      expect(() => adapter({ host: `${'a'.repeat(64)}.example.com` })).toThrow(StorageInputError);
    });

    it.each([0, -1, 22.5, 65536, Number.NaN])('refuses the port %j', (port) => {
      expect(() => adapter({ port })).toThrow(StorageInputError);
    });

    it.each([
      ['sftp.customer.example.com', 'sftpuser', '93.184.216.34', 'sftpuser@93.184.216.34'],
      ['93.184.216.34', 'bob_API-1.x', '93.184.216.34', 'bob_API-1.x@93.184.216.34'],
      ['2606:2800:220:1::1', 'sftpuser', '2606:2800:220:1::1', 'sftpuser@[2606:2800:220:1::1]'],
      ['sftp.customer.example.com', 'ops@corp.example', '2606:2800:220:1::1', 'ops@corp.example@[2606:2800:220:1::1]'],
    ])('passes %s for %s as the one operand after "--", with the address that passed the check', async (host, username, address, destination) => {
      vi.mocked(dns.promises.lookup).mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }] as never);
      await adapter({ host, username }).delete('f');
      const args = sftpArgsOf(mocks.calls[0]);
      expect(args.slice(-2)).toEqual(['--', destination]);
      expect(args.filter((arg) => arg === '--')).toHaveLength(1);
      expect(args.indexOf('--')).toBe(args.length - 2);
    });

    it('keeps the host key policy and the batch options of the existing contract', async () => {
      await adapter({ port: 2222 }).delete('f');
      const args = sftpArgsOf(mocks.calls[0]);
      expect(args).toEqual(expect.arrayContaining(['StrictHostKeyChecking=accept-new', 'BatchMode=yes', 'ConnectTimeout=10']));
      expect(args[args.indexOf('-P') + 1]).toBe('2222');
    });
  });

  describe('the private key file', () => {
    it('lives in a 0700 directory of its own as a 0600 file while sftp runs, and is gone when it succeeds', async () => {
      await adapter().delete('f');
      const [call] = mocks.calls;
      expect(call.keyContent).toBe(PRIVATE_KEY);
      expect(call.keyFileMode).toBe(0o600);
      expect(call.keyDirMode).toBe(0o700);
      expect(path.dirname(call.keyPath as string)).not.toBe(os.tmpdir());
      expect(fs.existsSync(path.dirname(call.keyPath as string))).toBe(false);
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it.each<ChildBehavior>(['exit-1', 'spawn-error', 'spawn-throws', 'killed-by-timeout'])('is gone when sftp ends as %s', async (behavior) => {
      mocks.behavior.current = behavior;
      const target = adapter();
      await target.delete('f').catch(() => undefined);
      await expect(target.uploadStream('f', new PassThrough().end('data'))).rejects.toThrow();
      for (const call of mocks.calls) {
        expect(call.keyPath).toBeDefined();
        expect(fs.existsSync(path.dirname(call.keyPath as string))).toBe(false);
      }
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('is never written when the adapter refuses the destination or the host is private', async () => {
      expect(() => adapter({ username: '-oProxyCommand=x' })).toThrow(StorageInputError);
      await expect(adapter({ host: '127.0.0.1' }).delete('f')).rejects.toThrow(StorageSsrfError);
      expect(mocks.calls).toHaveLength(0);
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('is not written when no private key is configured', async () => {
      await adapter({ privateKey: undefined }).delete('f');
      const args = sftpArgsOf(mocks.calls[0]);
      const workDir = String(mocks.calls[0].options.env.HOME);
      expect(args).toEqual([
        '-F', '/dev/null',
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'HostKeyAlias=sftp.customer.example.com',
        '-P', '22',
        '-b', '-',
        '-o', 'StrictHostKeyChecking=accept-new',
        '-o', `UserKnownHostsFile=${workDir}/known_hosts`,
        '-o', 'GlobalKnownHostsFile=/dev/null',
        '--', 'sftpuser@93.184.216.34',
      ]);
    });
  });

  describe('the exit status of the client', () => {
    it('puts "-b -" before "--", the form that makes a failed command exit 1', async () => {
      await adapter().delete('f');
      const args = sftpArgsOf(mocks.calls[0]);
      const batch = args.indexOf('-b');
      expect(args.slice(batch, batch + 2)).toEqual(['-b', '-']);
      expect(batch).toBeLessThan(args.indexOf('--'));
    });

    it('rejects an upload whose put failed instead of reporting its size', async () => {
      mocks.behavior.current = 'command-fails';
      await expect(adapter().uploadStream('nodir/x', new PassThrough().end('data'))).rejects.toThrow(/No such file or directory/);
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('answers false for a delete whose rm failed, and true when it did not', async () => {
      mocks.behavior.current = 'command-fails';
      await expect(adapter().delete('missing')).resolves.toBe(false);
      mocks.behavior.current = 'ok';
      await expect(adapter().delete('there')).resolves.toBe(true);
    });

    it('answers null for a head whose ls failed', async () => {
      mocks.behavior.current = 'command-fails';
      await expect(adapter().head('missing')).resolves.toBeNull();
    });

    it('does not turn a refused login, a lost connection or a killed client into "not found" or "false"', async () => {
      mocks.behavior.current = 'auth-fails';
      await expect(adapter().delete('f')).rejects.toThrow(StorageAuthenticationError);
      await expect(adapter().head('f')).rejects.toThrow(StorageAuthenticationError);
      mocks.behavior.current = 'exit-1';
      await expect(adapter().uploadStream('f', new PassThrough().end('x'))).rejects.toThrow(StorageAdapterError);
      mocks.behavior.current = 'killed-by-timeout';
      await expect(adapter().delete('f')).rejects.toThrow(/SIGTERM/);
    });

    it('answers a download of a missing file with not found that names the key and none of the batch', async () => {
      mocks.behavior.current = 'command-fails-not-found';
      const error = await adapter().downloadStream('docs/secret name.txt').catch((err: unknown) => err);
      expect(error).toBeInstanceOf(StorageNotFoundError);
      expect((error as Error).message).toBe('Remote object not found: "docs/secret name.txt"');
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('streams a downloaded file and removes its spool when the stream closes', async () => {
      mocks.behavior.current = 'download';
      const stream = await adapter().downloadStream('f');
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).toString()).toBe('payload');
      await new Promise((resolve) => setImmediate(resolve));
      expect(leftoverWorkDirs()).toEqual(before);
    });
  });

  describe('the address the client connects to', () => {
    it('is the address that passed the check, so a second answer of the name is never asked for', async () => {
      vi.mocked(dns.promises.lookup)
        .mockReset()
        .mockResolvedValueOnce(PUBLIC_ADDRESS as never)
        .mockResolvedValue([{ address: '169.254.169.254', family: 4 }] as never);
      await adapter().delete('f');
      const args = sftpArgsOf(mocks.calls[0]);
      expect(dns.promises.lookup).toHaveBeenCalledTimes(1);
      expect(args.at(-1)).toBe('sftpuser@93.184.216.34');
      expect(args.filter((arg) => arg.includes('customer.example.com'))).toEqual(['HostKeyAlias=sftp.customer.example.com']);
      expect(args.join(' ')).not.toContain('169.254.169.254');
    });

    it('is the first address when the name has several that are all allowed, and a bracketed IPv6 address', async () => {
      vi.mocked(dns.promises.lookup).mockResolvedValue([
        { address: '2606:2800:220:1::1', family: 6 },
        { address: '93.184.216.34', family: 4 },
      ] as never);
      await adapter().delete('f');
      expect(sftpArgsOf(mocks.calls[0]).at(-1)).toBe('sftpuser@[2606:2800:220:1::1]');
    });

    it('is refused with no sftp process when any address of the name is restricted', async () => {
      vi.mocked(dns.promises.lookup).mockResolvedValue([
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.7', family: 4 },
      ] as never);
      await expect(adapter().delete('f')).rejects.toThrow(StorageSsrfError);
      expect(mocks.calls).toHaveLength(0);
    });

    it('names the host as the alias of its key also when the host is an IP literal', async () => {
      await adapter({ host: '93.184.216.34' }).delete('f');
      expect(sftpArgsOf(mocks.calls[0]).filter((arg) => arg.startsWith('HostKeyAlias='))).toEqual(['HostKeyAlias=93.184.216.34']);
    });
  });

  describe('the host key', () => {
    const ed25519Blob = (seed: number) => {
      const type = Buffer.from('ssh-ed25519');
      const length = (n: number) => Buffer.from([0, 0, 0, n]);
      return Buffer.concat([length(type.length), type, length(32), Buffer.alloc(32, seed)]).toString('base64');
    };
    const KEY = ed25519Blob(7);

    it('is accepted on first use when the credential carries none, using an isolated known_hosts file and -F /dev/null', async () => {
      await adapter().delete('f');
      const call = mocks.calls[0];
      const args = sftpArgsOf(call);
      const workDir = String(call.options.env.HOME);
      expect(args.slice(0, 2)).toEqual(['-F', '/dev/null']);
      expect(args).toEqual(expect.arrayContaining([
        'StrictHostKeyChecking=accept-new',
        `UserKnownHostsFile=${workDir}/known_hosts`,
        'GlobalKnownHostsFile=/dev/null',
      ]));
      expect(call.knownHosts).toBeUndefined();
    });

    it.each([
      ['a bare public key', `ssh-ed25519 ${KEY}`],
      ['a public key with a comment', `ssh-ed25519 ${KEY} root@server`],
      ['a known_hosts line', `sftp.customer.example.com ssh-ed25519 ${KEY}`],
      ['a known_hosts line with a port', `[sftp.customer.example.com]:2222 ssh-ed25519 ${KEY} comment`],
      ['a known_hosts line with an address list', `sftp.customer.example.com,93.184.216.34\tssh-ed25519 ${KEY}\n`],
    ])('is the only key trusted when the credential pins %s', async (_label, hostKey) => {
      await adapter({ hostKey }).delete('f');
      const call = mocks.calls[0];
      const args = sftpArgsOf(call);
      const { knownHosts, keyPath } = call;
      const workDir = path.dirname(keyPath as string);
      expect(args.slice(0, 2)).toEqual(['-F', '/dev/null']);
      expect(args).toEqual(expect.arrayContaining(['StrictHostKeyChecking=yes', `UserKnownHostsFile=${workDir}/known_hosts`, 'GlobalKnownHostsFile=/dev/null']));
      expect(args).not.toContain('StrictHostKeyChecking=accept-new');
      expect(knownHosts).toBe(`* ssh-ed25519 ${KEY}\n`);
      expect(fs.existsSync(workDir)).toBe(false);
    });

    it('keeps the pinned key out of the batch, the environment and the error text', async () => {
      mocks.behavior.current = 'exit-1';
      const error = await adapter({ hostKey: `ssh-ed25519 ${KEY}` }).uploadStream('f', new PassThrough().end('x')).catch((err: unknown) => err);
      expect((error as Error).message).not.toContain(KEY);
      expect(mocks.calls[0].stdin).not.toContain(KEY);
      expect(JSON.stringify(mocks.calls[0].options.env)).not.toContain(KEY);
    });

    const rsaBlob = Buffer.concat([Buffer.from([0, 0, 0, 7]), Buffer.from('ssh-rsa'), Buffer.from([0, 0, 0, 1, 3])]).toString('base64');
    it.each([
      ['an empty value', ''],
      ['a fingerprint, which ssh cannot pin by itself', 'SHA256:k8wGEmVEp2+o/OnhH59/WerdxuKucXAmHLLkp66zVqM'],
      ['two lines', `ssh-ed25519 ${KEY}\nssh-ed25519 ${ed25519Blob(8)}`],
      ['a line break inside', `ssh-ed25519\n${KEY}`],
      ['a certificate authority marker', `@cert-authority * ssh-ed25519 ${KEY}`],
      ['a revoked marker', `@revoked * ssh-ed25519 ${KEY}`],
      ['a key type that is not pinned', `ssh-dss ${KEY}`],
      ['a key type that differs from the key data', `ssh-rsa ${KEY}`],
      ['key data of another type under the stated type', `ssh-ed25519 ${rsaBlob}`],
      ['base64 with a character outside the alphabet', 'ssh-ed25519 AAAA!AAA'],
      ['no key data', 'ssh-ed25519'],
      ['a host and a type with no key data', 'host ssh-ed25519'],
      ['a non-ASCII character', `ssh-ed25519 ${KEY} 키`],
      ['key data over the size limit', `ssh-ed25519 ${'A'.repeat(9000)}`],
    ])('refuses %s when the adapter is built', (_label, hostKey) => {
      expect(() => adapter({ hostKey })).toThrow(StorageInputError);
    });
  });

  describe('the output of the client', () => {
    it('reads the size from the listing line after the echoed command', async () => {
      mocks.behavior.current = 'listing';
      await expect(adapter().head('f')).resolves.toMatchObject({ size: 1234 });
    });

    it('ignores a listing line a key spells out inside the echoed command', async () => {
      mocks.behavior.current = 'listing';
      const crafted = 'x" -rw-r--r-- 1 u g 999 Jan  1 00:00 y';
      await expect(adapter().head(crafted)).resolves.toMatchObject({ size: 1234 });
    });

    it('does not read a size out of the echo when the server printed no listing', async () => {
      mocks.behavior.current = 'listing-missing';
      const crafted = 'x" -rw-r--r-- 1 u g 999 Jan  1 00:00 y';
      await expect(adapter().head(crafted)).rejects.toThrow(StorageAdapterError);
    });

    it.each([
      ['a remote file, link count "?"', 'sftp> ls -l "f"\n-rw-r--r--    ? aquila   wheel           5 Oct 25 13:57 ./f\nsftp> quit\n', 5],
      ['a file with an old date and a numeric owner', 'sftp> ls -l "f"\n-rwxr-xr-x    ? 1000     1000     90210 Jan  3  2021 /srv/f\nsftp> quit\n', 90210],
      ['a numeric link count', 'sftp> ls -l "f"\n-rw-r--r--    2 u g 7 Jan  3 10:00 f\n', 7],
      ['no listing at all', 'sftp> ls -l "f"\nsftp> quit\n', undefined],
      ['no echo', '-rw-r--r--    ? u g 7 Jan  3 10:00 f\n', undefined],
      ['a line that holds a listing but starts with something else', 'sftp> ls -l "f"\nxx -rw-r--r-- ? u g 7 Jan  3 10:00 f\n', undefined],
    ])('parses %s', (_label, stdout, size) => {
      expect(parseSftpListingSize(stdout)).toBe(size);
    });

    it.each(['flood-stdout', 'flood-stderr'] as const)('stops a client that streams %s without end and rejects', async (behavior) => {
      mocks.behavior.current = behavior;
      await expect(adapter().head('f')).rejects.toThrow(new RegExp(`passed ${SFTP_MAX_OUTPUT_BYTES} bytes`));
      const [call] = mocks.calls;
      expect(call.killed).toBe(true);
      expect(call.floodedBytes).toBeLessThanOrEqual(SFTP_MAX_OUTPUT_BYTES + 2 * FLOOD_CHUNK_BYTES);
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('cuts the standard error that goes into an error message', async () => {
      mocks.behavior.current = 'long-error';
      const error = await adapter().uploadStream('f', new PassThrough().end('x')).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(StorageAdapterError);
      expect((error as Error).message.length).toBeLessThan(700);
    });

    it('stops a download whose spool grows past the largest object the store stages, and removes the spool', async () => {
      mocks.behavior.current = 'spool-grows';
      mocks.spoolCap = REMOTE_STAGED_OBJECT_MAX_BYTES;
      await expect(adapter().downloadStream('f')).rejects.toThrow(/download passed \d+ bytes/);
      expect(mocks.calls[0].killed).toBe(true);
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('removes the key and the spool only after the client has exited, not when the overflow is seen', async () => {
      mocks.behavior.current = 'spool-grows-slow-exit';
      mocks.spoolCap = REMOTE_STAGED_OBJECT_MAX_BYTES;
      const error = await adapter().downloadStream('f').catch((err: unknown) => err);
      expect(error).toBeInstanceOf(StorageAdapterError);
      expect((error as Error).message).toMatch(/download passed \d+ bytes/);
      const [call] = mocks.calls;
      // the client still had its key directory and its spool when it left; the call settled after that
      expect(call.atExit).toEqual({ keyDir: true, spool: true });
      expect(call.signals).toEqual(['SIGTERM']);
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('kills the process group of a client that ignores SIGTERM before it removes anything', async () => {
      mocks.behavior.current = 'spool-grows-ignores-sigterm';
      mocks.spoolCap = REMOTE_STAGED_OBJECT_MAX_BYTES;
      await expect(adapter().downloadStream('f')).rejects.toThrow(/download passed \d+ bytes/);
      const [call] = mocks.calls;
      expect(call.signals).toEqual(['SIGTERM', 'SIGKILL']);
      expect(call.atExit).toEqual({ keyDir: true, spool: true });
      expect(leftoverWorkDirs()).toEqual(before);
    }, 15_000);

    it('stops a client that outlives the command timeout through its process group, and removes the key after it exits', async () => {
      mocks.behavior.current = 'hangs';
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const result = adapter().head('f').catch((err: unknown) => err);
        while (mocks.calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
        expect(mocks.calls[0].killed).toBeUndefined();
        await vi.advanceTimersByTimeAsync(15 * 60_000);
        const error = await result;
        expect(error).toBeInstanceOf(StorageAdapterError);
        expect((error as Error).message).toMatch(/ran longer than 900 s/);
        expect(mocks.calls[0].signals).toEqual(['SIGTERM']);
        expect(mocks.calls[0].atExit).toEqual({ keyDir: true, spool: false });
        expect(leftoverWorkDirs()).toEqual(before);
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(['flood-stdout', 'flood-stderr'] as const)('removes nothing before the client that %s has exited', async (behavior) => {
      mocks.behavior.current = behavior;
      await expect(adapter().head('f')).rejects.toThrow(/passed \d+ bytes/);
      expect(mocks.calls[0].atExit).toEqual({ keyDir: true, spool: false });
    });
  });

  describe('the child process', () => {
    it('runs without a shell, with a bounded lifetime, and without the secrets of the server process', async () => {
      vi.stubEnv('ENCRYPTION_KEY', 'server-secret-aes-key');
      vi.stubEnv('DATABASE_URL', 'postgres://user:pw@db/prod');
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws-secret');
      vi.stubEnv('SSH_AUTH_SOCK', '/run/agent.sock');
      await adapter().delete('f');
      const { options } = mocks.calls[0];
      const args = sftpArgsOf(mocks.calls[0]);
      expect(options.shell).toBe(false);
      expect(options.detached).toBe(true);
      // the lifetime is bounded by a timer of the adapter that signals the process group, not by spawn's own `timeout`
      expect(options.timeout).toBeUndefined();
      expect(Object.keys(options.env).sort()).toEqual(['HOME', 'LANG', 'PATH']);
      expect(JSON.stringify(options.env)).not.toMatch(/server-secret|postgres:|aws-secret|agent\.sock/);
      expect(options.env.HOME).toBe(path.dirname(args[args.indexOf('-i') + 1]));
      expect(options.env.HOME).not.toBe(process.env.HOME);
      expect(options.env.PATH).toBe('/usr/bin:/bin:/usr/sbin:/sbin');
    });
  });

  describe('TOFU persistence, multi-address fallback, confinement, and unconsumed spool cleanup', () => {
    const ed25519Blob = (seed: number) => {
      const type = Buffer.from('ssh-ed25519');
      const length = (n: number) => Buffer.from([0, 0, 0, n]);
      return Buffer.concat([length(type.length), type, length(32), Buffer.alloc(32, seed)]).toString('base64');
    };
    const KEY_A = ed25519Blob(11);
    const KEY_B = ed25519Blob(22);

    it('persists TOFU host key across adapter instances on authenticated success and switches to StrictHostKeyChecking=yes', async () => {
      mocks.tofuLine = `# comment\nsftp.customer.example.com ssh-ed25519 ${KEY_A} comment\n`;
      await adapter().delete('first');

      expect(sftpArgsOf(mocks.calls[0])).toContain('StrictHostKeyChecking=accept-new');
      await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);

      mocks.tofuLine = undefined;
      await adapter().delete('second');
      const secondArgs = sftpArgsOf(mocks.calls[1]);
      expect(secondArgs).toContain('StrictHostKeyChecking=yes');
      expect(secondArgs).not.toContain('StrictHostKeyChecking=accept-new');
      expect(mocks.calls[1].knownHosts).toBe(`* ssh-ed25519 ${KEY_A}\n`);
    });

    it('persists TOFU key on post-auth exit 1, spool limit, and output limit', async () => {
      mocks.tofuLine = `sftp.customer.example.com ssh-ed25519 ${KEY_A}\n`;
      mocks.behavior.current = 'command-fails';
      await expect(adapter().delete('missing')).resolves.toBe(false);
      await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);

      await resetSftpHostKeyStoreForTests();
      mocks.behavior.current = 'spool-grows';
      mocks.spoolCap = REMOTE_STAGED_OBJECT_MAX_BYTES;
      await expect(adapter().downloadStream('too-big')).rejects.toThrow(StorageSizeLimitError);
      await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);

      await resetSftpHostKeyStoreForTests();
      mocks.behavior.current = 'flood-stdout';
      await expect(adapter().head('huge-dir')).rejects.toThrow(/passed \d+ bytes/);
      await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);
    });

    it('does NOT persist TOFU key on unauthenticated exit-255 auth or transport failures', async () => {
      mocks.tofuLine = `sftp.customer.example.com ssh-ed25519 ${KEY_A}\n`;
      mocks.behavior.current = 'auth-fails';
      await expect(adapter().delete('f')).rejects.toThrow(StorageAuthenticationError);
      await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBeUndefined();

      mocks.behavior.current = 'connect-refused';
      await expect(adapter().delete('f')).rejects.toThrow(StorageAdapterError);
      await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBeUndefined();
    });

    it('falls back through validated DNS addresses on transport StorageAdapterError and unlinks partial spools before retrying', async () => {
      vi.mocked(dns.promises.lookup).mockResolvedValue([
        { address: '93.184.216.10', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ] as never);
      mocks.behaviorQueue.push(
        { behavior: 'connect-refused', tofuLine: `sftp.customer.example.com ssh-ed25519 ${KEY_A}\n` },
        { behavior: 'download', tofuLine: `sftp.customer.example.com ssh-ed25519 ${KEY_A}\n` },
      );

      const stream = await adapter().downloadStream('f');
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks).toString()).toBe('payload');
      await new Promise((resolve) => setImmediate(resolve));

      expect(mocks.calls).toHaveLength(2);
      expect(sftpArgsOf(mocks.calls[0]).at(-1)).toBe('sftpuser@93.184.216.10');
      expect(sftpArgsOf(mocks.calls[1]).at(-1)).toBe('sftpuser@93.184.216.34');
      expect(mocks.calls[1].spoolExistedAtSpawn).toBe(false);
      await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('deduplicates DNS records preserving order and caps retries at MAX_SFTP_RESOLVED_ADDRESSES (16)', async () => {
      const records = [
        { address: '93.184.216.1', family: 4 },
        { address: '93.184.216.1', family: 4 },
        ...Array.from({ length: 19 }, (_, idx) => ({ address: `93.184.216.${idx + 2}`, family: 4 })),
      ];
      vi.mocked(dns.promises.lookup).mockResolvedValue(records as never);
      mocks.behavior.current = 'connect-refused';

      await expect(adapter().delete('f')).rejects.toThrow(StorageAdapterError);
      expect(mocks.calls).toHaveLength(MAX_SFTP_RESOLVED_ADDRESSES);
      expect(mocks.calls.map((c) => sftpArgsOf(c).at(-1))).toEqual(
        Array.from({ length: 16 }, (_, idx) => `sftpuser@93.184.216.${idx + 1}`),
      );
    });

    it('fails closed with StorageSsrfError when any DNS record is restricted even past index 16', async () => {
      const records = [
        ...Array.from({ length: 17 }, (_, idx) => ({ address: `93.184.216.${idx + 1}`, family: 4 })),
        { address: '10.0.0.99', family: 4 },
      ];
      vi.mocked(dns.promises.lookup).mockResolvedValue(records as never);
      await expect(adapter().delete('f')).rejects.toThrow(StorageSsrfError);
      expect(mocks.calls).toHaveLength(0);
    });

    it.each([
      ['StorageAuthenticationError', 'auth-fails', StorageAuthenticationError],
      ['SftpCommandFailedError', 'command-fails', StorageAdapterError],
      ['SftpSpoolLimitError', 'spool-grows', StorageSizeLimitError],
      ['SftpOutputLimitError', 'flood-stdout', StorageAdapterError],
      ['SandboxUnavailableError', 'confinement-refused', SandboxUnavailableError],
    ] as const)('never retries next address on %s', async (_label, behavior, ErrorClass) => {
      vi.mocked(dns.promises.lookup).mockResolvedValue([
        { address: '93.184.216.10', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ] as never);
      mocks.behavior.current = behavior;
      mocks.spoolCap = REMOTE_STAGED_OBJECT_MAX_BYTES;
      mocks.tofuLine = `sftp.customer.example.com ssh-ed25519 ${KEY_A}\n`;

      const target = adapter();
      const op =
        behavior === 'spool-grows'
          ? target.downloadStream('f')
          : behavior === 'flood-stdout'
          ? target.head('f')
          : behavior === 'command-fails'
          ? target.uploadStream('nodir/x', new PassThrough().end('x'))
          : target.delete('f');

      const error = await op.catch((err: unknown) => err);
      expect(error).toBeInstanceOf(ErrorClass);
      expect(mocks.calls).toHaveLength(1);
    });

    it('confines sftp under Linux unshare -r without -n and pid-init --confine, and maps confinement refusal to SandboxUnavailableError', async () => {
      const platformDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const realExistsSync = fs.existsSync.bind(fs);
      try {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        mocks.linuxProbe.enabled = true;
        vi.stubEnv('PID_INIT_PATH', '/usr/local/bin/pid-init');
        vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
          if (p === '/usr/bin/unshare' || p === '/usr/local/bin/pid-init' || p === '/usr/bin/sftp') return true;
          return realExistsSync(p);
        });
        resetUnshareCapabilityCache();

        await adapter().uploadStream('up.txt', new PassThrough().end('hello'));
        const upCall = mocks.calls[0];
        expect(upCall.command).toBe('/usr/bin/unshare');
        expect(upCall.args).toContain('-r');
        expect(upCall.args).not.toContain('-n');
        expect(upCall.args).toContain('/usr/local/bin/pid-init');
        expect(upCall.args).toContain('--keep-network');
        expect(upCall.args).toContain('--confine');
        const readArgIndex = upCall.args.indexOf('--read');
        expect(readArgIndex).toBeGreaterThan(-1);
        expect(path.basename(upCall.args[readArgIndex + 1])).toMatch(/^easyconvert-sftp-up-/);
        expect(sftpArgsOf(upCall).slice(0, 2)).toEqual(['-F', '/dev/null']);

        const isolated = resolveSandboxedCommand('/usr/bin/true', [], {
          networkIsolated: true,
          workDir: '/tmp/easyconvert-isolated-job',
        });
        expect(isolated.args).not.toContain('--keep-network');

        mocks.behavior.current = 'download';
        const stream = await adapter().downloadStream('down.txt');
        const downCall = mocks.calls[1];
        const writePaths: string[] = [];
        for (let i = 0; i < downCall.args.length; i++) {
          if (downCall.args[i] === '--write') writePaths.push(downCall.args[i + 1]);
        }
        expect(writePaths.some((p) => path.basename(p).startsWith('easyconvert-sftp-run-'))).toBe(true);
        expect(writePaths.some((p) => path.basename(p).startsWith('easyconvert-sftp-down-'))).toBe(true);
        for await (const _chunk of stream) {
          // drain
        }

        mocks.behavior.current = 'confinement-refused';
        mocks.tofuLine = `sftp.customer.example.com ssh-ed25519 ${KEY_A}\n`;
        const warnSpy = spyOnServerLog('warn');
        await expect(adapter().delete('f')).rejects.toThrow(SandboxUnavailableError);
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('command line and the status'));
        await expect(getPersistedSftpHostKey('sftp.customer.example.com', 22)).resolves.toBeUndefined();
      } finally {
        Object.defineProperty(process, 'platform', platformDesc);
      }
    });

    it('sweeps unconsumed downloadStream spools after SFTP_DOWNLOAD_IDLE_SWEEP_MS without forcing flowing mode, and resets on push', async () => {
      mocks.behavior.current = 'download';
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const stream = await adapter().downloadStream('f');
        expect((stream as unknown as { readableFlowing: boolean | null }).readableFlowing).toBeNull();
        expect(leftoverWorkDirs().some((d) => d.startsWith('easyconvert-sftp-down-'))).toBe(true);

        await vi.advanceTimersByTimeAsync(40_000);
        expect(leftoverWorkDirs().some((d) => d.startsWith('easyconvert-sftp-down-'))).toBe(true);

        (stream as unknown as { push: (c: Buffer) => boolean }).push(Buffer.from('keepalive'));
        await vi.advanceTimersByTimeAsync(40_000);
        expect(leftoverWorkDirs().some((d) => d.startsWith('easyconvert-sftp-down-'))).toBe(true);

        await vi.advanceTimersByTimeAsync(SFTP_DOWNLOAD_IDLE_SWEEP_MS);
        expect((stream as unknown as { destroyed: boolean }).destroyed).toBe(true);
        expect(leftoverWorkDirs()).toEqual(before);
      } finally {
        vi.useRealTimers();
      }
    });

    it('cleans up unconsumed downloadStream spool immediately on destroy() and error', async () => {
      mocks.behavior.current = 'download';
      const s1 = await adapter().downloadStream('f');
      expect(leftoverWorkDirs().some((d) => d.startsWith('easyconvert-sftp-down-'))).toBe(true);
      await new Promise<void>((resolve) => {
        s1.once('close', () => resolve());
        (s1 as unknown as { destroy: () => void }).destroy();
      });
      expect(leftoverWorkDirs()).toEqual(before);

      const s2 = await adapter().downloadStream('f');
      expect(leftoverWorkDirs().some((d) => d.startsWith('easyconvert-sftp-down-'))).toBe(true);
      await new Promise<void>((resolve) => {
        s2.once('close', () => resolve());
        (s2 as unknown as { destroy: (err: Error) => void }).destroy(new Error('consumer aborted'));
      });
      expect(leftoverWorkDirs()).toEqual(before);
    });

    it('rejects concurrent TOFU mismatch, corrupt stored entry, oversized known_hosts, and evicts oldest LRU entry at 4096', async () => {
      expect(SFTP_TOFU_REDIS_PREFIX).toBe('sftp:tofu:hostkey:');
      expect(SFTP_TOFU_TTL_SECONDS).toBe(31_536_000);
      expect(MAX_IN_MEMORY_TOFU_KEYS).toBe(4096);
      expect(MAX_KNOWN_HOSTS_BYTES).toBe(64 * 1024);

      await persistSftpHostKeyFirstUse('tofu.example.com', 22, `# hdr\n\n[tofu.example.com]:22 ssh-ed25519 ${KEY_A}\n`);
      await expect(persistSftpHostKeyFirstUse('tofu.example.com', 22, `ssh-ed25519 ${KEY_A}`)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);
      await expect(persistSftpHostKeyFirstUse('tofu.example.com', 22, `ssh-ed25519 ${KEY_B}`)).rejects.toMatchObject({
        name: StorageAuthenticationError.name,
        message: 'Storage authentication failed: Host key verification failed: concurrent TOFU host key mismatch',
      });

      await expect(
        persistSftpHostKeyFirstUse('big.example.com', 22, `# ${'a'.repeat(MAX_KNOWN_HOSTS_BYTES)}`),
      ).rejects.toThrow(StorageAdapterError);

      await resetSftpHostKeyStoreForTests();
      for (let i = 0; i < MAX_IN_MEMORY_TOFU_KEYS; i++) {
        await persistSftpHostKeyFirstUse(`h${i}.example.com`, 22, `ssh-ed25519 ${KEY_A}`);
      }
      // Touch h0 so h1 becomes oldest
      await expect(getPersistedSftpHostKey('h0.example.com', 22)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);
      await persistSftpHostKeyFirstUse('h-extra.example.com', 22, `ssh-ed25519 ${KEY_A}`);
      await expect(getPersistedSftpHostKey('h0.example.com', 22)).resolves.toBe(`* ssh-ed25519 ${KEY_A}\n`);
      await expect(getPersistedSftpHostKey('h1.example.com', 22)).resolves.toBeUndefined();
    });

    it('fails closed with StorageAdapterError when Redis is configured and unreachable', async () => {
      vi.stubEnv('REDIS_URL', 'redis://127.0.0.1:1');
      await resetSftpHostKeyStoreForTests();
      await expect(getPersistedSftpHostKey('down.example.com', 22)).rejects.toThrow(StorageAdapterError);
    }, 10_000);
  });
});

describe('sftp batch quoting against the real sftp client', () => {
  const sftpServer = ['/usr/libexec/sftp-server', '/usr/lib/openssh/sftp-server', '/usr/lib/ssh/sftp-server'].find((candidate) => fs.existsSync(candidate));
  const sftpClient = fs.existsSync('/usr/bin/sftp') ? '/usr/bin/sftp' : undefined;
  // skip-ok: the real-client rows need an OpenSSH sftp client and sftp-server, which a developer machine or a runner may not install; the argv and script rows above assert the same quoting without them.
  const runnable = sftpServer !== undefined && sftpClient !== undefined;
  let sandbox: string;

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'sftp-quote-'));
  });

  afterEach(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  function runBatch(script: string, batchArgs: readonly string[] = SFTP_BATCH_ARGS): { status: number | null; stdout: string; stderr: string } {
    const result = spawnSync(sftpClient as string, [...batchArgs, '-D', sftpServer as string], {
      input: script,
      env: { PATH: '/usr/bin:/bin', HOME: sandbox, LANG: 'C.UTF-8' } as unknown as NodeJS.ProcessEnv,
      cwd: sandbox,
      encoding: 'utf8',
      timeout: 20_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  const awkwardNames = [
    'plain.txt',
    'with space.txt',
    'say "hi".txt',
    'back\\slash.txt',
    'trailing\\',
    'star*.txt',
    'what?.txt',
    '[brackets].txt',
    '*',
    '?',
    '[a]',
    "it's.txt",
    '#hash.txt',
    '$HOME ~ `id`.txt',
    '!touch injected',
    '-rf',
    'ünï-文字.txt',
    '\\"\\\\"',
  ];

  const DECOYS = ['a.txt', '*', '?', '[a]'];
  const DECOY_CONTENT = 'decoy-content-that-is-longer';

  it.skipIf(!runnable).each(awkwardNames)('puts, lists, gets and removes the file named %j by exactly that name and no sibling', (name) => {
    const local = path.join(sandbox, 'local.bin');
    const remoteDir = path.join(sandbox, 'remote');
    const fetched = path.join(sandbox, 'fetched.bin');
    fs.mkdirSync(remoteDir);
    fs.writeFileSync(local, 'payload');
    const decoys = DECOYS.filter((decoy) => decoy !== name);
    for (const decoy of decoys) fs.writeFileSync(path.join(remoteDir, decoy), DECOY_CONTENT);
    const remote = `./remote/${name}`;
    const decoysIntact = () => decoys.every((decoy) => fs.readFileSync(path.join(remoteDir, decoy), 'utf8') === DECOY_CONTENT);

    expect(runBatch(sftpBatch(sftpCommandLine('put', local, remote))).status).toBe(0);
    expect(fs.readdirSync(remoteDir).sort()).toEqual([name, ...decoys].sort());
    expect(fs.readFileSync(path.join(remoteDir, name), 'utf8')).toBe('payload');
    expect(decoysIntact()).toBe(true);

    const listing = runBatch(sftpBatch(sftpCommandLine('ls -l', remote)));
    expect(listing.status).toBe(0);
    expect(parseSftpListingSize(listing.stdout)).toBe('payload'.length);
    expect(runBatch(sftpBatch(sftpCommandLine('get', remote, fetched))).status).toBe(0);
    expect(fs.readFileSync(fetched, 'utf8')).toBe('payload');

    expect(runBatch(sftpBatch(sftpCommandLine('rm', remote))).status).toBe(0);
    expect(fs.readdirSync(remoteDir).sort()).toEqual([...decoys].sort());
    expect(decoysIntact()).toBe(true);
    expect(fs.existsSync(path.join(sandbox, 'injected'))).toBe(false);
  });

  describe('a failed command', () => {
    const failing = [
      ['put into a missing directory', () => sftpCommandLine('put', path.join(sandbox, 'local.bin'), './nodir/x')],
      ['rm of a missing file', () => sftpCommandLine('rm', './missing')],
      ['get of a missing file', () => sftpCommandLine('get', './missing', path.join(sandbox, 'fetched.bin'))],
      ['ls -l of a missing file', () => sftpCommandLine('ls -l', './missing')],
    ] as const;

    it.skipIf(!runnable).each(failing)('%s exits 1 with -b - and stops the batch there', (_label, line) => {
      fs.writeFileSync(path.join(sandbox, 'local.bin'), 'payload');
      const result = runBatch(sftpBatch(line(), sftpCommandLine('put', path.join(sandbox, 'local.bin'), './after.txt')));
      expect(result.status).toBe(1);
      expect(fs.existsSync(path.join(sandbox, 'after.txt'))).toBe(false);
      expect(result.stdout).not.toContain('sftp> quit');
    });

    it.skipIf(!runnable).each(failing)('control: %s exits 0 without -b, which is what the adapter reported as success', (_label, line) => {
      fs.writeFileSync(path.join(sandbox, 'local.bin'), 'payload');
      expect(runBatch(sftpBatch(line()), []).status).toBe(0);
    });

    it.skipIf(!runnable)('prints a missing file as not found, the classification of a failed get', () => {
      expect(runBatch(sftpBatch(sftpCommandLine('get', './missing', path.join(sandbox, 'fetched.bin')))).stderr).toMatch(/not found/);
    });
  });

  it.skipIf(!runnable)('control: the old unquoted line break does run a local command in this sftp client', () => {
    const marker = path.join(sandbox, 'pwned');
    runBatch(`ls -l "."\n!touch ${marker}\nquit\n`);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('refuses to build a line that sftp would cut in two', () => {
    expect(() => sftpCommandLine('rm', `/srv/${'a'.repeat(2050)}`)).toThrow(StorageInvalidKeyError);
    expect(sftpCommandLine('rm', `/srv/${'a'.repeat(1900)}`)).toMatch(/^rm "/);
  });
});
