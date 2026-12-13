import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({
  options: [] as Array<Record<string, unknown>>,
  sendMail: vi.fn(),
  close: vi.fn(),
}));
vi.mock('../src/lib/auth/smtp-transport', () => ({
  createTransport: (options: Record<string, unknown>) => {
    transport.options.push(options);
    return { sendMail: transport.sendMail, close: transport.close };
  },
}));

import {
  MAIL_CONNECTION_TIMEOUT_MS,
  MAIL_DNS_TIMEOUT_MS,
  MAIL_FAILURE_CATEGORIES,
  MAIL_GREETING_TIMEOUT_MS,
  MAIL_MAX_IN_FLIGHT,
  MAIL_REQUEST_DEADLINE_MS,
  MAIL_SOCKET_TIMEOUT_MS,
  MailFailure,
  classifyMailError,
  dispatchAuthMail,
  sendAuthMail,
} from '../src/lib/auth/auth-mail';
import { MAIL_DAILY_VERIFY_CAP, reserveMailSend, resetMailBudgetMemory } from '../src/lib/auth/mail-budget';
import { FAKE_SMTP, stubMailConfig, stubNoMailConfig } from './helpers/auth-mail-fixtures';

const MAIL = { subject: 'subject', text: 'body' };
const RECIPIENT = 'private.recipient@fixture.test';

/** Every string a log line or an error must never carry. */
const SECRETS = [FAKE_SMTP.SMTP_HOST, FAKE_SMTP.SMTP_USER, FAKE_SMTP.SMTP_PASSWORD, RECIPIENT, 'provider said: 535 5.7.8 Username and Password not accepted'];

function leakyError(code: string, cause?: unknown) {
  return Object.assign(new Error(`${SECRETS.join(' | ')}`), { code, command: 'AUTH PLAIN', response: SECRETS.join(' '), ...(cause ? { cause } : {}) });
}

function logged(spy: ReturnType<typeof vi.spyOn>): string {
  return spy.mock.calls.map((call: unknown[]) => call.map(String).join(' ')).join('\n');
}

