import crypto from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';

/**
 * Clean-room RFC 5321 / RFC 5322 SMTP transport over Node's built-in `net`, `tls`, and `dns` modules.
 * Supports implicit TLS (port 465) and mandatory STARTTLS upgrade (port 587), AUTH PLAIN / LOGIN,
 * strict CRLF header-injection rejection, dot-stuffed UTF-8 MIME framing, and bounded stage timeouts.
 */

export interface SmtpTransportOptions {
  host: string;
  port: number;
  secure?: boolean;
  requireTLS?: boolean;
  auth?: { user: string; pass: string };
  tls?: { minVersion?: tls.SecureVersion; rejectUnauthorized?: boolean; ca?: string | Buffer | ReadonlyArray<string | Buffer> };
  connectionTimeout?: number;
  greetingTimeout?: number;
  socketTimeout?: number;
  dnsTimeout?: number;
  disableFileAccess?: boolean;
  disableUrlAccess?: boolean;
}

export interface SmtpMailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
}

export interface SmtpSendResult {
  messageId: string;
  response: string;
}

export interface SmtpTransport {
  sendMail(message: SmtpMailMessage): Promise<SmtpSendResult>;
  close(): void;
}

const DEFAULT_CONNECTION_TIMEOUT_MS = 5_000;
const DEFAULT_GREETING_TIMEOUT_MS = 5_000;
const DEFAULT_SOCKET_TIMEOUT_MS = 8_000;
const DEFAULT_DNS_TIMEOUT_MS = 4_000;
const MAX_REPLY_BYTES = 64 * 1024;
const HEADER_UNSAFE_CTRL = /[\x00-\x1f\x7f]/;

function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function extractEnvelopeAddress(headerAddr: string): string {
  if (HEADER_UNSAFE_CTRL.test(headerAddr)) {
    throw codedError('EENVELOPE', 'Address contains illegal control character');
  }
  const angleMatch = /<([^<>]+)>/.exec(headerAddr);
  const addr = (angleMatch ? angleMatch[1] : headerAddr).trim();
  if (!addr || /\s/.test(addr) || !addr.includes('@')) {
    throw codedError('EENVELOPE', 'Invalid envelope address');
  }
  return addr;
}

/**
 * Maximum UTF-8 octets per RFC 2047 Base64 encoded-word: 30 bytes encode to 40 Base64 characters, making each
 * `=?UTF-8?B?...?=` word at most 52 characters (under the 75-character cap of RFC 2047 §2 and fitting on a
 * 76-character line even after longer header field names).
 */
const MAX_ENCODED_WORD_UTF8_BYTES = 30;
/** RFC 5322 §2.1.1: lines stay within 76 characters (under the 78-character SHOULD limit). */
const HEADER_LINE_LENGTH = 76;

function isRfc5322Wsp(code: number): boolean {
  return code === 0x20 || code === 0x09;
}

/**
 * Encodes `text` as space-separated RFC 2047 §2 UTF-8 Base64 encoded-words without splitting any Unicode scalar
 * value across word boundaries. Printable ASCII text is returned unchanged.
 */
export function encodeHeaderWords(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf-8');
    if (chunkBytes > 0 && chunkBytes + chBytes > MAX_ENCODED_WORD_UTF8_BYTES) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf-8').toString('base64')}?=`);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += ch;
    chunkBytes += chBytes;
  }
  if (chunk.length > 0) {
    words.push(`=?UTF-8?B?${Buffer.from(chunk, 'utf-8').toString('base64')}?=`);
  }
  return words.join(' ');
}

