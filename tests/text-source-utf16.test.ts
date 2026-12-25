import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeTextBuffer, htmlText, markdownText, plainText, sourceText } from '../bench/office-words';
import { scoreOutput } from '../bench/production/quality';
import { wordF1 } from '../bench/text-metrics';
import { convertDocument } from '../src/lib/conversions/document';
import { dispatchConversion } from '../src/lib/conversions/dispatch';
import { extractTextContentForOffice } from '../src/lib/conversions/office';
import { sourceBytesAsText } from '../src/lib/conversions/office/text-source';

/**
 * A text source with a byte order mark that names UTF-16 is text, whatever the target: the binary guard of the text writers
 * (a null byte in the first 4 KiB) used to refuse it, and UTF-16BE text reached only the PDF writer. A source with no reader of its
 * own that merely starts with the same two bytes is still binary and still refused.
 */

const TEXT = 'Hello wörld\r\nline two\r\n';
const BE = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(TEXT, 'utf16le').swap16()]);
const LE = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(TEXT, 'utf16le')]);
const TEXT_SOURCES = ['txt', 'text', 'md', 'log', 'rst', 'man'] as const;

describe('a text source with a UTF-16 byte order mark', () => {
  it.each(TEXT_SOURCES)('is read as text for .%s, in both byte orders', (format) => {
    expect(sourceBytesAsText(BE, format)).toBe(TEXT);
    expect(sourceBytesAsText(LE, format)).toBe(TEXT);
  });

  it('converts to HTML, to plain text and to the office writers', async () => {
    const html = await dispatchConversion(BE, 'txt', 'html', {}, 'note.txt');
    expect(html.buffer.toString('utf8')).toContain('Hello wörld');
    expect(html.buffer.toString('utf8')).not.toContain('\u0000');
    const plain = await dispatchConversion(BE, 'log', 'txt', {}, 'events.log');
    expect(plain.buffer.toString('utf8')).toBe(TEXT);
    expect(await extractTextContentForOffice(BE, 'txt', {}, 'note')).toBe(TEXT);
  });

  it('is refused with the typed answer when the bytes break the encoding it declares', () => {
    const lone = Buffer.from([0xfe, 0xff, 0xd8, 0x00]);
    expect(() => sourceBytesAsText(lone, 'txt')).toThrow(expect.objectContaining({ name: 'InvalidUnicodeTextError' }));
    const oddLe = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]);
    expect(() => sourceBytesAsText(oddLe, 'txt')).toThrow(expect.objectContaining({ name: 'InvalidUnicodeTextError' }));
    const oddBe = Buffer.from([0xfe, 0xff, 0x00, 0x41, 0x00]);
    expect(() => sourceBytesAsText(oddBe, 'txt')).toThrow(expect.objectContaining({ name: 'InvalidUnicodeTextError' }));
  });

  it('decodes UTF-16LE/BE BOM with Korean, CJK, emoji, UTF-8 BOM, and plain UTF-8 across targets', async () => {
    const rich = 'Header Check\r\n한국어 문서 변환 테스트\r\n日本語確認 🚀\r\nCafé naïve résumé\r\n';
    const utf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(rich, 'utf16le')]);
    const utf16Be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(rich, 'utf16le').swap16()]);
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(rich, 'utf8')]);
    const utf8Plain = Buffer.from(rich, 'utf8');

    for (const sample of [utf16Le, utf16Be, utf8Bom, utf8Plain]) {
      expect(sourceBytesAsText(sample, 'txt')).toBe(rich);
      const md = await dispatchConversion(sample, 'txt', 'md', { disableNativeEngine: true }, 'sample.txt');
      expect(md.buffer.toString('utf8')).toBe(rich);
      expect(wordF1(plainText(sample), md.buffer.toString('utf8'))).toBe(1);

      const html = await dispatchConversion(sample, 'txt', 'html', { disableNativeEngine: true }, 'sample.txt');
      const htmlStr = html.buffer.toString('utf8');
      expect(htmlStr).toContain('한국어 문서 변환 테스트');
      expect(htmlStr).toContain('日本語確認 🚀');
      expect(htmlStr).not.toContain('\u0000');
    }

    const hocr =
      '<!DOCTYPE html><html><body><div class="ocr_page" title="bbox 0 0 100 100"><span class="ocr_line" title="bbox 0 0 100 20"><span class="ocrx_word" title="bbox 0 0 50 20; x_wconf 95">한국어</span></span></div></body></html>';
    const hocrUtf16Le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(hocr, 'utf16le')]);
    const hocrTxt = await convertDocument(hocrUtf16Le, 'hocr', 'txt', {}, 'scan.hocr');
    expect(hocrTxt.buffer.toString('utf8')).toContain('한국어');
  });
});