beforeEach(() => {
  resetMailBudgetMemory();
  transport.options.length = 0;
  transport.sendMail.mockReset();
  transport.close.mockReset();
  stubMailConfig();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('the transport', () => {
  it('requires STARTTLS on 587 and a checked certificate, with timeouts that fit inside the request deadline', async () => {
    transport.sendMail.mockResolvedValue({});
    await sendAuthMail(RECIPIENT, MAIL);
    expect(transport.options[0]).toMatchObject({
      port: 587,
      secure: false,
      requireTLS: true,
      tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    expect(transport.options[0]).toMatchObject({
      connectionTimeout: MAIL_CONNECTION_TIMEOUT_MS,
      greetingTimeout: MAIL_GREETING_TIMEOUT_MS,
      socketTimeout: MAIL_SOCKET_TIMEOUT_MS,
      dnsTimeout: MAIL_DNS_TIMEOUT_MS,
    });
    for (const timeout of [MAIL_CONNECTION_TIMEOUT_MS, MAIL_GREETING_TIMEOUT_MS, MAIL_SOCKET_TIMEOUT_MS, MAIL_DNS_TIMEOUT_MS]) {
      expect(timeout).toBeLessThan(MAIL_REQUEST_DEADLINE_MS);
    }
    expect(transport.close).toHaveBeenCalled();
  });

  it('connects over TLS from the first byte on port 465 and takes the sender from MAIL_FROM', async () => {
    transport.sendMail.mockResolvedValue({});
    vi.stubEnv('SMTP_PORT', '465');
    vi.stubEnv('MAIL_FROM', 'EasyConvert <noreply@fixture.test>');
    await sendAuthMail(RECIPIENT, MAIL);
    expect(transport.options[0]).toMatchObject({ port: 465, secure: true, requireTLS: false });
    expect(transport.sendMail.mock.calls[0][0]).toMatchObject({ from: 'EasyConvert <noreply@fixture.test>', to: RECIPIENT, text: 'body' });
    expect(Object.keys(transport.sendMail.mock.calls[0][0]).sort()).toEqual(['from', 'subject', 'text', 'to']);
  });

  it('refuses to send, as a configuration failure, when mail is not configured', async () => {
    stubNoMailConfig();
    await expect(sendAuthMail(RECIPIENT, MAIL)).rejects.toMatchObject({ category: 'configuration' });
    expect(transport.options).toHaveLength(0);
  });
});

describe('the request deadline', () => {
  it('abandons a send that outlives it, as a timeout, and closes the connection', async () => {
    vi.useFakeTimers();
    transport.sendMail.mockReturnValue(new Promise(() => undefined));
    const outcome = sendAuthMail(RECIPIENT, MAIL).then(
      () => 'sent',
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(MAIL_REQUEST_DEADLINE_MS - 1);
    expect(transport.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(await outcome).toMatchObject({ category: 'timeout' });
    expect(transport.close).toHaveBeenCalled();
  });
});

describe('the failure category', () => {
  it.each([
    ['EAUTH', 'authentication'],
    ['ETIMEDOUT', 'timeout'],
    ['ETLS', 'tls'],
    ['CERT_HAS_EXPIRED', 'tls'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'tls'],
    ['EDNS', 'dns'],
    ['ENOTFOUND', 'dns'],
    ['ECONNECTION', 'connection'],
    ['ECONNREFUSED', 'connection'],
    ['EENVELOPE', 'transport'],
    ['SOMETHING_NEW', 'transport'],
  ])('%s is %s', (code, category) => {
    expect(classifyMailError(leakyError(code))).toBe(category);
  });

  it('reads the code of a cause when the error has none of its own, and never the text', () => {
    expect(classifyMailError(leakyError('ESOCKET', leakyError('ENOTFOUND')))).toBe('dns');
    expect(classifyMailError(new Error('EAUTH 535 timeout dns tls'))).toBe('transport');
    expect(classifyMailError('EAUTH')).toBe('transport');
    expect(classifyMailError(undefined)).toBe('transport');
  });

  it('only ever names a category from the list', () => {
    for (const category of MAIL_FAILURE_CATEGORIES) expect(new MailFailure(category).message).toBe(`mail_failure category=${category}`);
  });
});

describe('a failed send in the background', () => {
  it.each([
    ['EAUTH', 'authentication'],
    ['ETIMEDOUT', 'timeout'],
    ['ECONNECTION', 'connection'],
  ])('logs one line with the category %s and no provider text, host, account, password or recipient', async (code, category) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    transport.sendMail.mockRejectedValue(leakyError(code));

    dispatchAuthMail(RECIPIENT, MAIL, 'verify');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());

    expect(warn.mock.calls).toEqual([[`auth_mail_failure category=${category}`]]);
    for (const spy of [warn, error, log]) {
      for (const secret of SECRETS) expect(logged(spy)).not.toContain(secret);
    }
    expect(error).not.toHaveBeenCalled();
  });

  it('logs the same for an error that is not a mail error at all', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    transport.sendMail.mockRejectedValue(new Error(SECRETS.join(' ')));
    dispatchAuthMail(RECIPIENT, MAIL, 'verify');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(warn.mock.calls).toEqual([['auth_mail_failure category=transport']]);
  });

  it(`drops a send beyond ${MAIL_MAX_IN_FLIGHT} at once as busy, and takes sends again when some end`, async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const releases: Array<() => void> = [];
    transport.sendMail.mockImplementation(() => new Promise<void>((resolve) => releases.push(resolve)));
    for (let index = 0; index < MAIL_MAX_IN_FLIGHT + 2; index++) dispatchAuthMail(RECIPIENT, MAIL, 'verify');
    await vi.waitFor(() => expect(releases).toHaveLength(MAIL_MAX_IN_FLIGHT));
    expect(warn.mock.calls).toEqual([['auth_mail_failure category=busy'], ['auth_mail_failure category=busy']]);

    releases.forEach((release) => release());
    await vi.waitFor(() => expect(transport.close).toHaveBeenCalledTimes(MAIL_MAX_IN_FLIGHT));
    transport.sendMail.mockResolvedValue({});
    dispatchAuthMail(RECIPIENT, MAIL, 'verify');
    await vi.waitFor(() => expect(transport.sendMail).toHaveBeenCalledTimes(MAIL_MAX_IN_FLIGHT + 1));
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('the daily mail budget', () => {
  it('drops a verification mail past its cap as `budget` and sends none of it, while a reset mail still goes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let sent = 0; sent < MAIL_DAILY_VERIFY_CAP; sent++) await reserveMailSend('verify');
    warn.mockClear();
    transport.sendMail.mockResolvedValue({});

    dispatchAuthMail(RECIPIENT, MAIL, 'verify');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(warn.mock.calls).toEqual([['auth_mail_failure category=budget']]);
    expect(transport.sendMail).not.toHaveBeenCalled();

    dispatchAuthMail(RECIPIENT, MAIL, 'reset');
    await vi.waitFor(() => expect(transport.sendMail).toHaveBeenCalledTimes(1));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('the recipient', () => {
  it('sends only to one plain mailbox, so a stored string cannot name other or several recipients', async () => {
    for (const to of ['a@y.com,victim@x.com', '"x" <victim@x.com>@y.com', 'a@y.com\r\nBcc: victim@x.com', 'not-an-address']) {
      await expect(sendAuthMail(to, MAIL)).rejects.toMatchObject({ category: 'configuration' });
    }
    expect(transport.sendMail).not.toHaveBeenCalled();
  });
});

describe('isPlainMailbox', () => {
  it('takes a plain address and nothing that a mail server reads as more than one', async () => {
    const { isPlainMailbox } = await import('../src/lib/auth/mailbox');
    expect(isPlainMailbox('first.last+tag@sub.example.co.kr')).toBe(true);
    for (const bad of ['', 'a@', '@a.com', 'a@@a.com', 'a@a', 'a,b@a.com', 'a@a.com,b@b.com', '<a@a.com>', '"a"@a.com', 'a b@a.com', 'a@a.com\n', 'a@-a.com', `${'a'.repeat(65)}@a.com`]) {
      expect(isPlainMailbox(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('clean-room SMTP transport protocol hardening', () => {
  it('supports AUTH=PLAIN capability syntax, rejects malformed status lines, and refuses control characters in headers', async () => {
    const net = await import('node:net');
    const { createTransport } = await vi.importActual<typeof import('../src/lib/auth/smtp-transport')>('../src/lib/auth/smtp-transport');

    const seen: string[] = [];
    const srv = net.createServer((sock) => {
      sock.write('220 test.local ESMTP\r\n');
      sock.on('data', (chunk) => {
        const line = chunk.toString('utf8');
        seen.push(line.trim());
        if (line.startsWith('EHLO')) sock.write('250-test.local\r\n250 AUTH=PLAIN\r\n');
        else if (line.startsWith('AUTH PLAIN')) sock.write('235 ok\r\n');
        else if (line.startsWith('MAIL')) sock.write('250 ok\r\n');
        else if (line.startsWith('RCPT')) sock.write('250 ok\r\n');
        else if (line.startsWith('DATA')) sock.write('354 go\r\n');
        else if (line.includes('\r\n.\r\n')) sock.write('250 queued\r\n');
        else if (line.startsWith('QUIT')) sock.write('221 bye\r\n');
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as import('node:net').AddressInfo).port;
    const tp = createTransport({ host: '127.0.0.1', port, secure: false, requireTLS: false, auth: { user: 'u', pass: 'p' } });
    try {
      const res = await tp.sendMail({ from: 'a@b.test', to: 'c@d.test', subject: 'hello', text: '.dotline' });
      expect(res.response).toContain('250 queued');
      expect(seen.some((cmd) => cmd.startsWith('AUTH PLAIN '))).toBe(true);
      await expect(tp.sendMail({ from: 'a@b.test', to: 'c@d.test', subject: 'bad\x00subj', text: 'x' })).rejects.toMatchObject({
        code: 'EENVELOPE',
      });
    } finally {
      tp.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }

    const badSrv = net.createServer((sock) => {
      sock.write('220BADGREETING\r\n');
    });
    await new Promise<void>((resolve) => badSrv.listen(0, '127.0.0.1', resolve));
    const badPort = (badSrv.address() as import('node:net').AddressInfo).port;
    const badTp = createTransport({ host: '127.0.0.1', port: badPort, secure: false, requireTLS: false });
    try {
      await expect(badTp.sendMail({ from: 'a@b.test', to: 'c@d.test', subject: 'hi', text: 'body' })).rejects.toMatchObject({
        code: 'EPROTOCOL',
      });
    } finally {
      badTp.close();
      await new Promise<void>((resolve) => badSrv.close(() => resolve()));
    }
  });

  it('omits TLS SNI servername when connecting to an IP literal per RFC 6066', async () => {
    const net = await import('node:net');
    const { createTransport } = await vi.importActual<typeof import('../src/lib/auth/smtp-transport')>('../src/lib/auth/smtp-transport');

    const clientHelloChunks: Buffer[] = [];
    const srv = net.createServer((sock) => {
      sock.once('data', (chunk) => {
        clientHelloChunks.push(chunk);
        sock.destroy();
      });
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = (srv.address() as import('node:net').AddressInfo).port;
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(w.message);
    process.on('warning', onWarning);

    const tp = createTransport({ host: '127.0.0.1', port, secure: true, tls: { rejectUnauthorized: false } });
    try {
      await expect(tp.sendMail({ from: 'a@b.test', to: 'c@d.test', subject: 'hi', text: 'body' })).rejects.toThrow();
      const clientHello = Buffer.concat(clientHelloChunks);
      expect(clientHello.length).toBeGreaterThan(0);
      expect(clientHello.includes(Buffer.from('127.0.0.1'))).toBe(false);
      expect(warnings.filter((msg) => /RFC 6066|ServerName/i.test(msg))).toEqual([]);
    } finally {
      process.off('warning', onWarning);
      tp.close();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('verifies STARTTLS server certificates against the IP literal host instead of defaulting to localhost', async () => {
    const cp = await import('node:child_process');
    const fs = await import('node:fs');
    const net = await import('node:net');
    const os = await import('node:os');
    const path = await import('node:path');
    const tls = await import('node:tls');
    const { createTransport } = await vi.importActual<typeof import('../src/lib/auth/smtp-transport')>('../src/lib/auth/smtp-transport');

    const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smtp-starttls-'));
    const makeCert = (name: string, san: string): { key: Buffer; cert: Buffer } => {
      const keyPath = path.join(certDir, `${name}.key`);
      const certPath = path.join(certDir, `${name}.crt`);
      cp.execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-subj', '/CN=test', '-addext', `subjectAltName=${san}`,
      ], { stdio: 'pipe' });
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    };

    const startStartTlsServer = async (pair: { key: Buffer; cert: Buffer }) => {
      const srv = net.createServer((raw) => {
        raw.write('220 127.0.0.1 ESMTP\r\n');
        let plainBuf = '';
        const onPlain = (chunk: Buffer) => {
          plainBuf += chunk.toString('latin1');
          while (plainBuf.includes('\r\n')) {
            const idx = plainBuf.indexOf('\r\n');
            const cmd = plainBuf.slice(0, idx);
            plainBuf = plainBuf.slice(idx + 2);
            if (cmd.startsWith('EHLO')) {
              raw.write('250-127.0.0.1\r\n250 STARTTLS\r\n');
            } else if (cmd === 'STARTTLS') {
              raw.off('data', onPlain);
              raw.write('220 Ready to start TLS\r\n');
              const tlsSock = new tls.TLSSocket(raw, { isServer: true, key: pair.key, cert: pair.cert });
              tlsSock.on('error', () => undefined);
              let tlsBuf = '';
              let inData = false;
              tlsSock.on('data', (tlsChunk: Buffer) => {
                tlsBuf += tlsChunk.toString('latin1');
                if (inData) {
                  const end = tlsBuf.indexOf('\r\n.\r\n');
                  if (end >= 0) {
                    tlsBuf = tlsBuf.slice(end + 5);
                    inData = false;
                    tlsSock.write('250 2.0.0 Ok: queued\r\n');
                  }
                  return;
                }
                while (!inData && tlsBuf.includes('\r\n')) {
                  const cr = tlsBuf.indexOf('\r\n');
                  const line = tlsBuf.slice(0, cr);
                  tlsBuf = tlsBuf.slice(cr + 2);
                  if (line.startsWith('EHLO')) tlsSock.write('250-127.0.0.1\r\n250 SIZE 1048576\r\n');
                  else if (line.startsWith('MAIL FROM:')) tlsSock.write('250 2.1.0 Ok\r\n');
                  else if (line.startsWith('RCPT TO:')) tlsSock.write('250 2.1.5 Ok\r\n');
                  else if (line === 'DATA') {
                    inData = true;
                    tlsSock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
                  } else if (line === 'QUIT') {
                    tlsSock.write('221 2.0.0 Bye\r\n');
                    tlsSock.end();
                  }
                }
              });
              return;
            }
          }
        };
        raw.on('data', onPlain);
      });
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
      const port = (srv.address() as import('node:net').AddressInfo).port;
      return { srv, port };
    };

    const ipCert = makeCert('ip', 'IP:127.0.0.1');
    const localhostCert = makeCert('localhost', 'DNS:localhost');
    const ipSrv = await startStartTlsServer(ipCert);
    const localhostSrv = await startStartTlsServer(localhostCert);

    const tpIp = createTransport({
      host: '127.0.0.1',
      port: ipSrv.port,
      secure: false,
      requireTLS: true,
      tls: { rejectUnauthorized: true, ca: ipCert.cert },
    });
    const tpMismatch = createTransport({
      host: '127.0.0.1',
      port: localhostSrv.port,
      secure: false,
      requireTLS: true,
      tls: { rejectUnauthorized: true, ca: localhostCert.cert },
    });

    try {
      const sent = await tpIp.sendMail({ from: 'a@b.test', to: 'c@d.test', subject: 'starttls-ip', text: 'hello' });
      expect(sent.response).toContain('queued');

      await expect(
        tpMismatch.sendMail({ from: 'a@b.test', to: 'c@d.test', subject: 'starttls-mismatch', text: 'hello' })
      ).rejects.toMatchObject({ code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
    } finally {
      tpIp.close();
      tpMismatch.close();
      await Promise.all([
        new Promise<void>((resolve) => ipSrv.srv.close(() => resolve())),
        new Promise<void>((resolve) => localhostSrv.srv.close(() => resolve())),
      ]);
      fs.rmSync(certDir, { recursive: true, force: true });
    }
  });
});
