import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import QueueItemRow from '../src/components/workbench/QueueItemRow';
import { executeItemConversion } from '../src/lib/client-converter';
import {
  CONVERSION_WARNINGS_HEADER,
  conversionWarningMessageKey,
  parseConversionWarningsHeader,
} from '../src/lib/api/conversion-warnings';
import { executeServerlessCloudFallback } from '../src/lib/edge/pipelines/fallback-pipeline';
import type { ConversionQueueItem } from '../src/lib/types';
import { renderDom, select, visibleText } from './helpers/rendered-dom';
import type { TestLocale } from './helpers/intl-messages';

/**
 * What the server's `X-Conversion-Warnings` header says reaches the browser result row as a conversion note; a result
 * without the header leaves the row as it was.
 */

const WARNING = 'Left out the image "https://example.com/logo.png": the host could not be resolved.';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function rowOf(item: Partial<ConversionQueueItem>, locale: TestLocale = 'en') {
  const noop = () => undefined;
  const row: ConversionQueueItem = {
    id: 'row-1',
    file: new File([], 'report.html'),
    name: 'report.html',
    size: 2048,
    sourceFormat: 'html',
    targetFormat: 'pdf',
    status: 'completed',
    progress: 100,
    resultUrl: 'blob:result',
    resultSize: 1024,
    options: {},
    ...item,
  };
  return renderDom(
    createElement(QueueItemRow, {
      item: row,
      onSelectTargetFormat: noop,
      onOpenOptions: noop,
      onRemove: noop,
    }),
    locale
  );
}