/** Folds a header line before whitespace (`SP` or `HTAB`) within 76 characters per RFC 5322 §2.2.3. */
export function headerLine(name: string, value: string): string {
  let remaining = `${name}: ${value}`;
  if (remaining.length <= HEADER_LINE_LENGTH) return remaining;
  const lines: string[] = [];
  let isFirst = true;
  while (remaining.length > HEADER_LINE_LENGTH) {
    let minBreak = 1;
    if (!isFirst) {
      while (minBreak < remaining.length && isRfc5322Wsp(remaining.charCodeAt(minBreak))) {
        minBreak += 1;
      }
    }
    let breakAt = -1;
    for (let i = HEADER_LINE_LENGTH; i >= minBreak; i -= 1) {
      if (isRfc5322Wsp(remaining.charCodeAt(i))) {
        while (i > minBreak && isRfc5322Wsp(remaining.charCodeAt(i - 1))) {
          i -= 1;
        }
        breakAt = i;
        break;
      }
    }
    if (breakAt < minBreak) {
      for (let i = HEADER_LINE_LENGTH + 1; i < remaining.length; i += 1) {
        if (isRfc5322Wsp(remaining.charCodeAt(i))) {
          breakAt = i;
          break;
        }
      }
      if (breakAt < minBreak) break;
    }
    lines.push(remaining.slice(0, breakAt));
    remaining = remaining.slice(breakAt);
    isFirst = false;
  }
  lines.push(remaining);
  return lines.join('\r\n');
}

function encodeHeaderSubject(subject: string): string {
  if (HEADER_UNSAFE_CTRL.test(subject)) {
    throw codedError('EENVELOPE', 'Subject contains illegal control character');
  }
  return encodeHeaderWords(subject);
}

/**
 * The From header of `MAIL_FROM`: a display name outside printable ASCII (`이지컨버트 <noreply@example.com>`) becomes encoded words
 * (RFC 2047 section 5, rule 3), with its surrounding quotes removed; an ASCII name and a bare address are written as given.
 */
export function formatFromHeader(from: string): string {
  const angle = from.lastIndexOf('<');
  if (angle <= 0) return from;
  let name = from.slice(0, angle).trim();
  if (/^[\x20-\x7e]*$/.test(name)) return from;
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, '$1');
  return `${encodeHeaderWords(name)} ${from.slice(angle).trim()}`;
}

