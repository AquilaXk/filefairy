import { describe, expect, it } from 'vitest';
import { convertOffice } from '../src/lib/conversions/office';
import { generateHtmlFromDocx, generateMarkdownFromDocx } from '../src/lib/conversions/office/docx-html';
import type { DocxBlockElement, DocxParagraph, DocxTable } from '../src/lib/conversions/office/types';
import { craftDocx } from './helpers/docx-craft';

const XSS_PAYLOAD = `<script>alert("x&y")</script>`;

const DRAWING_SHAPE_XML = `
<w:p>
  <w:r>
    <w:drawing>
      <wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
        <wp:extent cx="2540000" cy="1270000"/>
        <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
            <wps:wsp xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
              <wps:spPr>
                <a:xfrm><a:off x="0" y="0"/><a:ext cx="2540000" cy="1270000"/></a:xfrm>
                <a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>
                <a:solidFill><a:srgbClr val="3366CC"/></a:solidFill>
              </wps:spPr>
              <a:txBody>
                <a:bodyPr/>
                <a:p><a:r><a:t>Shape &lt;script&gt;alert(1)&lt;/script&gt; &amp; "Node"</a:t></a:r></a:p>
              </a:txBody>
            </wps:wsp>
          </a:graphicData>
        </a:graphic>
      </wp:inline>
    </w:drawing>
  </w:r>
</w:p>`;

const DRAWING_CHART_REF_XML = `
<w:p>
  <w:r>
    <w:drawing>
      <wp:inline xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
        <wp:extent cx="4572000" cy="2743200"/>
        <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
            <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="rIdChart1"/>
          </a:graphicData>
        </a:graphic>
      </wp:inline>
    </w:drawing>
  </w:r>
</w:p>`;

const CHART1_XML = `<?xml version="1.0" encoding="UTF-8"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <c:chart>
    <c:title>
      <c:tx>
        <c:rich>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p><a:r><a:t>Q1 &lt;img onerror=alert(1)&gt; Revenue</a:t></a:r></a:p>
        </c:rich>
      </c:tx>
    </c:title>
    <c:plotArea>
      <c:barChart>
        <c:ser>
          <c:tx><c:v>North &amp; South</c:v></c:tx>
          <c:cat>
            <c:strRef>
              <c:strCache>
                <c:pt idx="0"><c:v>Jan &lt;b&gt;</c:v></c:pt>
                <c:pt idx="1"><c:v>Feb</c:v></c:pt>
              </c:strCache>
            </c:strRef>
          </c:cat>
          <c:val>
            <c:numRef>
              <c:numCache>
                <c:pt idx="0"><c:v>42</c:v></c:pt>
                <c:pt idx="1"><c:v>84</c:v></c:pt>
              </c:numCache>
            </c:numRef>
          </c:val>
        </c:ser>
      </c:barChart>
    </c:plotArea>
  </c:chart>
</c:chartSpace>`;

