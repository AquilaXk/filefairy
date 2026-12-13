import { describe, it, expect } from 'vitest';
import { convertData } from '@/lib/conversions/data';
import { convertDocument } from '@/lib/conversions/document';
import { documentToHtml } from '@/lib/conversions/document-model/html';
import { documentToMarkdown } from '@/lib/conversions/document-model/markdown';
import { documentToText } from '@/lib/conversions/document-model/text';
import type { DocumentModel } from '@/lib/conversions/document-model/model';
import { convertXlsxSource } from '@/lib/conversions/office/xlsx-convert';
import { writeXlsx } from '@/lib/conversions/xlsx-writer';
import { extractPdfTextLayerPages } from '@/lib/conversions/pdf-text-geometry';

function sampleTableModel(): DocumentModel {
  return {
    pageWidthPt: 595.28,
    pageHeightPt: 841.89,
    margins: { top: 50, right: 50, bottom: 50, left: 50 },
    bodySize: 11,
    bodyFont: 'sans',
    headingSizes: [18, 15, 13],
    pageCount: 1,
    images: [],
    sections: [
      {
        columns: 1,
        blocks: [
          {
            type: 'table',
            bordered: true,
            columnWidths: [120, 120],
            rows: [
              [
                { header: true, colSpan: 1, rowSpan: 1, continuation: false, paragraphs: [], blocks: [{ type: 'paragraph', align: 'left', rtl: false, runs: [{ text: 'Name', bold: false, italic: false, monospace: false }] }] },
                { header: true, colSpan: 1, rowSpan: 1, continuation: false, paragraphs: [], blocks: [{ type: 'paragraph', align: 'left', rtl: false, runs: [{ text: 'Role', bold: false, italic: false, monospace: false }] }] },
              ],
              [
                { header: false, colSpan: 1, rowSpan: 1, continuation: false, paragraphs: [], blocks: [{ type: 'paragraph', align: 'left', rtl: false, runs: [{ text: 'Alice', bold: false, italic: false, monospace: false }] }] },
                { header: false, colSpan: 1, rowSpan: 1, continuation: false, paragraphs: [], blocks: [{ type: 'paragraph', align: 'left', rtl: false, runs: [{ text: 'Engineer', bold: false, italic: false, monospace: false }] }] },
              ],
            ],
          },
        ],
      },
    ],
  };
}

async function firstTextX(pdfBuffer: Buffer): Promise<number> {
  const pages = await extractPdfTextLayerPages(pdfBuffer, new Set([1]));
  const page = pages.get(1);
  expect(page).toBeDefined();
  const words = (page!.lineBlocks ?? []).flatMap((lb) => lb.words);
  expect(words.length).toBeGreaterThan(0);
  return Math.min(...words.map((w) => w.bbox.x));
}

