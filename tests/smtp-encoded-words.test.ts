import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { encodeHeaderWords, formatFromHeader, headerLine } from '../src/lib/auth/smtp-transport';

/**
 * Non-ASCII Subject and From display names of the SMTP client (src/lib/auth/smtp-transport.ts) are RFC 2047 encoded words of at
 * most 75 characters, folded onto continuation lines, and never split a character. Python's `email.header` decodes them as an
 * independent reader.
 */

function decodedByPython(header: string): string {
  const script = 'import sys,email.header as h;print(str(h.make_header(h.decode_header(sys.stdin.read()))),end="")';
  return execFileSync('python3', ['-I', '-c', script], { input: header, encoding: 'utf8' });
}

const words = (header: string): string[] => header.split(/\s+/).filter((word) => word.startsWith('=?'));

describe('RFC 2047 encoded words of the SMTP headers', () => {
  it('keeps printable ASCII as it is', () => {
    expect(encodeHeaderWords('Verify your email')).toBe('Verify your email');
    expect(formatFromHeader('EasyConvert <noreply@example.com>')).toBe('EasyConvert <noreply@example.com>');
    expect(formatFromHeader('noreply@example.com')).toBe('noreply@example.com');
  });

  it('splits a long Korean subject into words of at most 75 characters that decode back to the text', () => {
    const subject = '이메일 주소를 확인해 주세요: EasyConvert 계정 인증 안내입니다 😀 감사합니다';
    const header = encodeHeaderWords(subject);
    expect(words(header).length).toBeGreaterThan(1);
    for (const word of words(header)) {
      expect(word).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
      expect(word.length).toBeLessThanOrEqual(75);
      // Each word is whole UTF-8 on its own: no character is split across two words.
      expect(Buffer.from(word.slice(10, -2), 'base64').toString('utf-8')).not.toContain('�');
    }
    expect(decodedByPython(header)).toBe(subject);
    // Folded into lines of at most 76 characters, each continuation starting with white space.
    const lines = headerLine('Subject', header).split('\r\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every((line) => line.length <= 76)).toBe(true);
    expect(lines.slice(1).every((line) => line.startsWith(' '))).toBe(true);
    expect(decodedByPython(headerLine('Subject', header).slice('Subject: '.length).replace(/\r\n/g, ''))).toBe(subject);
  });

  it('encodes a non-ASCII display name, quoted or not, and keeps the address', () => {
    const header = formatFromHeader('"이지컨버트 알림" <noreply@example.com>');
    expect(header.endsWith(' <noreply@example.com>')).toBe(true);
    expect(header).not.toContain('"');
    expect(decodedByPython(header)).toBe('이지컨버트 알림 <noreply@example.com>');
    expect(decodedByPython(formatFromHeader('이지컨버트 <noreply@example.com>'))).toBe('이지컨버트 <noreply@example.com>');
  });

  it('never splits 4-byte emoji or multi-byte accented text across chunk boundaries and handles edge lines cleanly', () => {
    // 28 ASCII bytes + 4-byte emoji pushes the emoji cleanly into the next encoded-word without splitting UTF-8.
    const boundary = `${'a'.repeat(28)}😀${'b'.repeat(28)}🚀`;
    const encoded = encodeHeaderWords(boundary);
    for (const word of words(encoded)) {
      expect(word.length).toBeLessThanOrEqual(52);
      expect(Buffer.from(word.slice(10, -2), 'base64').toString('utf-8')).not.toContain('\uFFFD');
    }
    expect(decodedByPython(encoded)).toBe(boundary);

    for (const sample of [
      'Confirme su dirección de correo electrónico para continuar',
      'Bestätigen Sie Ihre E-Mail-Adresse für EasyConvert',
      'Vérifiez votre adresse e-mail pour activer votre compte',
    ]) {
      const folded = headerLine('Subject', encodeHeaderWords(sample));
      const lines = folded.split('\r\n');
      expect(lines.every((line) => line.length <= 76)).toBe(true);
      expect(decodedByPython(folded.slice('Subject: '.length).replace(/\r\n/g, ''))).toBe(sample);
    }

    expect(encodeHeaderWords('')).toBe('');
    const unspaced = 'X'.repeat(120);
    const foldedUnspaced = headerLine('X-Token', unspaced);
    expect(foldedUnspaced).toBe(`X-Token:\r\n ${unspaced}`);
    expect(foldedUnspaced.replace(/\r\n/g, '')).toBe(`X-Token: ${unspaced}`);

    // Consecutive spaces and HTAB fold before the whitespace run with no trailing spaces and lossless unfolding.
    const multiSpace = `${'a'.repeat(65)}   ${'b'.repeat(20)}`;
    const foldedSpaces = headerLine('Subject', multiSpace);
    expect(foldedSpaces).toBe(`Subject: ${'a'.repeat(65)}\r\n   ${'b'.repeat(20)}`);
    expect(foldedSpaces.replace(/\r\n/g, '')).toBe(`Subject: ${multiSpace}`);

    const tabbed = `${'a'.repeat(50)}\t${'b'.repeat(40)}`;
    const foldedTab = headerLine('Subject', tabbed);
    expect(foldedTab).toBe(`Subject: ${'a'.repeat(50)}\r\n\t${'b'.repeat(40)}`);

    // All-whitespace adversarial value terminates cleanly without creating whitespace-only continuation lines.
    const allSpaces = ' '.repeat(100);
    expect(headerLine('Subject', allSpaces)).toBe(`Subject:\r\n ${allSpaces}`);
  });
});