describe('benchmark and production probe BOM decoding', () => {
  const noServer = { server: (): never => { throw new Error('no server needed'); } };
  const dummyTools = { pdfinfo: '', pdftotext: 'pdftotext', ffmpeg: '', ffprobe: '', identify: '', magick: '' };

  it('decodes UTF-16LE/BE/UTF-8 BOM in office-words readers and fails safely on truncated or unpaired UTF-16', async () => {
    const text = 'FileFairy Encoding Check\r\n한국어 문서 변환 테스트\r\n日本語テキスト確認\r\nCafé naïve résumé — 100%\r\n';
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
    const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);

    expect(plainText(le)).toBe(text);
    expect(plainText(be)).toBe(text);
    expect(plainText(utf8Bom)).toBe(text);
    expect(htmlText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<p>한국어 Hello</p>', 'utf16le')])).trim()).toBe('한국어 Hello');
    expect(markdownText(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from('# 제목\n\n본문', 'utf16le').swap16()])).trim()).toContain('제목');

    // Truncated odd-length UTF-16 and lone surrogate must not throw in benchmark scoring.
    const oddLe = Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42]);
    const loneSurrogate = Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]);
    expect(decodeTextBuffer(oddLe)).toBe('A\uFFFD');
    expect(decodeTextBuffer(loneSurrogate)).toBe('\uFFFDA');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utf16-bom-score-'));
    try {
      const txtPath = path.join(dir, 'sample.txt');
      fs.writeFileSync(txtPath, le);
      expect(await sourceText('txt', txtPath, noServer)).toBe(text);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scores div-document-txt-encoding-utf16le-bom txt -> html and txt -> md cleanly without 0.0000 mojibake', async () => {
    const fixturePath = path.join(__dirname, '..', 'bench', 'corpus', 'diversity', 'document', 'txt-encoding-utf16le-bom.txt');
    const sourceBytes = fs.readFileSync(fixturePath);
    const htmlRes = await dispatchConversion(sourceBytes, 'txt', 'html', { disableNativeEngine: true }, 'txt-encoding-utf16le-bom.txt');
    const mdRes = await dispatchConversion(sourceBytes, 'txt', 'md', { disableNativeEngine: true }, 'txt-encoding-utf16le-bom.txt');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'utf16-probe-quality-'));
    try {
      const htmlScore = await scoreOutput(
        { source: 'txt', target: 'html', sourceCategory: 'document', targetCategory: 'document', sourceBytes, outputBytes: htmlRes.buffer, archive: false },
        dummyTools,
        dir
      );
      expect(htmlScore).not.toBeNull();
      expect(htmlScore?.metric).toBe('word-f1');
      // <h1>txt-encoding-utf16le-bom</h1> adds 4 filename tokens to the 20 source tokens -> 2*20/(20+24) = 0.9091.
      expect(htmlScore?.value).toBeGreaterThan(0.9);

      const mdScore = await scoreOutput(
        { source: 'txt', target: 'md', sourceCategory: 'document', targetCategory: 'document', sourceBytes, outputBytes: mdRes.buffer, archive: false },
        dummyTools,
        dir
      );
      expect(mdScore).toEqual({ metric: 'word-f1', value: 1 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a binary source with no reader that starts with the same bytes', () => {
  const body = Buffer.concat([Buffer.from('AT&TFORM'), Buffer.alloc(64), Buffer.from('DJVMDIRM')]);

  it.each([
    ['FE FF', [0xfe, 0xff]],
    ['FF FE', [0xff, 0xfe]],
  ])('is still refused when it starts with %s', (_label, bom) => {
    const bytes = Buffer.concat([Buffer.from(bom), body]);
    expect(() => sourceBytesAsText(bytes, 'djvu')).toThrow(/fail-closed against mojibake/);
    expect(() => sourceBytesAsText(bytes, 'msg')).toThrow(expect.objectContaining({ name: 'LegacyOfficeFormatError' }));
  });
  it.each(['txt', 'md'])('is refused as .%s when its FE FF mark is followed by null code units', (format) => {
    const bytes = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from([0x00, 0x01, 0x00, 0x02]), Buffer.alloc(4096)]);
    expect(() => sourceBytesAsText(bytes, format)).toThrow(/Binary null bytes detected/);
  });
});