describe('Wired schema options: preserveTables, hasHeaders, margin', () => {
  describe('preserveTables', () => {
    it('changes CSV -> HTML output between table markup and flattened paragraphs', async () => {
      const csv = Buffer.from('Name,Role\nAlice,Engineer\nBob,Designer\n', 'utf-8');
      const kept = await convertData(csv, 'csv', 'html', { preserveTables: true }, 'team.csv');
      const flattened = await convertData(csv, 'csv', 'html', { preserveTables: false }, 'team.csv');

      const keptHtml = kept.buffer.toString('utf-8');
      const flatHtml = flattened.buffer.toString('utf-8');

      expect((keptHtml.match(/<table\b/g) ?? []).length).toBe(1);
      expect((keptHtml.match(/<td\b/g) ?? []).length).toBe(4);
      expect((flatHtml.match(/<table\b/g) ?? []).length).toBe(0);
      expect((flatHtml.match(/<td\b/g) ?? []).length).toBe(0);
      expect(flatHtml).toMatch(/Alice Engineer/);
      expect(flatHtml).toMatch(/Bob Designer/);
    });

    it('changes DocumentModel Markdown, HTML, and TXT table rendering', () => {
      const model = sampleTableModel();

      const mdKeep = documentToMarkdown(model, { preserveTables: true });
      const mdFlat = documentToMarkdown(model, { preserveTables: false });
      expect(mdKeep.trim()).toBe('| Name | Role |\n| --- | --- |\n| Alice | Engineer |');
      expect(mdFlat.trim()).toBe('Name Role\nAlice Engineer');

      const htmlKeep = documentToHtml(model, 'doc', { preserveTables: true });
      const htmlFlat = documentToHtml(model, 'doc', { preserveTables: false });
      expect((htmlKeep.match(/<table\b/g) ?? []).length).toBe(1);
      expect(htmlKeep).toMatch(/<th>Name<\/th>/);
      expect((htmlFlat.match(/<table\b/g) ?? []).length).toBe(0);
      expect(htmlFlat).toMatch(/<p>Alice Engineer<\/p>/);

      const txtKeep = documentToText(model, { preserveTables: true });
      const txtFlat = documentToText(model, { preserveTables: false });
      expect(txtKeep.trim()).toBe('Name\tRole\nAlice\tEngineer');
      expect(txtFlat.trim()).toBe('Name Role\nAlice Engineer');
    });

    it('changes XLSX -> HTML output when preserveTables is false', async () => {
      const xlsx = await writeXlsx([['Name', 'Role'], ['Alice', 'Engineer']], 'verbatim');
      const kept = await convertXlsxSource(xlsx, 'html', { preserveTables: true }, 'sheet');
      const flat = await convertXlsxSource(xlsx, 'html', { preserveTables: false }, 'sheet');

      const keptHtml = kept.buffer.toString('utf-8');
      const flatHtml = flat.buffer.toString('utf-8');
      expect((keptHtml.match(/<table\b/g) ?? []).length).toBe(1);
      expect((flatHtml.match(/<table\b/g) ?? []).length).toBe(0);
      expect(flatHtml).toMatch(/<p>Alice Engineer<\/p>/);
    });
  });

  describe('hasHeaders', () => {
    it('changes CSV -> JSON so first row becomes data instead of column names when false', async () => {
      const csv = Buffer.from('Alice,30\nBob,25\n', 'utf-8');
      const withHeaders = await convertData(csv, 'csv', 'json', { hasHeaders: true }, 'people.csv');
      const withoutHeaders = await convertData(csv, 'csv', 'json', { hasHeaders: false }, 'people.csv');

      const parsedWith = JSON.parse(withHeaders.buffer.toString('utf-8'));
      const parsedWithout = JSON.parse(withoutHeaders.buffer.toString('utf-8'));

      expect(parsedWith).toEqual([{ Alice: 'Bob', '30': '25' }]);
      expect(parsedWithout).toEqual([
        { column_1: 'Alice', column_2: '30' },
        { column_1: 'Bob', column_2: '25' },
      ]);
    });

    it('changes CSV -> HTML and CSV -> TSV when hasHeaders is false', async () => {
      const csv = Buffer.from('Alice,30\nBob,25\n', 'utf-8');
      const htmlWith = await convertData(csv, 'csv', 'html', { hasHeaders: true }, 'people.csv');
      const htmlWithout = await convertData(csv, 'csv', 'html', { hasHeaders: false }, 'people.csv');

      expect(htmlWith.buffer.toString('utf-8')).toContain('<thead>');
      expect(htmlWithout.buffer.toString('utf-8')).not.toContain('<thead>');
      expect(htmlWithout.buffer.toString('utf-8')).toContain('>Alice</td>');

      const tsvWithout = await convertData(csv, 'csv', 'tsv', { hasHeaders: false, bom: false }, 'people.csv');
      const tsvLines = tsvWithout.buffer.toString('utf-8').trim().split(/\r?\n/);
      expect(tsvLines).toEqual(['Alice\t30', 'Bob\t25']);
    });

    it('changes XLSX -> JSON when hasHeaders is false', async () => {
      const xlsx = await writeXlsx([['Alice', '30'], ['Bob', '25']], 'verbatim');
      const withHeaders = await convertXlsxSource(xlsx, 'json', { hasHeaders: true }, 'people');
      const withoutHeaders = await convertXlsxSource(xlsx, 'json', { hasHeaders: false }, 'people');

      expect(JSON.parse(withHeaders.buffer.toString('utf-8'))).toEqual([{ Alice: 'Bob', '30': '25' }]);
      expect(JSON.parse(withoutHeaders.buffer.toString('utf-8'))).toEqual([
        { column_1: 'Alice', column_2: '30' },
        { column_1: 'Bob', column_2: '25' },
      ]);
    });

    it('rejects non-boolean hasHeaders with UnsupportedOptionError', async () => {
      const csv = Buffer.from('a,b\n1,2\n', 'utf-8');
      await expect(
        convertData(csv, 'csv', 'json', { hasHeaders: 'yes' as unknown as boolean }, 'bad.csv')
      ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/hasHeaders/i) });
    });
  });

  describe('margin', () => {
    it('changes text X-coordinates in TXT -> PDF between narrow, normal, and wide', async () => {
      const txt = Buffer.from('Margin positioning verification line.\n', 'utf-8');
      const narrow = await convertDocument(txt, 'txt', 'pdf', { margin: 'narrow' }, 'note.txt');
      const normal = await convertDocument(txt, 'txt', 'pdf', { margin: 'normal' }, 'note.txt');
      const wide = await convertDocument(txt, 'txt', 'pdf', { margin: 'wide' }, 'note.txt');

      const xNarrow = await firstTextX(narrow.buffer);
      const xNormal = await firstTextX(normal.buffer);
      const xWide = await firstTextX(wide.buffer);

      expect(xNarrow).toBeLessThan(xNormal - 10);
      expect(xNormal).toBeLessThan(xWide - 20);
      expect(Math.round(xNarrow)).toBe(28);
      expect(Math.round(xNormal)).toBe(50);
      expect(Math.round(xWide)).toBe(90);
    }, 20_000);

    it('changes text X-coordinates in HTML -> PDF and CSV -> PDF between narrow and wide', async () => {
      const html = Buffer.from('<html><body><p>Margin check paragraph.</p></body></html>', 'utf-8');
      const htmlNarrow = await convertDocument(html, 'html', 'pdf', { margin: 'narrow' }, 'page.html');
      const htmlWide = await convertDocument(html, 'html', 'pdf', { margin: 'wide' }, 'page.html');
      expect(await firstTextX(htmlNarrow.buffer)).toBeLessThan((await firstTextX(htmlWide.buffer)) - 40);

      const csv = Buffer.from('Name,Role\nAlice,Engineer\n', 'utf-8');
      const csvNarrow = await convertData(csv, 'csv', 'pdf', { margin: 'narrow' }, 'table.csv');
      const csvWide = await convertData(csv, 'csv', 'pdf', { margin: 'wide' }, 'table.csv');
      expect(await firstTextX(csvNarrow.buffer)).toBeLessThan((await firstTextX(csvWide.buffer)) - 30);
    }, 20_000);

    it('rejects invalid margin presets with UnsupportedOptionError', async () => {
      const txt = Buffer.from('Hello\n', 'utf-8');
      await expect(
        convertDocument(txt, 'txt', 'pdf', { margin: 'huge' as unknown as 'normal' }, 'bad.txt')
      ).rejects.toMatchObject({ name: 'UnsupportedOptionError', message: expect.stringMatching(/margin/i) });
    });
  });
});