function wrapBase64Lines(b64: string): string {
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

function buildMimePayload(message: SmtpMailMessage, domain: string): { messageId: string; data: string } {
  if (HEADER_UNSAFE_CTRL.test(message.from) || HEADER_UNSAFE_CTRL.test(message.to)) {
    throw codedError('EENVELOPE', 'Header contains illegal control character');
  }
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const normalizedBody = message.text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, '\r\n');
  const encodedBody = wrapBase64Lines(Buffer.from(normalizedBody, 'utf-8').toString('base64'));
  const headers = [
    headerLine('From', formatFromHeader(message.from)),
    `To: ${message.to}`,
    headerLine('Subject', encodeHeaderSubject(message.subject)),
    `Date: ${new Date().toUTCString().replace(/GMT$/, '+0000')}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
  ].join('\r\n');

  // RFC 5321 §4.5.2 dot-stuffing on lines starting with '.'
  const raw = `${headers}\r\n\r\n${encodedBody}`;
  const stuffed = raw.replace(/(^|\r\n)\./g, '$1..');
  return { messageId, data: `${stuffed}\r\n.\r\n` };
}

function stripHostBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function lookupHost(host: string, timeoutMs: number): Promise<{ address: string; family: number }> {
  const bare = stripHostBrackets(host);
  const ipVersion = net.isIP(bare);
  if (ipVersion !== 0) {
    return Promise.resolve({ address: bare, family: ipVersion });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(codedError('EDNS', 'DNS lookup timed out'));
    }, timeoutMs);
    dns.lookup(bare, { verbatim: true }, (err, address, family) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ address, family });
    });
  });
}

interface SmtpReply {
  code: number;
  lines: string[];
}

interface PendingReply {
  lines: string[];
  totalBytes: number;
  timer: NodeJS.Timeout;
  resolve: (reply: SmtpReply) => void;
  reject: (err: Error) => void;
}

class SmtpConnection {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private closed = false;
  private fatalError: Error | null = null;
  private pending: PendingReply | null = null;
  private readonly socketTimeoutMs: number;

  private readonly onData = (chunk: Buffer | string): void => {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('latin1');
    if (this.buffer.length > MAX_REPLY_BYTES) {
      this.failConnection(codedError('EPROTOCOL', 'SMTP reply exceeds size limit'));
      return;
    }
    this.drainPending();
  };

  private readonly onError = (err: Error): void => {
    this.failConnection(err);
  };

  private readonly onClose = (): void => {
    this.closed = true;
    this.settlePending(this.fatalError ?? codedError('ECONNRESET', 'SMTP socket closed unexpectedly'));
  };

  constructor(socket: net.Socket | tls.TLSSocket, socketTimeoutMs: number) {
    this.socket = socket;
    this.socketTimeoutMs = socketTimeoutMs;
    this.attachSocket(socket);
  }

  private attachSocket(socket: net.Socket | tls.TLSSocket): void {
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
    socket.resume();
  }

  private detachSocket(socket: net.Socket | tls.TLSSocket): void {
    socket.off('data', this.onData);
    socket.off('error', this.onError);
    socket.off('close', this.onClose);
  }

  private failConnection(err: Error): void {
    if (!this.fatalError) this.fatalError = err;
    this.closed = true;
    this.settlePending(err);
  }

  private settlePending(err: Error | null, reply?: SmtpReply): void {
    const waiter = this.pending;
    if (!waiter) return;
    this.pending = null;
    clearTimeout(waiter.timer);
    if (err) waiter.reject(err);
    else waiter.resolve(reply!);
  }

  private drainPending(): void {
    const waiter = this.pending;
    if (!waiter) return;
    while (true) {
      const nl = this.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (line.length < 3 || !/^\d{3}$/.test(line.slice(0, 3)) || (line.length > 3 && line[3] !== ' ' && line[3] !== '-')) {
        this.failConnection(codedError('EPROTOCOL', 'Malformed SMTP reply'));
        return;
      }
      waiter.totalBytes += line.length + 2;
      if (waiter.totalBytes > MAX_REPLY_BYTES) {
        this.failConnection(codedError('EPROTOCOL', 'SMTP reply exceeds size limit'));
        return;
      }
      waiter.lines.push(line);
      if (line[3] !== '-') {
        this.settlePending(null, { code: Number.parseInt(line.slice(0, 3), 10), lines: waiter.lines });
        return;
      }
    }
  }

  destroy(): void {
    this.closed = true;
    this.settlePending(codedError('ECONNECTION', 'SMTP connection closed'));
    this.detachSocket(this.socket);
    this.socket.on('error', () => undefined);
    this.socket.destroy();
  }

  private waitReply(timeoutMs: number): Promise<SmtpReply> {
    return new Promise<SmtpReply>((resolve, reject) => {
      if (this.fatalError) {
        reject(this.fatalError);
        return;
      }
      if (this.closed) {
        reject(codedError('ECONNRESET', 'SMTP socket closed unexpectedly'));
        return;
      }
      const timer = setTimeout(() => {
        this.settlePending(codedError('ETIMEDOUT', 'SMTP response timed out'));
      }, timeoutMs);
      this.pending = { lines: [], totalBytes: 0, timer, resolve, reject };
      this.drainPending();
    });
  }

  readGreeting(greetingTimeoutMs: number): Promise<SmtpReply> {
    return this.waitReply(greetingTimeoutMs);
  }

  async command(cmd: string, expectedCodes: readonly number[], errCode = 'EPROTOCOL'): Promise<SmtpReply> {
    if (this.fatalError) throw this.fatalError;
    if (this.closed) throw codedError('ECONNECTION', 'SMTP connection closed');
    await new Promise<void>((resolve, reject) => {
      this.socket.write(`${cmd}\r\n`, 'utf-8', (err) => (err ? reject(err) : resolve()));
    });
    const reply = await this.waitReply(this.socketTimeoutMs);
    if (!expectedCodes.includes(reply.code)) {
      throw codedError(errCode, `Unexpected SMTP reply ${reply.code}`);
    }
    return reply;
  }

  async writeData(payload: string): Promise<SmtpReply> {
    if (this.fatalError) throw this.fatalError;
    if (this.closed) throw codedError('ECONNECTION', 'SMTP connection closed');
    await new Promise<void>((resolve, reject) => {
      this.socket.write(payload, 'utf-8', (err) => (err ? reject(err) : resolve()));
    });
    const reply = await this.waitReply(this.socketTimeoutMs);
    if (reply.code !== 250) {
      throw codedError('EPROTOCOL', `Unexpected SMTP DATA reply ${reply.code}`);
    }
    return reply;
  }

  async upgradeStartTls(host: string, tlsOpts: SmtpTransportOptions['tls'], timeoutMs: number): Promise<void> {
    const rawSocket = this.socket;
    this.detachSocket(rawSocket);
    // Discard any unencrypted pipelined bytes per RFC 3207 before TLS handshake.
    this.buffer = '';
    const bareHost = stripHostBrackets(host);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let tlsSocket: tls.TLSSocket | undefined;
      const cleanupHandshakeListeners = (): void => {
        if (!tlsSocket) return;
        tlsSocket.off('error', onTlsError);
        tlsSocket.off('close', onTlsClose);
      };
      const failHandshake = (err: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupHandshakeListeners();
        tlsSocket?.destroy();
        reject(err);
      };
      const onTlsError = (err: Error): void => failHandshake(err);
      const onTlsClose = (): void => failHandshake(codedError('ECONNRESET', 'STARTTLS socket closed unexpectedly'));
      const timer = setTimeout(() => failHandshake(codedError('ETIMEDOUT', 'STARTTLS handshake timed out')), timeoutMs);

      try {
        tlsSocket = tls.connect(
          {
            socket: rawSocket,
            host: bareHost,
            ...buildTlsBaseOptions(host, tlsOpts),
          },
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            cleanupHandshakeListeners();
            this.attachSocket(tlsSocket!);
            resolve();
          }
        );
        this.socket = tlsSocket;
        tlsSocket.once('error', onTlsError);
        tlsSocket.once('close', onTlsClose);
      } catch (err) {
        failHandshake(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

function tlsServername(host: string): string | undefined {
  const bare = stripHostBrackets(host);
  // RFC 6066 §3 forbids IP address literals in the TLS SNI host_name extension.
  return net.isIP(bare) !== 0 ? undefined : bare;
}

function normalizeTlsCa(
  ca: NonNullable<SmtpTransportOptions['tls']>['ca']
): string | Buffer | Array<string | Buffer> | undefined {
  if (ca === undefined) return undefined;
  if (typeof ca === 'string' || Buffer.isBuffer(ca)) return ca;
  return [...ca];
}

function buildTlsBaseOptions(host: string, tlsOpts: SmtpTransportOptions['tls']): tls.ConnectionOptions {
  const ca = normalizeTlsCa(tlsOpts?.ca);
  return {
    servername: tlsServername(host),
    minVersion: tlsOpts?.minVersion ?? 'TLSv1.2',
    rejectUnauthorized: tlsOpts?.rejectUnauthorized ?? true,
    ...(ca !== undefined ? { ca } : {}),
  };
}

function openSocket(
  address: string,
  family: number,
  options: SmtpTransportOptions,
  timeoutMs: number
): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sock: net.Socket | tls.TLSSocket | undefined;
    const done = (err: Error | null, socket?: net.Socket | tls.TLSSocket): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(socket!);
    };
    const timer = setTimeout(() => {
      sock?.destroy();
      done(codedError('ETIMEDOUT', 'SMTP connection timed out'));
    }, timeoutMs);

    try {
      const onConnect = () => {
        sock!.pause();
        done(null, sock);
      };
      sock = options.secure
        ? tls.connect({ host: address, port: options.port, ...buildTlsBaseOptions(options.host, options.tls) }, onConnect)
        : net.connect({ host: address, port: options.port, family }, onConnect);
      sock.once('error', (err) => done(err));
    } catch (err) {
      done(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function parseCapabilities(ehloLines: readonly string[]): Set<string> {
  const caps = new Set<string>();
  for (let i = 1; i < ehloLines.length; i += 1) {
    const body = ehloLines[i].slice(4).trim().toUpperCase().replace(/^AUTH=/, 'AUTH ');
    for (const token of body.split(/\s+/)) {
      if (token) caps.add(token);
    }
  }
  return caps;
}

async function authenticate(conn: SmtpConnection, auth: { user: string; pass: string }, caps: Set<string>): Promise<void> {
  if (caps.has('PLAIN')) {
    const token = Buffer.from(`\u0000${auth.user}\u0000${auth.pass}`, 'utf-8').toString('base64');
    await conn.command(`AUTH PLAIN ${token}`, [235], 'EAUTH');
    return;
  }
  await conn.command('AUTH LOGIN', [334], 'EAUTH');
  await conn.command(Buffer.from(auth.user, 'utf-8').toString('base64'), [334], 'EAUTH');
  await conn.command(Buffer.from(auth.pass, 'utf-8').toString('base64'), [235], 'EAUTH');
}

export function createTransport(options: SmtpTransportOptions): SmtpTransport {
  const activeConnections = new Set<SmtpConnection>();
  const connTimeout = options.connectionTimeout ?? DEFAULT_CONNECTION_TIMEOUT_MS;
  const greetTimeout = options.greetingTimeout ?? DEFAULT_GREETING_TIMEOUT_MS;
  const sockTimeout = options.socketTimeout ?? DEFAULT_SOCKET_TIMEOUT_MS;
  const dnsTimeout = options.dnsTimeout ?? DEFAULT_DNS_TIMEOUT_MS;
  const ehloHost = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';

  return {
    async sendMail(message: SmtpMailMessage): Promise<SmtpSendResult> {
      const fromAddr = extractEnvelopeAddress(message.from);
      const toAddr = extractEnvelopeAddress(message.to);
      const domain = fromAddr.slice(fromAddr.indexOf('@') + 1) || ehloHost;
      const mime = buildMimePayload(message, domain);

      const { address, family } = await lookupHost(options.host, dnsTimeout);
      const sock = await openSocket(address, family, options, connTimeout);
      const conn = new SmtpConnection(sock, sockTimeout);
      activeConnections.add(conn);

      try {
        const greeting = await conn.readGreeting(greetTimeout);
        if (greeting.code !== 220) throw codedError('EPROTOCOL', `Unexpected SMTP greeting ${greeting.code}`);

        let ehlo = await conn.command(`EHLO ${ehloHost}`, [250]);
        let caps = parseCapabilities(ehlo.lines);

        if (!options.secure && options.requireTLS) {
          if (!caps.has('STARTTLS')) throw codedError('ETLS', 'SMTP server does not advertise STARTTLS');
          await conn.command('STARTTLS', [220], 'ETLS');
          await conn.upgradeStartTls(options.host, options.tls, connTimeout);
          ehlo = await conn.command(`EHLO ${ehloHost}`, [250]);
          caps = parseCapabilities(ehlo.lines);
        }

        if (options.auth) {
          await authenticate(conn, options.auth, caps);
        }

        await conn.command(`MAIL FROM:<${fromAddr}>`, [250]);
        await conn.command(`RCPT TO:<${toAddr}>`, [250, 251]);
        await conn.command('DATA', [354]);
        const sent = await conn.writeData(mime.data);
        await conn.command('QUIT', [221]).catch(() => undefined);
        return { messageId: mime.messageId, response: sent.lines.join('\n') };
      } finally {
        activeConnections.delete(conn);
        conn.destroy();
      }
    },

    close(): void {
      for (const conn of activeConnections) conn.destroy();
      activeConnections.clear();
    },
  };
}
