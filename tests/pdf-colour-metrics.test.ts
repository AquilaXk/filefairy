import { describe, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getOracleToolPath, OracleToolMissingError } from './helpers/differential-oracle';
import { oracleTest } from './helpers/oracle-test';
import { onePagePdf } from './helpers/one-page-pdf';

/**
 * The source side of the shape metric (bench/pdf-colour-metrics.py): a page with a /Rotate entry is read in the page space a viewer shows,
 * and a closed outline of straight lines counts the end point of its last line as a corner.
 */

const METRICS = path.join(__dirname, '..', 'bench', 'pdf-colour-metrics.py');

interface Shapes {
  source: number;
  drawn: number;
  matched: number;
  byKind: Record<string, [number, number]>;
}

interface Metrics {
  shapes: Shapes;
  ssim: { grey: number; rgb: number; mae: number };
}

function metricsOf(source: Buffer, drawn: Buffer): Metrics {
  const python = getOracleToolPath('python3');
  if (!python) throw new OracleToolMissingError('python3');
  if (spawnSync(python, ['-I', '-c', 'import pymupdf, numpy'], { encoding: 'utf8' }).status !== 0) throw new OracleToolMissingError('pymupdf', 'PyMuPDF is not importable');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-metrics-'));
  try {
    fs.writeFileSync(path.join(dir, 'source.pdf'), source);
    fs.writeFileSync(path.join(dir, 'drawn.pdf'), drawn);
    const run = spawnSync(python, ['-I', METRICS, 'placed', path.join(dir, 'source.pdf'), path.join(dir, 'drawn.pdf')], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout) as Metrics;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const scoreOf = (source: Buffer, drawn: Buffer): Shapes => metricsOf(source, drawn).shapes;

describe('shape metric, source side', () => {
  oracleTest('reads a rotated source page in the page space a viewer shows', ['python3'], () => {
    // A 200 x 100 page turned by 90 degrees shows a 100 x 200 page; its bottom edge becomes the left edge.
    const source = onePagePdf('1 0 0 RG 1 w 20 10 m 180 10 l S', { width: 200, height: 100, rotate: 90 });
    const drawn = onePagePdf('1 0 0 RG 1 w 10 20 m 10 180 l S', { width: 100, height: 200 });
    const shapes = scoreOf(source, drawn);
    expect(shapes.source).toBe(1);
    expect(shapes.matched).toBe(1);
  });

  oracleTest('counts a hairline rectangle closed by the fill operator as a rule', ['python3'], () => {
    // Three lines and no `h`: the fill closes the path, and the fourth corner is the end point of the last line.
    const source = onePagePdf('0 0 0 rg 20 100 m 220 100 l 220 100.6 l 20 100.6 l f');
    const drawn = onePagePdf('0 0 0 rg 20 100 200 0.6 re f');
    const shapes = scoreOf(source, drawn);
    expect(shapes.byKind.line).toEqual([1, 1]);
    expect(shapes.byKind.poly).toBeUndefined();
  });

  oracleTest('crops a larger drawn page to the source page instead of stretching it onto it', ['python3'], () => {
    const drawBar = '0.2 0.2 0.2 rg 40 30 40 100 re f';
    const source = onePagePdf(drawBar, { width: 200, height: 150 });
    const drawn = onePagePdf(drawBar, { width: 400, height: 150 });
    const { ssim } = metricsOf(source, drawn);
    expect(ssim.grey).toBeGreaterThan(0.99);
    expect(ssim.mae).toBeLessThan(0.005);
  });

  oracleTest('clips shape geometry to its active PDF clip path and drops disjoint shapes', ['python3'], () => {
    const source = onePagePdf(
      'q 10 10 100 80 re W n 1 0 0 RG 1 w 0 50 m 150 50 l S 0 0 1 RG 1 w 200 50 m 260 50 l S Q',
      { width: 300, height: 200 }
    );
    const drawn = onePagePdf('1 0 0 RG 1 w 10 50 m 110 50 l S', { width: 300, height: 200 });
    const shapes = scoreOf(source, drawn);
    expect(shapes.source).toBe(1);
    expect(shapes.matched).toBe(1);
  });

  oracleTest('drops shapes inside empty nested clip intersections and clamps 4-line filled rectangles', ['python3'], () => {
    const source = onePagePdf(
      [
        'q 10 10 50 50 re W n q 100 100 50 50 re W n 1 0 0 RG 1 w 110 110 m 140 110 l S Q Q',
        'q 20 20 60 60 re W n 0 0 0 rg 0 0 m 200 0 l 200 200 l 0 200 l f Q',
      ].join(' '),
      { width: 300, height: 200 }
    );
    const drawn = onePagePdf('0 0 0 rg 20 20 60 60 re f', { width: 300, height: 200 });
    const shapes = scoreOf(source, drawn);
    expect(shapes.source).toBe(1);
    expect(shapes.matched).toBe(1);
  });
});
