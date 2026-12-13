/*
 * The glyph order and advance widths of the BaKoMa Computer Modern math fonts `cmmi10` (math italic) and `cmsy10` (math
 * symbols), which the TrueType subsets that Word and Acrobat Distiller embed for TeX documents keep: the CIDs of those
 * subsets are the glyph ids of the BaKoMa fonts, and the subsets carry no `cmap` and no `post`.
 *
 * Both orders were read from the fonts `cmmi10.ttf` (134 glyphs, SHA-256
 * 3092965b8811fd6a6765799664845181fc1dd1330b937f915808c485d316234d) and `cmsy10.ttf` (133 glyphs, SHA-256
 * bb226ed932f3f100cd0e52f5e4912ee553b41b69e7bfdb8d3854db0eb6605232), redistributed by `matplotlib/matplotlib` commit
 * 372c1e78e10920c08976a3c1c18c4b917dba9fe6 (`lib/matplotlib/mpl-data/fonts/ttf/`, original fonts at
 * http://www.ctan.org/tex-archive/fonts/cm/ps-type1/bakoma): the `post` glyph name of each glyph id and the `hmtx`
 * advance width in 1/1000 em (the units per em of the files are 2,048). Only these two columns are taken, unchanged; the
 * glyph programs are not.
 *
 *   BaKoMa Fonts Licence
 *   Copyright (C) 1994, 1995, Basil K. Malyshev. All Rights Reserved.
 *
 *   Permission to copy and distribute these fonts for any purpose is
 *   hereby granted without fee, provided that the above copyright notice,
 *   author statement and this permission notice appear in all copies of
 *   these fonts and related documentation.
 *
 *   Permission to modify and distribute modified fonts for any purpose is
 *   hereby granted without fee, provided that the above copyright notice,
 *   author statement, this permission notice and location of original
 *   fonts (http://www.ctan.org/tex-archive/fonts/cm/ps-type1/bakoma)
 *   appear in all copies of modified fonts and related documentation.
 *
 *   Permission to use these fonts (embedding into PostScript, PDF, SVG
 *   and printing by using any software) is hereby granted without fee.
 */

/** BaKoMa `cmmi10.ttf` `hmtx` advance widths in 1/1000 em, by glyph id (134 glyphs). */
export const CMMI10_WIDTHS: readonly number[] = [
  750, 0, 0, 465, 742, 496, 654, 437, 322, 583, 437, 833, 762, 639, 636, 666,
  779, 625, 469, 583, 466, 571, 591, 772, 517, 540, 694, 612, 353, 622, 576, 651,
  602, 831, 494, 565, 570, 615, 444, 517, 530, 362, 595, 437, 277, 970, 682, 477,
  361, 500, 388, 277, 758, 762, 405, 344, 484, 500, 1000, 827, 790, 517, 520, 571,
  500, 384, 643, 613, 1000, 878, 465, 500, 277, 831, 682, 429, 484, 1000, 500, 554,
  944, 520, 446, 277, 500, 680, 580, 489, 468, 500, 388, 0, 750, 803, 500, 576,
  572, 1000, 500, 777, 828, 500, 416, 714, 642, 411, 715, 777, 1000, 500, 500, 738,
  759, 298, 490, 0, 786, 1000, 500, 666, 584, 528, 600, 439, 277, 500, 583, 432,
  503, 849, 500, 388, 451, 828,
];

/** BaKoMa `cmmi10.ttf` `post` glyph names, by glyph id (134 glyphs). */
export const CMMI10_NAMES: readonly string[] = [
  '.notdef', '.null', 'nonmarkingreturn', 'e', 'Xi', 'eta',
  'phi1', 'xi', 'dotlessi', 'lambda', 'zeta', 'Delta',
  'Theta', 'alpha', 'weierstrass', 'Phi', 'Sigma', 'chi',
  'theta', 'Upsilon', 'epsilon', 'sigma', 'theta1', 'Omega',
  'gamma', 'upsilon', 'Lambda', 'Psi', 'iota', 'omega',
  'kappa', 'psi', 'mu', 'Pi', 'nu', 'beta',
  'pi', 'Gamma', 'delta', 'rho', 'partialdiff', 'sigma1',
  'phi', 'tau', 'comma', 'M', 'Z', 'g',
  't', 'zerooldstyle', 'sharp', 'period', 'B', 'O',
  'epsilon1', 'i', 'v', 'twooldstyle', 'slurabove', 'D',
  'Q', 'rho1', 'k', 'x', 'fouroldstyle', 'dotlessj',
  'F', 'S', 'arrowleftbothalf', 'm', 'z', 'sixoldstyle',
  'tie', 'H', 'U', 'b', 'o', 'arrowrightbothalf',
  'eightoldstyle', 'J', 'W', 'd', 'q', 'arrowhookright',
  'star', 'L', 'Y', 'f', 's', 'triangleleft',
  'natural', 'space', 'A', 'N', 'oneoldstyle', 'h',
  'u', 'slurbelow', 'slash', 'less', 'pi1', 'threeoldstyle',
  'lscript', 'C', 'P', 'j', 'w', 'greater',
  'arrowlefttophalf', 'fiveoldstyle', 'vector', 'E', 'R', 'l',
  'y', 'hardspace', 'G', 'arrowrighttophalf', 'sevenoldstyle', 'kappa1',
  'T', 'a', 'n', 'I', 'arrowhookleft', 'nineoldstyle',
  'V', 'c', 'p', 'K', 'triangleright', 'flat',
  'r', 'X',
];

