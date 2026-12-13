/** Named page formats of the drawings, in points (width, height) in portrait; an unknown name is A4, as the original programs take it. */
const PAPER: Readonly<Record<string, readonly [number, number]>> = {
  a0: [2383.94, 3370.39],
  a1: [1683.78, 2383.94],
  a2: [1190.55, 1683.78],
  a3: [841.89, 1190.55],
  a4: [595.28, 841.89],
  a5: [419.53, 595.28],
  a6: [297.64, 419.53],
  a7: [209.76, 297.64],
  b4: [708.66, 1000.63],
  b5: [498.9, 708.66],
  letter: [612, 792],
  legal: [612, 1008],
  executive: [522, 756],
};

const DEFAULT_PAPER = 'a4';

export function paperSize(name: string): readonly [number, number] {
  const key = name.trim().toLowerCase();
  return Object.hasOwn(PAPER, key) ? PAPER[key] : PAPER[DEFAULT_PAPER];
}
