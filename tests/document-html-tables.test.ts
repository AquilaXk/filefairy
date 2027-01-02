import { describe, expect, it } from 'vitest';
import { wordF1 } from '../bench/text-metrics';
import { convertDocument } from '../src/lib/conversions/document';

const TABLE_HTML = `<!DOCTYPE html>
<html>
<head><title>Telemetry Report</title><style>table { border-collapse: collapse; }</style></head>
<body>
  <nav><a href="/home">Home</a><a href="/about">About</a></nav>
  <svg width="16" height="16"><text>IconLabel</text></svg>
  <noscript>Enable scripts</noscript>
  <script>if (1 < 2) { console.log("hidden"); }</script>
  <h1>Pump &amp; Valve Telemetry &mdash; Station 4</h1>
  <table>
    <thead>
      <tr><th>Metric</th><th>Reading</th><th>Unit</th></tr>
    </thead>
    <tbody>
      <tr><td>Flow</td><td>101.5</td><td>L/s</td></tr>
      <tr><td>Pressure</td><td>4.2</td><td>bar</td></tr>
    </tbody>
  </table>
  <p>Status: nominal &copy; 2027</p>
</body>
</html>`;

const REFERENCE_TEXT = [
  'Pump & Valve Telemetry — Station 4',
  'Metric Reading Unit',
  'Flow 101.5 L/s',
  'Pressure 4.2 bar',
  'Status: nominal © 2027',
].join('\n');

describe('HTML to TXT and MD table fidelity and container stripping (policy 653)', () => {
  it('routes html -> txt through htmlToText with clean table cell separation, entity decoding, and nav/svg/noscript stripping', async () => {
    const res = await convertDocument(Buffer.from(TABLE_HTML, 'utf-8'), 'html', 'txt', {}, 'report.html');
    const txt = res.buffer.toString('utf-8');

    expect(txt).not.toContain('MetricReading');
    expect(txt).not.toContain('Flow101.5');
    expect(txt).not.toContain('101.5L/s');
    expect(txt).not.toContain('Home');
    expect(txt).not.toContain('IconLabel');
    expect(txt).not.toContain('Enable scripts');
    expect(txt).not.toContain('hidden');
    expect(txt).toContain('Pump & Valve Telemetry — Station 4');
    expect(txt).toContain('Metric Reading Unit');
    expect(txt).toContain('Flow 101.5 L/s');
    expect(wordF1(REFERENCE_TEXT, txt)).toBeGreaterThanOrEqual(0.95);
  });

  it('preserves table cells cleanly in html -> md without gluing cells and strips nav/svg/noscript', async () => {
    const res = await convertDocument(Buffer.from(TABLE_HTML, 'utf-8'), 'html', 'md', {}, 'report.html');
    const md = res.buffer.toString('utf-8');

    expect(md).not.toContain('MetricReading');
    expect(md).not.toContain('Flow101.5');
    expect(md).not.toContain('101.5L/s');
    expect(md).not.toContain('Home');
    expect(md).not.toContain('IconLabel');
    expect(md).not.toContain('Enable scripts');
    expect(md).toContain('| Metric | Reading | Unit |');
    expect(md).toContain('| --- | --- | --- |');
    expect(md).toContain('| Flow | 101.5 | L/s |');
    expect(wordF1(REFERENCE_TEXT, md)).toBeGreaterThanOrEqual(0.95);
  });
});