describe('web conversion warnings', () => {
  it('parses percent-encoded warning lines from the conversion header and bounds the list', () => {
    expect(parseConversionWarningsHeader(`${encodeURIComponent(WARNING)},ok`)).toEqual([WARNING, 'ok']);
    expect(parseConversionWarningsHeader('%E0%A4%A,ok')).toEqual(['ok']);
    expect(parseConversionWarningsHeader(null)).toEqual([]);
  });

  it('reads the header from /api/convert and hands the warnings to the queue callback before onSuccess', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(new Blob(['converted']), {
          status: 200,
          headers: {
            'Content-Type': 'application/pdf',
            [CONVERSION_WARNINGS_HEADER]: encodeURIComponent(WARNING),
          },
        })
      )
    );
    const file = new File(['<html></html>'], 'report.html', { type: 'text/html' });
    const cloud = await executeServerlessCloudFallback(file, 'pdf');
    expect(cloud.warnings).toEqual([WARNING]);

    const item: ConversionQueueItem = {
      id: 'item-1',
      file,
      name: 'report.html',
      size: file.size,
      sourceFormat: 'html',
      targetFormat: 'pdf',
      status: 'ready',
      progress: 0,
      options: { clientEdgeMode: false },
    };
    const onWarnings = vi.fn();
    const onSuccess = vi.fn();
    await executeItemConversion(item, {
      onProgress: vi.fn(),
      onWarnings,
      onSuccess,
      onError: vi.fn(),
    });
    expect(onWarnings).toHaveBeenCalledWith([WARNING]);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onWarnings.mock.invocationCallOrder[0]).toBeLessThan(onSuccess.mock.invocationCallOrder[0]);
  });

  it('does not call onWarnings when the response has no header', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Blob(['converted']), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }))
    );
    const file = new File(['png'], 'photo.png', { type: 'image/png' });
    const item: ConversionQueueItem = {
      id: 'item-2',
      file,
      name: 'photo.png',
      size: file.size,
      sourceFormat: 'png',
      targetFormat: 'jpg',
      status: 'ready',
      progress: 0,
      options: { clientEdgeMode: false },
    };
    const onWarnings = vi.fn();
    const onSuccess = vi.fn();
    await executeItemConversion(item, {
      onProgress: vi.fn(),
      onWarnings,
      onSuccess,
      onError: vi.fn(),
    });
    expect(onWarnings).not.toHaveBeenCalled();
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  const MAPPINGS = [
    {
      name: 'an image whose host could not be resolved',
      line: WARNING,
      key: 'imageLeftOutWarning',
      english: "Some images couldn't be loaded and were left out of the result.",
    },
    {
      name: 'images beyond the reported limit',
      line: 'Left out 3 more external images that could not be loaded.',
      key: 'imageLeftOutWarning',
      english: "Some images couldn't be loaded and were left out of the result.",
    },
    {
      name: 'pictures of a drawing page',
      line: 'Left out the pictures of page 2: none of their formats is drawn.',
      key: 'imageLeftOutWarning',
      english: "Some images couldn't be loaded and were left out of the result.",
    },
    {
      name: 'glyphs without a Unicode mapping',
      line: 'Left out 4 glyphs that no font encoding maps to Unicode (pages 1 and 3).',
      key: 'glyphLeftOutWarning',
      english: 'Some characters were left out of the result.',
    },
    {
      name: 'text outside the tables',
      line: 'Left out the text outside the tables of pages 1 and 2: a workbook of a PDF that has tables holds the tables.',
      key: 'tableTextLeftOutWarning',
      english: 'Some text outside the tables was left out of the result.',
    },
    {
      name: 'a bare page counter',
      line: 'Left out the bare number printed on page 4 as a page counter: a text sheet is named after its page.',
      key: 'contentLeftOutWarning',
      english: 'Some content was left out of the result.',
    },
    {
      name: 'Type 3 font text',
      line: 'Left out the Type 3 font text of page 2 and kept the rest: more of its glyphs have no Unicode mapping than have one.',
      key: 'textLeftOutWarning',
      english: 'Some text was left out of the result.',
    },
    {
      name: 'page text',
      line: 'Left out the text of page 5: more of its glyphs have no Unicode mapping than have one.',
      key: 'textLeftOutWarning',
      english: 'Some text was left out of the result.',
    },
    {
      name: 'page text with annotations kept',
      line: 'Left out the page text of page 6 and kept the text of their annotations: more of its glyphs have no Unicode mapping than have one.',
      key: 'textLeftOutWarning',
      english: 'Some text was left out of the result.',
    },
    {
      name: 'another omission line',
      line: 'Left out references that are not loaded or followed (1): "https://example.com/style.css" (style sheet).',
      key: 'contentLeftOutWarning',
      english: 'Some content was left out of the result.',
    },
    {
      name: 'an unknown engine line',
      line: 'The drawing refers to https://example.com/part.dwg (reference "part"), which is not part of the uploaded file, so it was left out.',
      key: 'contentLeftOutWarning',
      english: 'Some content was left out of the result.',
    },
  ] as const;

  it.each(MAPPINGS)('maps $name to a friendly message and hides the raw server line, URL and host', ({ line, key, english }) => {
    expect(conversionWarningMessageKey(line)).toBe(key);

    const rendered = visibleText(rowOf({ warnings: [line] }));
    expect(rendered).toContain('Conversion notes');
    expect(rendered).toContain(english);
    expect(rendered).not.toContain(line);
    expect(rendered).not.toContain('Left out');
    expect(rendered).not.toContain('example.com');
    expect(rendered).not.toContain('https://');
  });

  it('shows the Korean friendly messages for mapped warnings and never the English server text', () => {
    const notesOf = (line: string) => select(rowOf({ warnings: [line] }, 'ko'), 'li').map(visibleText);
    expect(visibleText(rowOf({ warnings: [WARNING] }, 'ko'))).toContain('변환 참고 사항');
    expect(notesOf(WARNING)).toEqual(['일부 이미지를 불러오지 못해 결과에서 제외했습니다.']);
    expect(notesOf('Left out 2 glyphs that no font encoding maps to Unicode (page 1).')).toEqual(['일부 글자가 결과에서 제외되었습니다.']);
    expect(notesOf('Left out the text outside the tables of page 1: a workbook of a PDF that has tables holds the tables.')).toEqual([
      '표 밖의 일부 텍스트가 결과에서 제외되었습니다.',
    ]);
    expect(notesOf('Left out the text of page 1: more of its glyphs have no Unicode mapping than have one.')).toEqual(['일부 텍스트가 결과에서 제외되었습니다.']);
    expect(notesOf('Left out the bare number printed on page 1 as a page counter: a text sheet is named after its page.')).toEqual([
      '일부 내용이 결과에서 제외되었습니다.',
    ]);

    const image = visibleText(rowOf({ warnings: [WARNING] }, 'ko'));
    expect(image).not.toContain('example.com');
    expect(image).not.toContain('logo.png');
    expect(image).not.toContain('Left out');
  });

  it('shows the conversion notes under a completed row, localising emptyOutput, and leaves a clean row unchanged', () => {
    const withWarnings = visibleText(rowOf({ warnings: [WARNING, 'emptyOutput'] }));
    expect(withWarnings).toContain('Conversion notes');
    expect(withWarnings).toContain("Some images couldn't be loaded and were left out of the result.");
    expect(withWarnings).toContain('The source document is empty, so the output contains no content.');
    expect(withWarnings).not.toContain(WARNING);
    expect(withWarnings).not.toContain('emptyOutput');

    const korean = visibleText(rowOf({ warnings: ['emptyOutput'] }, 'ko'));
    expect(korean).toContain('변환 참고 사항');
    expect(korean).toContain('원본 문서가 비어 있어 결과 파일에도 내용이 없습니다.');

    expect(visibleText(rowOf({}))).not.toContain('Conversion notes');
  });
});