/** BaKoMa `cmsy10.ttf` `hmtx` advance widths in 1/1000 em, by glyph id (133 glyphs). */
export const CMSY10_WIDTHS: readonly number[] = [
  750, 0, 0, 388, 713, 555, 666, 777, 777, 500, 1000, 777, 1000, 777, 777, 777,
  777, 777, 777, 666, 666, 555, 777, 777, 1000, 500, 611, 777, 500, 777, 777, 777,
  1000, 500, 777, 777, 833, 416, 1200, 724, 1000, 0, 777, 666, 500, 656, 796, 277,
  500, 777, 777, 1000, 722, 611, 771, 816, 777, 1000, 666, 666, 611, 750, 718, 605,
  777, 1000, 611, 666, 611, 844, 625, 444, 500, 275, 444, 777, 677, 987, 277, 777,
  888, 444, 689, 668, 500, 1000, 777, 0, 388, 0, 798, 820, 500, 777, 500, 722,
  666, 526, 777, 1000, 777, 277, 695, 777, 1000, 500, 527, 777, 777, 611, 833, 847,
  1000, 0, 594, 1000, 1000, 444, 666, 544, 544, 777, 666, 444, 777, 612, 500, 444,
  762, 444, 611, 777, 888,
];

/** BaKoMa `cmsy10.ttf` `post` glyph names, by glyph id (133 glyphs). */
export const CMSY10_NAMES: readonly string[] = [
  '.notdef', '.null', 'nonmarkingreturn', 'angbracketleft', 'X', 'existential',
  'union', 'spade', 'plusminus', 'asteriskmath', 'arrowleft', 'perpendicular',
  'arrowright', 'multiply', 'lessequal', 'proportional', 'circleplus', 'minus',
  'club', 'intersection', 'logicalnot', 'universal', 'heart', 'approxequal',
  'arrowboth', 'arrowup', 'aleph', 'similar', 'arrowdown', 'greaterequal',
  'circlemultiply', 'divide', 'infinity', 'emptyset', 'diamond', 'equivalence',
  'radical', 'integral', 'M', 'Z', 'greatermuch', 'mapsto',
  'reflexsuperset', 'logicaland', 'bardbl', 'B', 'O', 'bar',
  'diamondmath', 'follows', 'propersubset', 'arrowdblboth', 'Ifractur', 'arrowdblbothv',
  'D', 'Q', 'circleminus', 'arrowsoutheast', 'unionmulti', 'element',
  'arrowdblup', 'coproduct', 'F', 'S', 'circledot', 'arrownorthwest',
  'turnstileright', 'unionsq', 'arrowdbldown', 'H', 'U', 'dagger',
  'openbullet', 'prime', 'floorright', 'subsetsqequal', 'J', 'W',
  'periodcentered', 'precedesequal', 'triangle', 'ceilingright', 'L', 'Y',
  'bullet', 'lessmuch', 'propersuperset', 'negationslash', 'angbracketright', 'space',
  'A', 'N', 'braceleft', 'precedes', 'arrowbothv', 'Rfractur',
  'logicalor', 'C', 'minusplus', 'arrownortheast', 'latticetop', 'wreathproduct',
  'P', 'reflexsubset', 'arrowdblleft', 'braceright', 'E', 'circledivide',
  'similarequal', 'turnstileleft', 'nabla', 'R', 'arrowdblright', 'hardspace',
  'G', 'circlecopyrt', 'arrowsouthwest', 'floorleft', 'intersectionsq', 'T',
  'I', 'equivasymptotic', 'owner', 'ceilingleft', 'supersetsqequal', 'V',
  'backslash', 'daggerdbl', 'K', 'section', 'paragraph', 'followsequal',
  'triangleinv',
];