describe('DOCX HTML & Markdown rendering and escaping (`src/lib/conversions/office/docx-html.ts`)', () => {
  it('renders styled runs, headings, bullets, structured tables with spans/borders/nested tables, drawings, and escapes HTML/Markdown', () => {
    const paragraphs: DocxParagraph[] = [
      { text: `Heading ${XSS_PAYLOAD}`, isHeading: true, headingLevel: 3 },
      { text: 'Bullet & item', isBullet: true },
      {
        text: 'Styled fallback',
        alignment: 'center',
        runs: [
          {
            text: `Bold & <tag>`,
            isBold: true,
            isItalic: true,
            isUnderline: true,
            isStrike: true,
            color: '112233',
          },
        ],
      },
    ];

    const nestedTable: DocxTable = {
      rows: [
        ['SubKey', 'SubVal'],
        ['k|1', 'line1\nline2'],
      ],
    };

    const structuredTable: DocxTable = {
      rows: [
        ['Col A | 1', 'Col B'],
        ['Cell\nLine2', 'Val <script>'],
      ],
      tblBorders: {
        top: { style: 'solid', size: 2, color: '#111111' },
        bottom: { style: 'dashed', size: 1, color: '#222222' },
      },
      structuredRows: [
        [
          {
            text: 'Col A | 1',
            isHeader: true,
            colSpan: 2,
            shading: 'DDEEFF',
            borders: {
              top: { style: 'solid', size: 2, color: '#111111' },
              bottom: { style: 'none' },
              left: { style: 'dotted', size: 1, color: '#333333' },
              right: { style: 'double', size: 1, color: '#444444' },
            },
          },
        ],
        [
          {
            text: 'Cell\nLine2',
            rowSpan: 2,
            shading: 'auto',
            nestedTable,
          },
          {
            text: 'MergedSkip',
            rowSpan: 0,
          },
          {
            text: `Val ${XSS_PAYLOAD}`,
            borders: { top: { style: 'none' } },
          },
        ],
      ],
    };

    const elements: DocxBlockElement[] = [
      { type: 'paragraph', paragraph: paragraphs[0] },
      {
        type: 'drawing',
        svg: '<svg viewBox="0 0 100 40"><text>Vector Label</text></svg>',
        shapes: [
          { geomType: 'preset', x: 0, y: 0, width: 100, height: 40, text: 'Diagram Alpha' },
          { geomType: 'preset', x: 0, y: 0, width: 20, height: 20, text: '' },
        ],
      },
      { type: 'paragraph', paragraph: paragraphs[1] },
      { type: 'paragraph', paragraph: paragraphs[2] },
      { type: 'table', table: structuredTable },
    ];

    const html = generateHtmlFromDocx(paragraphs, [structuredTable], `Report ${XSS_PAYLOAD}`, elements);

    expect(html).not.toContain('<script>');
    expect(html).toContain('<title>Report &lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;</title>');
    expect(html).toContain('<h1>Report &lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;</h1>');
    expect(html).toContain('<h3>Heading &lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;</h3>');
    expect(html).toContain('<ul><li>Bullet &amp; item</li></ul>');
    expect(html).toContain(
      '<p style="text-align:center"><span style="color:#112233"><del><u><em><strong>Bold &amp; &lt;tag&gt;</strong></em></u></del></span></p>'
    );
    expect(html).toContain('<div class="vector-drawing" style="margin:1.5rem 0;"><svg viewBox="0 0 100 40"><text>Vector Label</text></svg></div>');
    expect(html).toContain('colspan="2"');
    expect(html).toContain('rowspan="2"');
    expect(html).not.toContain('MergedSkip');
    expect(html).toContain('background-color:#DDEEFF;');
    expect(html).toContain('Cell<br/>Line2<br/><table');
    expect(html).toContain('Val &lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;');

    const md = generateMarkdownFromDocx(paragraphs, [structuredTable], elements);
    expect(md.split('\n\n')).toEqual([
      '### Heading <script>alert("x&y")</script>',
      '> **[Drawing]** Diagram Alpha',
      '- Bullet & item',
      '~~***Bold & <tag>***~~',
      '| Col A \\| 1 | Col B |\n| --- | --- |\n| Cell Line2 | Val <script> |',
    ]);

    // Fallback mode when `elements` is omitted renders paragraphs then plain/structured tables.
    const fallbackHtml = generateHtmlFromDocx([{ text: 'Plain <p>' }], [nestedTable], 'Fallback');
    expect(fallbackHtml).toContain('<p>Plain &lt;p&gt;</p>');
    expect(fallbackHtml).toContain('<th style="background:#F0F2FE;color:#1F2340;padding:8px;text-align:left;">SubKey</th>');
    const fallbackMd = generateMarkdownFromDocx([{ text: 'Plain' }], [nestedTable]);
    expect(fallbackMd).toBe('Plain\n\n| SubKey | SubVal |\n| --- | --- |\n| k\\|1 | line1 line2 |');
  });

  it('converts a DOCX containing DrawingML shapes and an embedded OOXML chart to HTML and Markdown with proper escaping', async () => {
    const docx = await craftDocx({
      body:
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Exec &amp; Summary &lt;script&gt;</w:t></w:r></w:p>' +
        DRAWING_SHAPE_XML +
        DRAWING_CHART_REF_XML +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Metric | Unit</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Value</w:t></w:r></w:p></w:tc></w:tr>' +
        '<w:tr><w:tc><w:p><w:r><w:t>Latency &lt;ms&gt;</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>12</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
      relationships:
        '<Relationship Id="rIdChart1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="charts/chart1.xml"/>',
      parts: {
        'word/charts/chart1.xml': CHART1_XML,
      },
    });

    const htmlResult = await convertOffice(docx, 'docx', 'html', {}, 'board-report.docx');
    const html = htmlResult.buffer.toString('utf8');

    expect(htmlResult.mimeType).toBe('text/html');
    expect(html).toContain('class="vector-drawing"');
    expect(html).toContain('<svg');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toContain('<img onerror=alert(1)>');
    expect(html).toContain('Exec &amp; Summary &lt;script&gt;');
    expect(html).toContain('Shape &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Latency &lt;ms&gt;');
    expect(html).toContain('Q1 &lt;img onerror=alert(1)&gt; Revenue');

    const mdResult = await convertOffice(docx, 'docx', 'md', {}, 'board-report.docx');
    const md = mdResult.buffer.toString('utf8');

    expect(mdResult.mimeType).toBe('text/markdown');
    expect(md).toContain('# Exec & Summary <script>');
    expect(md).toContain('> **[Drawing]** Shape <script>alert(1)</script> & "Node"');
    expect(md).toContain('> **[Drawing]** Q1 <img onerror=alert(1)> Revenue');
    expect(md).toContain('| Metric \\| Unit | Value |');
    expect(md).toContain('| Latency <ms> | 12 |');
  });
});
