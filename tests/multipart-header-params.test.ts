import { describe, expect, it } from 'vitest';
import { forEachHeaderParam } from '../src/lib/api/multipart-parser';
import { expectNoHang } from './helpers/timing';

/**
 * The parameters of a multipart header (src/lib/api/multipart-parser.ts) are read in one forward scan: a header of many `;` with no
 * `=` used to look for the next `=` from every `;`, which reads the rest of the header each time.
 */

function params(text: string, start = 0): [string, string, boolean][] {
  const seen: [string, string, boolean][] = [];
  forEachHeaderParam(text, start, (key, value, closed) => {
    seen.push([key, value, closed]);
  });
  return seen;
}

describe('multipart header parameters', () => {
  it('reads quoted and bare values, skips a parameter without a value and lowercases keys', () => {
    expect(params('form-data; Name="a b"; flag; filename="x\\"y.txt" ;size=12 ', 9)).toEqual([
      ['name', 'a b', true],
      ['filename', 'x"y.txt', true],
      ['size', '12', true],
    ]);
  });

  it('stops at an unclosed quoted value and reports it as open', () => {
    expect(params('; boundary="abc; next=1')).toEqual([['boundary', 'abc; next=1', false]]);
  });

  it('finds the parameter after a long run of separators without a value', async () => {
    const header = `${'x;'.repeat(1_000_000)} boundary=----edge`;
    const seen = await expectNoHang('1,000,000 parameters without a value before the boundary', () => params(header));
    expect(seen).toEqual([['boundary', '----edge', true]]);
  });
});
