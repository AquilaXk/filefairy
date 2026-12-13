# Quality benchmark

`npm run bench:quality` converts the committed corpus (`bench/corpus/`, see `PROVENANCE.md`) through the project's
public conversion dispatcher, measures each output with independent tools, compares it with a reference encoder at
the same settings, and checks the result against `bench/baseline.json`. The plain run is the check against our own
baseline; `--parity` is the merge gate that compares every row with the reference tool itself (see "Reference
parity" below).

## Commands

| Command | Effect |
|---|---|
| `npm run bench:quality` | Run every family, write `bench-results/<date>.json` and `.md`, gate against the baseline. Exit 0 pass, 1 regression, 2 run failure. |
| `npm run bench:quality:update-baseline` | Run, then rewrite `bench/baseline.json` from the measured rows. Review the diff before committing. |
| `npm run bench:quality -- --baseline-from-report <report.json>` | Add the rows of a report that a CI run measured (Linux, `ORACLE_STRICT_MODE=1`, no injected regression, with its workflow source) to `bench/baseline.json` when the baseline has no entry for them; an existing entry is never rewritten. The way new rows get their numbers from the runner. |
| `npm run bench:quality -- --family image,audio --runs 3` | A subset of families (`image video audio ocr document compression pdf-ops data ebook font cad raw vector`) and the number of interleaved timing runs (default 5, at most 25; video, OCR and office use at most 3). |
| `npm run bench:quality -- --no-gate` | Measure and report without gating. |
| `npm run bench:quality -- --inject-regression webp-quality` | Degrade our side on purpose to show the gate fails and names the metric. `webp-quality` lowers the WebP quality setting (a regression against our baseline; it stays on the same rate-distortion curve, so it is not behind the reference at equal size). `webp-reencode` encodes WebP twice (a worse curve, which BD-rate sees). `x264-ultrafast` switches H.264 to the ultrafast preset. `slow-ours` makes every timed run of our side twice as long (a speed regression). |
| `npm run bench:quality -- --compare-report <file>` | Gate an existing report without measuring. |
| `npm run bench:quality -- --parity [--family a,b] [--quick] [--quality-only \| --speed-only] [--base-gaps <file>] [--base-root <dir>]` | The reference-parity gate. Exit 0 pass, 1 regression against the baseline, 2 run failure, 3 a row below the reference. |

`ORACLE_STRICT_MODE=1` turns a missing reference tool from an explicit skip (listed in the report) into a failure. The data and
font families also need Python (`python3`) with pyarrow, DuckDB, openpyxl and fontTools, which CI installs pinned (`.github/actions/ci-setup`);
the reference tools of the new families are listed in the table below, and the report's `tools` field records the version of each.
`ssimulacra2` and VMAF are optional metrics and are only reported when installed. VMAF is scored by the standalone `vmaf` program of libvmaf (Netflix release 3.2.1, BSD-2-Clause-Patent, built-in model `vmaf_v0.6.1`, the default of libvmaf's own tools) on 8-bit 4:2:0 y4m copies that ffmpeg decodes from the two files; CI installs it with `scripts/install-vmaf.sh` (pinned by SHA-256, cached), and it is measurement-only, not part of the product image.

The vector, CAD and office parts of the corpus are written by `bench/corpus/generate-vector-cad.ts` and `generate-office.ts`, each with the ground truth its family scores against (`bench/corpus/PROVENANCE.md`); `tests/bench-corpus-generators.test.ts` checks that the committed files are what the generators write. The RAW rows read the public-domain samples of `tests/fixtures/raw/manifest.json` (`npm run fixtures:raw`), checked against their SHA-256; a missing sample is a skipped row, and a failure under `ORACLE_STRICT_MODE=1`.

The document family reads its inputs from `tests/fixtures/document` and `tests/fixtures/hwp` (provenance is recorded there) and calls the in-process engine directly, because the dispatcher prefers the office suite when it is installed. Its reference time is a cold `soffice --convert-to` process per document, so the speed ratio includes the office suite's start-up.

## What is measured

| Family | Cases | Metrics | Reference |
|---|---|---|---|
| image | jpg/png to webp, avif, jpg at quality 40/55/70/85 | SSIM, PSNR, bytes at quality 70; BD-rate over the four points (PSNR and SSIM-in-dB); ssimulacra2 when installed | `cwebp`, `avifenc`, ImageMagick |
| video | mp4 to h264, hevc, vp9 at four CRFs; the eleven subtitle pairs (SubRip, WebVTT, ASS, SSA and MicroDVD to SubRip, WebVTT and ASS) on five files authored for the purpose (`tests/fixtures/subtitle`) | SSIM, PSNR, bitrate, BD-rate, VMAF when libvmaf is present; for subtitles the cues whose count, start or end (1 ms; 5 and 10 ms into ASS, whose times are hundredths of a second) or words differ from the source's, after the output is read back by `bench/subtitle-reader.ts` (a reader of the formats written from their descriptions, not FFmpeg) | ffmpeg `libx264`, `libx265`, `libvpx-vp9`; for subtitles no converter has a fixed contract, so the source is the bar and each count is compared with zero (no speed row) |
| audio | wav to opus and aac at four bit rates; wav to flac | SNR (ffmpeg `asdr` after alignment), loudness and true-peak drift (`ebur128`), bit rate, BD-rate; FLAC bit-exact decode and size | ffmpeg `libopus`, `aac`, `flac` |
| ocr | scanned png to searchable pdf | CER and word F1 of the pdftotext text layer against ground truth | `tesseract` |
| document | docx to pdf (`report.docx`); an authored DOCX with nested lists, merged table cells, pictures and notes to html, odt, epub and pdf; an EPUB to docx; an HWP 5.0 file to html and txt | word F1 and CER of the text against the authored text; per structure category (headings, list items with level, table cells with spans, pictures by hash, notes) precision and recall against the structure written by hand; EPUBCheck error count; end-to-end time per document | `soffice` for the DOCX cases. It cannot open EPUB or HWP, so those rows use the hand-written structure or an independent OLE2 reader (`tests/fixtures/hwp/reference-extract.py`) as the reference, and the HWP time is compared with that reader |
| compression | tar to zst and 7z; zst, xz and 7z back to tar; tar to zip, gz and tar.bz2; zip, gz, bz2 and rar back to tar (the rar input is a stored RAR 4.x archive written by `tests/helpers/rar4-stored.ts`, no open-source RAR writer exists) | size ratio, compress and decompress MB/s; every output is decoded by the reference tool and compared with the original bytes (a `lossless_exact` row for the archive formats that records 1 or 0) | `zstd`, `7z`, `xz`; Info-ZIP `zip -6` and `unzip`, `gzip -6`, `bzip2 -9`, `unrar` |
| data | a typed table of 2,500 rows (commas, quotes and line breaks inside cells, digit strings with leading zeros, `1e4`-style strings, empty cells, East Asian text, emoji, ISO timestamps) from CSV to JSON and Parquet and XLSX, from JSON lines to CSV, from Parquet to CSV and JSON, from XLSX to CSV | cells of the output that are not the cells of the source, counted after the output is read back by a parser that is not the product's (Python `csv` and `json`; pyarrow and DuckDB as two independent Parquet readers, the worse one counts; openpyxl): the same text, the same instant for a timestamp and the same boolean count as equal, a number for a string does not; bytes of the Parquet and XLSX outputs; MB/s | DuckDB (CSV and JSON), Apache Arrow (Parquet), both kept up in one Python process (`bench/reference-server.ts`) so the time is the conversion's and not the interpreter's; `soffice --convert-to` for XLSX (a cold process, as for documents) |
| ebook | one book (ten chapters, a list, a table, a picture; 5,300 words) as EPUB, FB2 and MOBI to txt and pdf, and from MOBI and FB2 to EPUB | word F1 of the output text against the text the book was written from (the text itself, `pdftotext`, the spine of the EPUB read by the benchmark); for EPUB outputs EPUBCheck errors and the precision and recall of the headings (WHATWG parser) against the source package; pictures found in a PDF (`pdfimages`) or an EPUB; end-to-end time per book | calibre `ebook-convert` (the standard ebook converter, GPL-3.0, run as a separate process; a cold process per conversion) |
| font | DejaVu Sans (subset, about 800 glyphs) with TrueType outlines and hinting, and the same glyphs in CFF: to and from WOFF and WOFF2, TrueType to CFF and back | size of the encoded file against the reference's; tables of the decoded font that differ from the reference decoder's output (WOFF2) or from the source font (WOFF), byte for byte except `head.checkSumAdjustment`; for the outline conversions (no reference converter exists, so spec conformance is the bar) glyph count, character map, advances, vertical metrics, required tables and each outline's area, centroid and second moments against the source's; end-to-end time | `woff2_compress` and `woff2_decompress` (the WOFF2 reference implementation), `sfnt2woff` and `woff2sfnt` (the WOFF 1.0 tools); fontTools reads the files as the independent parser |
| pdf-ops | merge of three PDFs, a text watermark on pages 2 and 3 of three, AES-256 protection, decryption and unlocking (owner restrictions removed on a confirmed request) of a PDF, split into one file per page, extract (`3,1`), delete (`2`), reorder (`3,1,2`) and rotate (pages 2-3 by 90 degrees) of a three-page PDF, and compress (profile `web`) of a PDF with a photograph on every page (sources: `tests/fixtures/pdf-text`, and a PDF written by `bench/pdf-photo.ts` around `bench/corpus/photo-a.jpg`) | `qpdf --check` failures, page-count error, per-page word F1 of the `pdftotext` text against the source pages, SSIM of the `pdftoppm` pages against the source pages (merge, page operations, compress; pages the watermark leaves alone), watermark render equal to the reference render in the central square (SSIM at least 0.97), rotation of every page as `pdfinfo` reports it, `qpdf --show-encryption` equal to the reference's, output bytes, end-to-end time per operation | `qpdf` (`--pages`, `--split-pages`, `--rotate`, `--overlay` of a stamp PDF written in `bench/pdf-stamp.ts`, `--encrypt`, `--decrypt`); Ghostscript pdfwrite `/ebook` for compress |
| cad | 2D drawings (`plate-basic.dxf`: LINE, ARC, CIRCLE, LWPOLYLINE, TEXT; `plate-full.dxf`: adds ELLIPSE, SPLINE, POLYLINE, INSERT of a block, MTEXT) to SVG, PDF and PNG, and the two plates also to BMP, GIF, TIFF and EPS (decoded by ffmpeg, the EPS drawn by Ghostscript at 300 dpi); and public DWG drawings of AutoCAD releases R13 to 2018, read by the pinned open-source DWG reader (`dwg2dxf`, an unmodified separate program) before the DXF path draws them | recall of the strokes, precision of the marks and aspect ratio of the drawn box against the stroke geometry the DXF was written from (a score in the frame of the drawing, fitted so that the strokes lie on ink, with ink being any pixel that differs from the page colour: page, scale, line weight and colour do not count), word F1 of the PDF text; time per conversion | the office suite's drawing import and export (`soffice --convert-to`); for a DWG it reads the DXF that the same reader wrote, so the row judges the drawing step and the reference's time includes the reader |
| raw | `dng` and `arw` camera files (public-domain samples, SHA-256 checked) to JPEG, PNG, AVIF and GIF | SSIM and PSNR against what the reference decoder developed (sRGB, 16 bit), output bytes, BD-rate over four quality settings for JPEG and AVIF, time from the RAW file | LibRaw `dcraw_emu` with the product's development settings, then ImageMagick (`-profile` of the standard sRGB profile) or `avifenc` at the same quality |
| vector | `shapes.svg` to PNG, PDF, EMF and WMF; `label.svg` to PDF; `shapes.eps` to PNG and PDF; an Illustrator file to PNG (unsupported rows when the engine refuses it) and to SVG; `shapes.svg` and `shapes.eps` to ICO and PSD, and `shapes.svg` saved as EMF by the office suite to BMP, GIF, TIFF, WebP, AVIF, ICO and PSD (`bench/families/vector-pairs.ts`; every output is decoded by ImageMagick and scored cropped to its content) | SSIM and PSNR against the analytic rasterisation of the shapes; `pdfimages` count of raster pictures in a PDF; word F1 of the PDF text; EMF and WMF rule violations from an independent reader of [MS-EMF] and [MS-WMF] and SSIM of the metafile drawn by the office suite; time per conversion | `rsvg-convert` (SVG), Ghostscript (EPS), the office suite's drawing export (EMF, WMF), Poppler (Illustrator); ImageMagick writing the same formats from the picture the reference tool drew (the icon at the reference's 32 by 32 pixels) |
| vectorize | `screenshot.png`, `lineart.png` (16-bit grey with alpha), `photo-a.jpg` and a two-frame GIF made from the line drawing to SVG; the public icon, chart, photograph and transparent graph (`wm-lineart-containers`, `wm-lineart-chart`, `kodim23`, `wm-alpha-graph`) to SVG in full and nightly runs | SSIM of the SVG drawn by `rsvg-convert` against the source picture, both flattened on grey; the number of paths and the bytes of the SVG; time per conversion of the generated pictures | `vtracer`, the same pinned release program, given the source file itself with its defaults, as the reference converter runs it |
| hdr-image | `scanline-piz-half-wide-values.exr`, `scanline-piz-float.exr` and `tiled-zip-half-one-level.exr` (`tests/fixtures/exr`, SHA-256 checked) to half-float ZIP16 OpenEXR and clipped sRGB PNG (`toneMap: "clip"`) | PSNR and half-float exactness against the OpenEXR reference library's `golden-*.f32` samples (decoded via FFmpeg); SSIM and PSNR of the rendered PNG against the analytical IEC 61966-2-1 clipped sRGB truth; time per conversion | `ffmpeg` (`-c:v exr -compression zip16 -format half` and `lut1d` IEC 61966-2-1 transfer) |
| document (slides and sheets) | a three-slide deck and a two-sheet workbook to PDF and to PNG pages | share of the words of the source that survive (read from the source XML or from the text written with it), fonts not embedded (`pdffonts`), `qpdf --check` faults; PNG pages read back by Tesseract | the office suite's PDF export, and its PDF drawn by `pdftoppm` at 150 dpi for the pages |
| document (PDF colour) | the five documents of `tests/fixtures/pdf-colour` (coloured text, shaded and ruled tables, filled boxes and bands, a chart and a diagram of rectangles, lines and curves) to PPTX, DOCX and PPT; the converted file is printed to PDF by the office suite and read with the source PDF by PyMuPDF (`bench/pdf-colour-metrics.py`); `bench/pdf-colour-measure.ts` prints the same scores for any PDFs | F1 of the (word, colour) pairs, share of the source's coloured words that come back in their colour, share of its filled boxes, lines and curves that come back with their colour and (for a slide) place, and the share of the drawn shapes that the source has; a slide is compared page against page, a Word document (which reflows) by the kinds and colours of its words and shapes | the office suite's own import of the PDF (`impress_pdf_import`, `writer_pdf_import`), saved in the same format and printed the same way |

Throughput rows time ours and the reference alternately in one window (the order flips every run) and report the
median of N runs per side, the coefficient of variation, MB/s of input and the speed ratio. A conversion of milliseconds is timed over five back-to-back calls per sample (the mean per call), so scheduler jitter does not decide it. Only the ratio is
compared, never the absolute speed, so the result does not depend on the machine. Our side is called in-process and the reference is spawned, so small
inputs favour the reference by the process start-up cost; the ratio is for tracking, not for ranking.

The video rows use the same ffmpeg encoder arguments on both sides, so their BD-rate is 0 until the project's
encoder settings change; they exist to catch that change.

## Public sample sets

The generated corpus (`bench/corpus/`, 4 MB) is a trend tracker: its pictures, clips and tracks are synthetic. The families that
encode media or compress files also measure the public sample sets that codec and compressor evaluations use, so that "at or above
the reference" holds beyond one or two inputs per pair. `bench/corpus/remote-manifest.json` pins every sample (origin, size,
SHA-256, licence code); `bench/corpus/PROVENANCE.md` records the licence of each one; `bench/corpora.ts` fetches them.

| Family | Samples | Classes |
|---|---|---|
| image | the Kodak lossless suite (24 pictures), ten pictures of the CLIC 2020 professional validation set (512x384 to 2048x1365), seven screenshots, four line-art pictures, three pictures with a transparent background (two line-art pictures are partly transparent too), three 16-bit pictures (a grey radiograph, two RGB) | photo, screen, lineart, alpha, deep |
| video | the first frames of 17 sequences of the AV1 common test conditions (270p to 2048x858, 0.7 to 3 s): natural scenes, fast motion, screen content and game capture, computer animation, film grain (the HDR10, HLG and Dolby Vision clips and the container variants are in the real-world corpus, `bench/realworld/`) | natural, highmotion, screen, animation, grain |
| audio | 22 tracks of the EBU SQAM material (speech in three languages, solo instruments, voice, castanets, claves and a side drum, orchestra, pop, and a flute, a trombone, a bass drum, a piano, a choir), 6 utterances of two speakers of the VCTK corpus (clean read speech, CC BY 4.0), a 24-bit studio production, and five edge cases built from them (a quiet passage with one burst, 8 kHz telephone speech, a 5.1 mix, a clipped signal, 96 kHz 24-bit) | speech, instrument, vocal, transient, orchestra, pop, modern24, edge, speech-ebu, woodwind, brass, percussion, keyboard, ensemble, pop2, speech-vctk |
| compression | the 12 files of the Silesia corpus (5 to 51 MB: text, markup, source, executables, databases, medical images, a PDF), a JPEG and a FLAC file as already compressed members | text, markup, source, binary, database, data, medical, compressed |

**Cases and rows.** A sample is a case like any other, named `<sample id>-><target>` (`kodim23.png->avif`,
`aom-debugging-1080p.y4m->h264`, `sqam-27-castanets.flac->opus`, `silesia-xml.tar->zst`), measured with the same oracles and the same
rows as the generated corpus. A sequence is stored once as a lossless H.264 file, which decodes to the sequence's frames, and both
sides encode that file; an audio track is cut to its first 12 s as PCM. The compression cases wrap the sample in a tar like `mixed`.
The Silesia files `xml`, `samba` and `mozilla` are tar archives, so converting one of their streams to tar gives back an archive with
the same entries, and the check compares the files, not the padding. A picture with transparency is compared flattened onto
mid-grey and is not converted to JPEG. A product output that the oracle cannot read, or a sample the product rejects, is a row
(`converts` or `lossless_exact` at 0, below the reference), not an ended run, so one sample cannot hide the others.

**What the reference is given.** The reference encoders run at the product's output constraints. AVIF: 4:2:0 for every lossy quality
(`-y 420`; 4:4:4 only at quality 100, and a grey picture is monochrome for both) and 12 bits for a source of 11 bits or more
(`-d 12`; an 8-bit source stays 8-bit), QA decision 2026-10-11: match the reference service. Alpha: at the colour quality (`--qalpha` as `-q`), as the service's engine encodes it. Metadata: the reference gets the decoded pixels with the
EXIF, XMP and ICC blocks of a PNG source (`bench/png-metadata.ts`; the original file cannot be given as it is, because `cwebp` applies its
`gAMA` chunk and changes the pixels the rows are scored against), as `avifenc` and ImageMagick keep them by default and `cwebp` does
with `-metadata all`, except the usual 3 kB sRGB profile, which the service's engine rejects on read ("known incorrect sRGB profile") and so never writes. The
product does the same for JPEG, WebP and AVIF: the blocks of the source, a profile that is not sRGB attached and the pixels not converted, nothing
made up, and no sRGB profile. A decoded copy without the blocks made the reference files 3 to 7 kB smaller than any encoder that keeps a
picture's metadata can write (the 16-bit samples carry 3.5 to 6.9 kB of XMP).

**Per sample and per class.** Quality verdicts are never one number for the whole set. Every sample has its own rows and is judged
alone, like the BD-rate over the four-point curve of a codec comparison. Beside them each content class has rows named
`class-<class>-><target>`: the mean of the BD-rates of its samples without weights (the average over a class that video codec
evaluations report), and for compression the ratio pooled over the class (sum of compressed over sum of original sizes). A class
row exists only when every sample of the class was measured for the target, so a skipped sample states nothing about its class. A
sample whose points determine no BD-rate (a curve that is flat or shares no quality with the other, which happens to flat
graphics coded near losslessly at every quality) has skipped BD-rate rows that say why and leaves the class mean; the rest of its
rows are judged at the headline quality.

**Fetching.** A sample is fetched from the host that publishes it the first time a run needs it and kept in
`.bench-corpora/<family>/<sha256>` (git-ignored; `BENCH_CORPUS_CACHE` moves it). A digest or size that differs from the manifest
fails the run, a body is abandoned as soon as it is longer than the size the manifest pins, and a redirect is followed only to the host the
download started from, over https to the same registrable domain, or to a host suffix the set lists (`redirectHosts`: the EBU download
links to its storage). A host that does not deliver fails a run under `ORACLE_STRICT_MODE=1` and otherwise skips the rows of that sample
(listed in the report). CI caches the directory per family with `actions/cache`, keyed by the hash of the manifest
(`.github/actions/bench-corpora`); `npx tsx bench/corpora.ts verify` fetches and checks everything, and
`npx tsx bench/corpora.ts pin <seeds.json>` resolves the origin, size and digest of new samples.

**Which runs measure them.** The nightly quality parity job is one shard per family group (`bench-parity-quality` in `.github/workflows/nightly.yml`: the heavy families alone, the light ones together), so the full sets fit one runner each; each shard saves the reference measurements under the key of its group and the pull request job restores all groups (`.github/actions/bench-ref-cache`). The nightly run measures every sample's quality rows and the throughput rows of the samples in
`PUBLIC_SPEED_SAMPLES` (`bench/config.ts`: a few per class, because speed follows the code path and the input size more than the picture,
and a timed row costs many pairs). A pull request's quality job (`--quick`) measures the cases of `QUICK_PUBLIC_SUBSET`, whose
reference side is read from the cache the nightly run keeps. A pull request's speed job sets `BENCH_CORPUS_TIER=pr` and times the
generated corpus only, as before, and so does the plain baseline run of the nightly workflow (its gate then looks for the generated
corpus' baseline entries only; the parity jobs of the night measure and judge the public samples); a change that lands a speed gap on a public sample is found by the nightly run (the gate files
that judge speed rows are the base's, `scripts/ci-parity-base-gate.mjs`, so the number of rows a pull request times stays as it was). A speed row of a public sample can be a known gap like any other: the nightly run judges it by the entry's history (the bound and the 65 percent floor of "The boundary of a tracked row" below), and a pull request that adds or edits the entry is checked for the form of the entry only (the policy entry, and a commit on every new history point, which only `bench:refresh-speed` writes from the `bench-speed-results` artifact of a nightly run), because its speed job does not time the row and cannot back the ratio. The nightly run times only the samples of `PUBLIC_SPEED_SAMPLES`, and `tests/bench-public-unified.test.ts` refuses an entry for a public sample outside it.

### Documents, PDF, ebooks, fonts, CAD, RAW, vector and data

The generated corpus (`bench/corpus/`) is small by design. For the document, PDF, ebook, font, CAD, RAW, vector and data
families the benchmark also measures public files, because a verdict from one or two inputs can flip on another: published
converter evaluations report per-document results and an average per document class (a macro average over the documents of
a class, so that a long file does not outweigh a short one), and this benchmark does the same.

| Family | Samples (classes) | Sources | What a sample is judged by |
|---|---|---|---|
| document | 45 office files: DOCX, XLSX/XLSM, PPTX, ODT, DOC, XLS, PPT, RTF, HTML (tables, pictures, charts, footnotes, tracked changes, fields, RTL, CJK, embedded fonts, macros, columns, real-world) | the test files of an office suite, an Apache-licensed office-format library (also the real-world corpus) and an MIT-licensed Open XML test set; government pages and RTF files of the real-world corpus | share of the words of the source that survive in the PDF (the text of the source read from the format, bench/office-words.ts), fonts not embedded, `qpdf --check` faults, against the office suite's PDF export |
| pdf-ops | 43 PDFs (tagged, forms, encrypted, scanned, damaged, very long, CJK; XFA and AcroForms, Type 3 and CID fonts, subsets without a ToUnicode map, linearized files, files with incremental updates, PDF/A, CCITT and JPEG 2000 images, layers, signatures) | the PDF.js regression suite, the qpdf and Apache PDFBox test files, the py-pdf sample files, the PDF/A and PDF/UA conformance corpus, the government corpus (encrypted files with every revision, and files damaged beyond repair, are in the real-world corpus) | extract, delete, reorder, rotate, split, compress, protect and (encrypted files) unlock against qpdf and Ghostscript: check failures, page count, text of every page and render of sampled pages against the source |
| ebook | 18 books (illustrated, novels, poetry, RTL, technical) in EPUB, Kindle and FictionBook | public-domain books with images, EPUB 3 sample publications, FB2 files of open repositories | word F1 against the text read from the source (the EPUB of the same book for a Kindle file), EPUBCheck, headings and pictures, against calibre |
| font | 16 faces (hinted TrueType, Arabic shaping, variable, CFF, CJK, colour COLR/CBDT) | open-licence families | size and table differences of WOFF and WOFF2 against the reference encoders and decoders; outline conversion by spec conformance on the static faces |
| cad | 14 DXF drawings (R12 to 2018; basic geometry, curves, blocks, text, architecture) | test drawings of two MIT-licensed DXF libraries | ink recall and precision against the strokes and text that ezdxf reads from the file, against the office suite's import |
| raw | 20 camera files (Canon CR2 and CR3, Nikon including a high-efficiency NEF, Sony including a lossless ARW, Olympus, Panasonic, Pentax, Fujifilm X-Trans, Sigma Foveon X3F, phone DNG from Apple and Samsung) | the open camera sample archive (CC0; one older file is CC BY-NC-SA, recorded in `PROVENANCE.md`) | JPEG and PNG for all, AVIF and GIF too for the four smallest (a 24-megapixel AVIF encode at four quality points would hold the nightly run for an hour); as the generated samples: SSIM, PSNR, bytes and BD-rate against LibRaw + ImageMagick/avifenc |
| vector | 31 SVG tests (shapes, strokes, markers, gradients, patterns, masking, filters, structure, images, blend) | the rendering tests of an open SVG renderer, each with its reference picture | SSIM and PSNR of the PNG and of the PDF page against the reference picture of the suite, against librsvg |
| data | 16 datasets (tall, wide, unicode, nulls, mixed types, text with line breaks) in CSV, JSON, JSON lines and Parquet, with the format's own test files | open datasets, Parquet test files | cells that differ from the text of the file (or its expected-values CSV, or DuckDB's reading of a Parquet file with no text twin), against DuckDB, Arrow and the office suite |

Every sample has a `converts` row beside its quality rows (1 when the product converts it): a refusal of the product is a row below the
reference, not a stopped run. A sample the reference cannot convert states that in the same row. The per-class rows (`class-<class><target>`)
are the mean over the samples of the class (a pooled ratio for sizes), and exist only when every sample of the class was measured.

The reference of the `raw` family is the distribution's `dcraw_emu`, except for a Nikon NEF with High Efficiency compression, which no released LibRaw reads: the reference decodes it with the pinned snapshot build the product runs for it (`DCRAW_EMU_HE_PATH`, `scripts/install-libraw-he.sh`, entry 195). Without that build the sample is a `converts` row against a reference that cannot develop it.

These families use the sample system described above: the one manifest `bench/corpus/remote-manifest.json` (its samples carry the
family they belong to, and a sample may list companion files such as the reference picture of an SVG test), the one fetcher
`bench/corpora.ts` with its redirect and size guards, the one class-row pool `bench/class-rows.ts`, and the one quick list and speed list
in `bench/config.ts` (`QUICK_PUBLIC_SUBSET`, `PUBLIC_SPEED_SAMPLES`). A sample the host does not deliver is skipped as a missing optional
tool is, and fails the run under `ORACLE_STRICT_MODE=1`. The cases named in `QUICK_PUBLIC_SUBSET` run in the pull request quality job;
the speed jobs of a pull request time the generated corpus only, so the nightly run measures the full sets and the throughput rows of the
samples in `PUBLIC_SPEED_SAMPLES`, and judges a known-gap entry of one of those rows by its history (above).

The python libraries behind the oracles (ezdxf for the geometry of a drawing, olefile and xlrd for the text of the binary office formats) are
pinned in `.github/actions/ci-setup/install-tools.sh`.

## Gate

Each baseline entry has a direction (`higher` or `lower` is better) and a tolerance (`abs`, `rel`; the larger
applies). A measured row fails when our value is worse than the baseline value by more than the tolerance, when our
delta to the reference is worse than the baseline delta by more than the tolerance. Every failing metric is printed as
`REGRESSION <row id>: ...`. Tolerances are edited by hand in `bench/baseline.json`; `--update-baseline` keeps them and
only rewrites the numbers.

**Throughput rows never fail this gate.** On a shared runner the wall-clock time of a run moves by 10 to 20 percent
between jobs, and a speed ratio against a spawned reference tool moves with it, so a stored number compared with a fixed
tolerance fails on noise (the same code measured the office conversions 40 percent apart on two nights). A throughput
row's ratio worse than its baseline entry by more than the tolerance is printed as `note <row id>: ...` and nothing
else. Speed is judged only by the parity speed jobs, from ratios measured interleaved in one job and compared with the
reference tool and, for tracked rows, with their own history (below). Quality rows are gated exactly as before.

## BD-rate

`bench/bd-rate.ts` follows VCEG-M33 (Bjontegaard): a cubic fit of ln(rate) against quality, integrated over the
overlapping quality range, reported as a percentage (negative: ours needs fewer bits). `tests/bench-bd-rate.test.ts`
checks it against published curve pairs and an exact closed-form case.

A BD-rate is stated only for curves that state a trade-off: quality must grow with the rate at all four points, and gain at least
`BD_MIN_QUALITY_SPAN` (0.5 dB) across them (`tryBdRate`). A flat curve fits a cubic that explodes, and the number it gives
belongs to the fit and not to the codec: on the SQAM tracks the SNR of Opus stays within 0.1 dB from 32 to 96 kbit/s (it is a
perceptual codec, and its output is not waveform-matched), and the unvalidated BD-rate of two encodes that agree to the third
decimal came out as 1e14 percent. When the reference's curve is the one that states no trade-off, the case has skipped BD rows that say why and is judged on its point rows
(SNR, loudness, bit rate) against the reference within their allowances, like any case without a curve. When the reference's curve is sound and
ours falls or stays flat as the rate grows, that is our regression: the case gets a failing `rd_curve_*` row (ours 0, the reference 1), and a BD-rate
row that has a baseline entry and is skipped as unsupported is a gate regression, so a change that breaks the curve of an encoder cannot turn its
BD-rate into a skip.

## Baseline and tool versions

`bench/baseline.json` was recorded with the tool versions listed in the report's `tools` block (see the `.md`
summary). Pixel and sample metrics are deterministic for fixed versions; a different `cwebp`, `avifenc`, ffmpeg or
libvpx build can move them, so refresh the baseline in the same change that moves the toolchain.

The numbers also depend on the CPU architecture: the reference AVIF encoder writes different bytes on arm64 and on x86-64, and the Zstandard command line is the runner's, not a laptop's. A baseline entry therefore comes from the nightly run on the CI runner (x86-64 Linux), never from a laptop or a Linux VM on Apple silicon. To re-record rows that a nightly run reports as `REGRESSION` while the code under test did not change, delete those entries from `bench/baseline.json` and add them again from the nightly report with `npm run bench:quality -- --baseline-from-report <report.json>` (the `bench-quality-results-<group>` artifact of the run).

AVIF rows of photographs also depend on the libvips under sharp: the npm package's library cuts a picture into tiles by the thread count and reads about +1 % BD-rate behind the reference, while the worker's library (`docker/sharp-libvips`, one tile) reads about -0.3 %. CI puts the worker's library into `node_modules` before any image row (`.github/actions/sharp-libvips`). On a machine that cannot build the stage (the Lima VM has no container runtime), a run of the image family is only comparable with CI after the same one-instruction change in the package's `node_modules/@img/sharp-libvips-linux-arm64/lib/libvips-cpp.so.8.18.7`: check that its SHA-256 is `97c2ae9a663cd3de58a34d68820994e49e0e261fddbd4616bd726a72610bbc8f`, write the bytes `02 00 80 52` at file offset `0x16a7e8` (the `mov w2, #1` before the `auto-tiles` call of `vips_foreign_save_heif_build` becomes `mov w2, #0`), and check that the result has SHA-256 `c7794aeb798770bcf2b07e8fd99fe023f98eb2267f85ed2c0abab38c578f7c63` (entry 93 of `docs/policy-decisions.md` has the measurement). It holds for `@img/sharp-libvips-linux-arm64` 1.3.4 only; with another release use the build of the stage.

The patched package library still does not judge the speed of a photograph AVIF row: the npm package builds its aom for size (`-Os`), the worker's stage builds it at `-O3` (entries 121 and 130), so on the VM `photo-b.png`, `kodim23.png` and `clic-paul-itkin-46101.png` read 0.78 to 0.84 of the reference's speed where the x86-64 nightlies read 0.95 to 1.0 (eight runs, 2026-11-14 to 2026-11-20). With the reference's aom built the same way as the package's (the pinned `avifenc` with `-DCMAKE_BUILD_TYPE=MinSizeRel`, `-Os`, libaom 3.12.1) the same three rows read 1.02, 1.02 and 1.02 and the two encoders take 98.3 ms (reference) and 97.7 ms (ours) for `clic-paul-itkin-46101.png`; `-Os` against `-O3` on the reference alone is 1.28 times on 4 threads and 1.33 on one (arm64 VM, 25 interleaved rounds). Judge those three rows on the CI runner, and the VM's reading of them only against a reference built like the library.

## Office rows in the worker image

The non-office shards of the nightly run keep the runner's tools (Ubuntu 24.04, LibreOffice 24.2). The worker image carries 26.8 from
`trixie-backports` (entry 383 of `docs/policy-decisions.md`), whose Debian packages cannot be installed on an Ubuntu runner, so the nightly job
`bench-parity-office-image` runs the families that use the suite (`document`, `data`, `cad`) inside the image that `main` names, with
`scripts/bench-in-worker-image.sh` (entry 386). Both sides of every row meet 26.8 and the image's fonts, and the worker's sandbox runs in the
container with the flags of `docker-compose.yml`. `vector` is not in that run: its reference side writes AVIF and ICO with the host's ImageMagick,
which the image's policy and libheif do not allow.

The job has its own `bench/baseline-office-image.json` and `bench/parity-gaps-office-image.json` (`--baseline` and `--gaps`), because the rows
differ from the runner's: the suite's DXF reader is another one (the reference now draws nothing for several of the plates it drew in part, and
converts the others to SVG), and it starts about twice as fast, which moves every speed ratio of a row whose reference is the suite. `bench/baseline-office-image.json` holds the 1,037 rows across `document`, `data` and `cad` recorded from the nightly worker-image report, with `bench/parity-gaps-office-image.json` empty because every row meets the 0.9 speed bar and reference parity. When new rows are added later, download the report of a night's run (`bench-office-image-results`) and run, on the checkout of the commit that night measured:

```
npm run bench:quality -- --baseline-from-report <report.json> --baseline bench/baseline-office-image.json
```

(the report names the commit, the branch and the event of the run, which the command requires) and record any speed row below 0.9 in the gap file. To run it by hand on a Linux host with Docker or rootless Podman:
`bash scripts/bench-in-worker-image.sh <image> --parity --family document,data,cad --baseline bench/baseline-office-image.json --gaps bench/parity-gaps-office-image.json`
(on rootless Podman set `CONTAINER_ENGINE=podman BENCH_IMAGE_RUN_FLAGS=--userns=keep-id`).

The pull request job and the nightly runner jobs meet the same 26.8 suite and the same two files on the runner (entries 452 and 542). `parity-quality` and nightly `bench` install the project's release of
26.8.3.1 (`.github/actions/ci-setup/libreoffice-suite.env`, the same version as the image) without making it the suite of the job, split the families into
the office ones (`document`, `data`, `cad`) and the rest, and run the office ones with the release first on the `PATH` against
`bench/baseline-office-image.json` and `bench/parity-gaps-office-image.json`; the rest run against `bench/baseline.json`. The nightly `bench-parity-quality`
`office` shard runs `document`, `data` and `cad` on 26.8 against `bench/baseline-office-image.json` and saves their reference measurements under the 26.8
runner fingerprint, which `parity-quality` restores through `./.github/actions/bench-ref-cache` (`office-fingerprint`). Nightly `bench-parity-speed` measures
the 12 non-office families (since `bench-parity-office-image` measures office speed on 26.8 in the worker image), and `bench-ab-speed` activates 26.8 and
the office baseline for `document`, `data` and `cad`. The runner's fonts are not the image's, so a row whose reference is the suite can read another reference value there: two rows did on the first run (`document/complex-script txt->pdf/cer`
with the reference at 0.86 % where the image had 2.79 %, and `cad/cad-text-alignments.dxf->svg/ink_recall` with the reference at 0.611 where the image had 0.583; ours did not move),
and `bench/baseline-office-image.json` holds the worse of the two environments for them.

## Reference parity

A conversion change merges only when it is at or above the reference tool in both quality and speed. `--parity` runs
the same corpus and cases, then judges every row against the reference tool itself instead of against our last
baseline. It also runs the baseline gate on what it measured, so a metric that got worse than our own baseline fails
with exit 1 whether or not it is behind the reference.

| Row | At or above the reference means |
|---|---|
| BD-rate (`bd_rate_*`) | ours is at most 0 (a negative BD-rate needs fewer bits at equal quality) |
| CER, word F1, loudness and true-peak drift | the metric's own direction: ours is no worse |
| Compression ratio, lossless size | ours is no larger |
| SSIM, PSNR, SNR, VMAF, bytes, bit rate of a lossy case | not worse at equal size; where the sizes differ the case is judged by its BD-rate (a lowered quality setting moves along the same rate-distortion curve and is not behind the reference) |
| Lossless exactness | ours is 1 |
| Throughput | the lower bound of the speed-ratio interval is at least `1 - SPEED_PARITY_TOLERANCE` (0.10) |

The row's own tolerance in `bench/rows.ts` is the measurement allowance and nothing more: a number worse than the
reference by no more than that passes, and the summary counts it as "within the measurement allowance".

**Speed** is decided by a paired test measured in the same job, never cached and never compared with a stored number.
Ours and the reference run alternately (the order flips every pair) after a warm-up (five rounds for light rows, since
our side runs in-process and its JIT needs them; one for video, OCR and office), and each pair gives the ratio of
reference time to our time. The interval is the sign-test interval of the median ratio, taken from the order
statistics of the sorted ratios (`bench/speed-parity.ts`): 95 percent coverage, no distribution assumption, no random
numbers. PASS when its lower bound is at least 0.90, FAIL when its upper bound is below 0.90, otherwise UNSTABLE: four
more pairs are added, up to 25 for light rows and 12 for video, OCR and office, and then (second cap) up to 50 and 36
(`SPEED_LIGHT_EXTENDED_MAX_PAIRS`, `SPEED_HEAVY_EXTENDED_MAX_PAIRS`; the interval is exact up to 64 pairs). The extension
is sequential sampling: only a row still undecided at the first cap pays for it, and it stops at the first decision. A
row still undecided at the last cap is a failure of this absolute rule, which the nightly run and a run without a base
(`--parity` without `--base-root`) apply to every row, and the pull request job applies to a row the base cannot run.

**Speed against the base of a change.** Since entry 123 of docs/policy-decisions.md no pull request job runs this
comparison; it runs on request, `gh workflow run nightly.yml --ref <branch> -f ab_base_ref=main` (`bench-ab-speed`), and
the paragraphs below describe the machinery it uses. A fixed line cannot be both stable and sensitive for a row whose
true ratio sits near it (issue #700, when the line was 0.97: a row at 0.98 straddled it at any cap, and an unchanged row failed by chance), so the
`parity speed` jobs of a pull request judge the change by what it did to the row, as performance gates that compare with the
base branch do. A job takes the first parent of the merge commit it tested as the base (not the event's base sha, which can be
older), checks it out beside the head (`ab-base`) with its own dependencies (its own `npm ci` when its lock file differs,
cached by the lock file's hash; a change of a dependency is measured), and measures three sides in every pair, in a rotating
order of the six permutations: the head and the base, each in a node process of its own started in its checkout
(`bench/ab-host.ts`, `bench/ab-child.ts`: its tsconfig, its `node_modules`, `BENCH_PRODUCT_ROOT` pointing at it), and the
reference, run by the benchmark's process, which does nothing else while a child works. Rows are matched by id (`bench/ab-host.ts`): a row a child does not time is a row it cannot run and is measured against the reference alone, and the row the child announced instead is kept for the benchmark's next request, so the processes never get out of step. Every speed row of a family runner names itself with `speedRowId` and loads the product through `importProduct` (`tests/bench-product.test.ts` checks both). The head and the base being
alike (two processes, two checkouts, one family runner) is what makes their ratio fair: measured with the base in the
benchmark's own process the ratio of two copies of one code was 0.97 on most image rows. Noise common to the three
samples of a pair (this runner, this minute) cancels in the head-to-base ratio. A row **fails** when

- the head is credibly more than `delta` slower than the base, `delta` being the row's own threshold from `AB_ROW_REGRESSION`
  (each with the noise that justifies it, none above the cap of 50 percent, `AB_REGRESSION_CAP`) and 10 percent
  (`AB_DEFAULT_REGRESSION`) for the rows that have none: the one-sided
  upper confidence bound of the median of base time / head time is below `1 / (1 + delta)`, and fresh pairs (as many
  as the first set, taken after it, in head and base processes started for the confirmation) show it too; or
- the base was at the reference (median reference time / base time at least 0.90) and the head is credibly below it (that
  bound for reference time / head time under 0.90), confirmed the same way; or
- the row is a tracked gap (`bench/parity-gaps.json`) and the level of its history (the median of its points, or the
  recorded ratio) times the median head-to-base ratio is under the floor or the prediction bound of that history: the history
  rule of the nightly run applies to what the change did, so a change that walks a gap down by less than `delta` at a time
  still cannot do it run after run.

**Acknowledging an intended slowdown.** A change that makes a speed row slower than its base on purpose (a trade for
output that matches the reference, say) lists the row in the `acceptedSlowdowns` section of `bench/parity-gaps.json`:

```json
"acceptedSlowdowns": [
  { "id": "image/photo-a.jpg->avif/throughput", "entry": 36, "reason": "one AV1 tile per image, as the reference encodes it" }
]
```

An entry names one speed row, the entry of `docs/policy-decisions.md` that records the trade-off (`entry`, a positive integer
whose `## <n>.` heading must exist; `readGaps` refuses the file otherwise) and a one-line
reason (`validateGaps` in `bench/parity-gaps.ts` refuses anything else, a second entry for a row, a row that is also a
tracked gap, and more than `MAX_ACCEPTED_SLOWDOWNS` (16) entries). It turns `speed-slower-than-base` into
`speed-slowdown-acknowledged` (a pass, listed under ACKNOWLEDGED SLOWDOWNS) only while the head is not credibly below the
reference: the same bound and confirmation as `speed-lost-parity`, without asking whether the base was at the reference. A
head below the reference fails as before, and a row without an entry is judged as before. The entry is **single-use**: it
applies only while the gap file of the base (`--base-gaps`) does not hold it (same row, same `entry`; rewording the reason does
not make an entry new), so once the change has merged it excuses nothing, not even a later change that slows the row. A run
reports such an entry, and a new one it did not need (the head is not credibly slower than the base), as
`acknowledgement-unused` under ACKNOWLEDGEMENTS NOT NEEDED, a pass like `tracked-now-at-parity`: remove it in the next bench
change. A new entry for a row of the shard that the run did not time against the base fails as `acknowledgement-not-backed`.
Without `--base-gaps` no entry applies. Entry 92 of `docs/policy-decisions.md` records the rule.

The bound is the exact sign-test bound (the order statistic x(n + 1 - k), Conover section 3.2) at the error rate
`AB_FAMILYWISE_ALPHA / AB_ROW_BUDGET` = 0.01 / 50 = 0.0002 per row (Bonferroni), so a run of up to 50 rows of unchanged
code fails with a probability under 1 percent; the confirmation is taken at 0.01 and makes a failure need independent
sets, because noise comes in bursts of minutes on a shared runner and one set of pairs can be shifted by one.

**The confirmation runs in new processes.** All pairs of a row are timed in the same two processes, and a process carries an
offset of its own (what it timed before, its heap and compiled code, the core it runs on) that moves every sample of it the
same way; the bound counts the pairs as independent and cannot see it. A confirmation in the same processes agrees with the
first set because it shares the offset (the same commit as its own base failed the compression rows `bz2->tar` and `tar->tar.bz2` in 4 of 20 runs
on the Linux testbed, every time confirmed). So the confirmation of a failing row starts `AB_CONFIRM_PROCESS_PAIRS` (2) new
pairs of head and base processes, one pair after the other, the version that starts first alternating (`AbHost.fresh` in
`bench/ab-host.ts`, `freshStarter` in `bench/speed-timing.ts`). A new process is let through the rows that were timed
already (it prepares each one and times none), is warmed up as the first processes were, and then takes as many pairs as
the first set, against the reference of the benchmark's process. The row fails only when every new pair shows the slowdown
at the confirmation error rate, so an offset of the first two processes is in none of them and a slowdown of the code is in
all. Nothing is measured while the processes start and replay the rows before, so that time is not charged to
`AB_EXTRA_BUDGET_MS`; the time of the confirmation pairs is. The first pairs, the bound, the thresholds and the pair
counts are as before (rationale and measurements: `docs/policy-decisions.md`, entry 17). The first
pairs are fixed, a whole number of cycles of the six orders so that every order runs equally often: 24 for light rows and 18
for video, OCR and office rows (ranks 4 and 2 at that error rate), no peeking.

**Extra pairs and the time of the job.** The job is a matrix, one `parity speed (<family>)` shard per changed family, in
parallel (`bench_families_json` of the `changes` job), so the wall time of a pull request is that of its slowest family and
not the sum of all of them. A row whose first pairs leave it undecided (its lower bound under its slowdown line and its upper
bound over it: it could still turn out slower than its threshold, or not) gets six more pairs at a time, up to
`AB_MAX_PAIRS` = 240, while the extra measuring time of its shard (`AB_EXTRA_BUDGET_MS`, 4 minutes) lasts; the budget is one
per shard, shared by its rows in the order of the benchmark, and the confirmation sets of failing rows are charged to it. A
row the first pairs decide (credibly not slower than its threshold, or credibly slower) gets none: more pairs cannot make it
fail. The width of the bound does not depend on whether the head is slower, so extending does not change the error rate.
Everything else passes: a row below the reference that the base was already below is the standing gap the nightly run
reports, not a failure of this change. A row the base cannot run (a new capability) is measured against the reference alone,
as above, and marked `abFallback` in the report.

**A change cannot loosen the gate that judges it.** The files that decide a speed row (`GATE_FILES` in
`scripts/ci-parity-base-gate.mjs`) are taken from the base commit before the job measures (`ci.yml`, "Use the gate of the
base"): the verdict, its exit code and its thresholds (`judge.ts`, `parity.ts`, `gate.ts`, `speed-config.ts`,
`speed-parity.ts`, `speed-history.ts`, `ab-config.ts`, `ab-speed.ts`), how a speed row is timed and built
(`speed-timing.ts`, `speed-rows.ts`, the A/B host, child core and protocol, `product.ts`), the shape of a row a verdict can
read (`report-schema.ts`) and the helpers under them (`stats.ts`, `errors.ts`, `parity-gaps.ts`). What a family defines stays
the change's, as a change that adds a family or a row is measured with it: the family runners, `rows.ts` (the metric specs),
`config.ts`, `context.ts`, `report.ts` (the family names), `run.ts`, the corpus and the baseline; each of them delegates the
parts that judge or time to a gate file, so a change to them cannot move a threshold, a bound or a row's verdict. A row of the
change that the base does not know is judged by the absolute rule, and a gate file the base lacks is the change's own (the
change that introduces it is judged by it). The job fails when the base's gate does not fit the change's tree (`tsc` over
`bench/` and `scripts/`).

A change that needs another interface of the gate files (a renamed export, a new field the family runners read) lands in two
steps: the pull request that changes the gate files, judged by the gate of its base, and then the one that uses the new
interface, judged by the gate the first one merged. The `tsc` message of the job says so. `ab-base/` is a checkout of the base
commit and is excluded from `tsconfig.json` and `vitest.config.ts` and ignored by git, so neither the type check, the tests nor
the linter read it. (The workflow file of a pull request is the pull request's own, which GitHub runs; that is the limit of
what a check inside the repository can do.)

**What it measures on the CI runner** (nightly dispatch `ab_base_ref` with the commit under test as its own base, runs
38037770394 and 38038913260, two measurements of 40 speed rows, `bench/ab-noise-samples.json`; `npx tsx
bench/replay-speed-reports.ts --noise-out bench/ab-noise-samples.json <artifact>` regenerates it):

- No false failure: 0 failing rows of 80 row-measurements with the per-row thresholds (`npx tsx bench/replay-speed-reports.ts
  <artifact>`; the run before, with the earlier design, 0 of 80 as well). The bias of the comparison is nil: the mean of
  the log of the head-to-base median over the rows is +0.009 (run 38038913260; -0.006 and +0.002 in the two runs before),
  except `document/rich-structure.docx->odt`, which two copies of one code differ on by +0.17 in log terms, which is why that row
  is nightly-only. The earlier design, the head in the benchmark's process, gave -0.020 and failed
  `document/rich-structure.docx->odt` once with a median of 0.664; that is why the head runs in its own process and a failure
  needs a second set of pairs.
- The noise of the comparison (standard deviation of the log of the pair ratios): median 0.039, 90th percentile 0.136, worst
  0.230 in run 38038913260 (0.039, 0.181 and 0.315 in run 38037770394, whose 14 reports `bench/ab-noise-samples.json` holds
  and the thresholds derive from); the office conversions, `mixed.zst->tar` and `mixed.tar->7z` are the noisy rows.
- Extra pairs: none were taken for the unchanged code (80 of 80 row-measurements decided on the first 24 or 18 pairs: with
  its own threshold a row whose lower bound is over its slowdown line is credibly not slower, and nothing more is measured),
  so the shards ran on the first pairs alone. A change that makes a row slower, or that leaves it undecided, spends its
  shard's 4 minutes on that row.
- Wall time of a shard (the `bench-ab-speed (family)` job of run 38038913260, two measurements of the family back to back,
  minutes for the measuring step; one measurement is half): image 4.4, document 5.8, video 3.0, audio 2.3, compression 1.1,
  ocr 1.0, pdf-ops 0.8; the jobs took 5.9, 7.4, 4.6, 3.8, 2.6, 2.5 and 2.3 including checkout, dependencies and tools. One
  measurement of the slowest family, the document shard, is therefore about 3 minutes of measuring and 4.5 of job, and
  the extra budget adds at most 4 more: under the 11 minutes of the rest of CI. (Run 38037770394, with all rows
  extended: image 6.9, document 10.9 minutes per job for two measurements; the whole job before sharding took 19.7 minutes
  per measurement.)

**Nightly-only rows.** A threshold above 50 percent says little about a change (a row that must get 1.5 times slower to
be noticed is not guarded by a pull request), so no row has one: a row whose noise needs more than the cap
(`AB_NIGHTLY_ONLY` in `bench/ab-config.ts`, each with its noise, the run that measured it and why) is not judged on a pull
request. The `parity speed` job times it with one cycle of six pairs for the report, gives it no extra pairs and no
confirmation set, and its verdict passes it as `speed-nightly-only`; the nightly run, which judges every row against the
reference alone, still guards it (and so does the tracked-gap history of `compression/mixed.tar->7z`). 7 of the 40 speed
rows are nightly-only and 33 are gated on a pull request:

| Nightly-only row | Noise | Threshold it would need |
|---|---|---|
| document/rich-structure.docx->html/throughput | 0.196 | more than 125% |
| document/rich-structure.docx->odt/throughput | 0.136 | more than 125% (biased by +0.17 in log terms: two copies of one code differ systematically on it) |
| document/rich-structure.docx->epub/throughput | 0.197 | more than 125% |
| document/noori.hwp->txt/throughput | 0.181 | 106.3% |
| document/pdf-structure->docx/throughput | 0.187 | 125% |
| compression/mixed.tar->7z/throughput | 0.315 | more than 125% |
| compression/mixed.zst->tar/throughput | 0.122 | 56.3% |

Detection by simulation, per gated row, with the measured noise of that row, one extra budget per family shared by the gated
rows of the family in the order of the benchmark (a nightly-only row takes none), 300 trials per row (`npx tsx
bench/simulate-speed-gate.ts --noise bench/ab-noise-samples.json --row-trials 300`; `--derive` finds the thresholds below).
The threshold of a row is the smallest at which a head 1.5 times that much slower fails in at least 95 percent of the
trials; a row with the default threshold had a noise small enough for 10 percent. Unchanged code fails 0 percent on every
row.

| Row | Noise | Threshold | Unchanged fails | At the threshold fails | At 1.5 times the threshold fails |
|---|---|---|---|---|---|
| image/photo-a.jpg->webp/throughput | 0.023 | 10.0% | 0.0% | 0.3% | 100.0% |
| image/photo-a.jpg->avif/throughput | 0.033 | 10.0% | 0.0% | 0.0% | 98.0% |
| image/photo-a.jpg->jpg/throughput | 0.040 | 12.5% | 0.0% | 0.0% | 97.0% |
| image/photo-b.png->webp/throughput | 0.015 | 10.0% | 0.0% | 0.0% | 100.0% |
| image/photo-b.png->avif/throughput | 0.021 | 10.0% | 0.0% | 2.0% | 100.0% |
| image/photo-b.png->jpg/throughput | 0.037 | 10.0% | 0.0% | 0.0% | 96.7% |
| image/screenshot.png->webp/throughput | 0.025 | 10.0% | 0.0% | 0.0% | 100.0% |
| image/screenshot.png->avif/throughput | 0.025 | 10.0% | 0.0% | 0.0% | 100.0% |
| image/screenshot.png->jpg/throughput | 0.042 | 10.0% | 0.0% | 0.0% | 99.3% |
| image/lineart.png->webp/throughput | 0.018 | 10.0% | 0.0% | 0.0% | 100.0% |
| image/lineart.png->avif/throughput | 0.033 | 10.0% | 0.0% | 0.0% | 97.3% |
| image/lineart.png->jpg/throughput | 0.034 | 10.0% | 0.0% | 0.0% | 99.7% |
| video/clip.mp4->h264/throughput | 0.031 | 10.0% | 0.0% | 0.0% | 99.3% |
| video/clip.mp4->hevc/throughput | 0.020 | 10.0% | 0.0% | 0.0% | 100.0% |
| video/clip.mp4->vp9/throughput | 0.029 | 10.0% | 0.0% | 0.0% | 96.0% |
| audio/music.wav->opus/throughput | 0.035 | 10.0% | 0.0% | 0.0% | 95.7% |
| audio/music.wav->aac/throughput | 0.032 | 10.0% | 0.0% | 0.0% | 99.3% |
| audio/music.wav->flac/throughput | 0.031 | 10.0% | 0.0% | 0.0% | 98.3% |
| audio/speech.wav->opus/throughput | 0.020 | 10.0% | 0.0% | 0.0% | 100.0% |
| audio/speech.wav->aac/throughput | 0.023 | 10.0% | 0.0% | 0.0% | 100.0% |
| audio/speech.wav->flac/throughput | 0.045 | 10.0% | 0.0% | 0.0% | 96.0% |
| ocr/scan.png->pdf/throughput | 0.039 | 15.0% | 0.0% | 0.0% | 97.7% |
| document/report.docx->pdf/throughput | 0.057 | 20.0% | 0.0% | 0.0% | 96.3% |
| document/rich-structure.docx->pdf/throughput | 0.048 | 17.5% | 0.0% | 0.0% | 96.7% |
| document/pdf-text->txt/throughput | 0.029 | 10.0% | 0.0% | 0.0% | 98.3% |
| document/complex-script txt->pdf/throughput | 0.056 | 22.5% | 0.0% | 0.0% | 96.3% |
| compression/mixed.tar->zst/throughput | 0.054 | 15.0% | 0.0% | 0.0% | 95.0% |
| compression/mixed.xz->tar/throughput | 0.074 | 20.0% | 0.0% | 0.7% | 96.3% |
| compression/mixed.7z->tar/throughput | 0.116 | 42.5% | 0.0% | 0.0% | 95.3% |
| pdf-ops/merge.pdf->pdf/throughput | 0.105 | 22.5% | 0.0% | 43.7% | 95.0% |
| pdf-ops/watermark.pdf->pdf/throughput | 0.079 | 30.0% | 0.0% | 0.0% | 96.7% |
| pdf-ops/protect.pdf->pdf/throughput | 0.061 | 20.0% | 0.0% | 0.0% | 96.0% |
| pdf-ops/decrypt.pdf->pdf/throughput | 0.079 | 22.5% | 0.0% | 0.7% | 96.3% |

All 33 gated rows fail a head 1.5 times their threshold slower in at least 95 percent of the trials, and none fails
unchanged code in more than 1 percent (0 percent on every row). `pdf-ops/merge.pdf->pdf` fails 43.7 percent at exactly its
threshold: a head at the threshold is what the bound cannot decide, which is why the table also gives 1.5 times.

Detection by size, from the simulation with a quiet row (2 percent noise per sample, 1000 trials; the percentages are the
head's extra time over the base's):

| Rows | 0 to 10% | 15% | 20% | 30% |
|---|---|---|---|---|
| light, A/B gate fails | 0.0% | 96.3% | 100% | 100% |
| heavy, A/B gate fails (18 pairs, no extra) | 0.0% | 70.1% | 99.9% | 100% |
| absolute gate (the head against the reference alone), a row at parity | 0.0% light, 0.3% heavy | | | |
| absolute gate, a row at 0.98 | 42.3% light, 56.2% heavy | | | |

A row that needs a 10 percent slowdown seen asks for its own threshold: 5 percent detects a 10 percent slowdown in at least 95
percent of the light trials (`tests/bench-speed-gate-rate.test.ts`). The rows whose noise is too large for a slowdown of 15 to
20 percent are listed by `bench/ab-noise-samples.json`; making them quieter (pinned CPUs, fewer processes on the runner) is the
way to guard them closer.

**Minimum sample duration.** A timed sample of either side lasts at least `SPEED_MIN_SAMPLE_MS` (50 ms). Before the
timed pairs, the warm-up rounds of a row are timed; the fastest single call of each side sets the number of back-to-back
calls per sample, `ceil(50 / fastest call)` with at least 1 and at most `SPEED_MAX_SAMPLE_REPEATS` (1000), and each sample is
the mean per call (`calibrateRepeats` in `bench/speed-parity.ts`). The fastest call is taken because it is the one least
disturbed by the machine, which makes the count the safest. A row whose calls already last 50 ms, such as video, OCR and
office conversions, runs one call per sample; a row of a millisecond, such as `document/pdf-text->txt`, runs 50 calls, so
timer resolution and scheduler jitter are a small share of every sample instead of deciding the pair. The least calls
of ours a family asks for (`ctx.time(..., oursRepeats)`, `IN_PROCESS_REPEATS`) still apply. The log of a parity run
says which rows were batched. Batching cuts noise; it cannot decide a row whose true ratio sits at the pass line, and
such a row is tracked in `bench/parity-gaps.json`.

**Quality** of the reference side is deterministic for fixed tool versions, so it is cached in `.bench-cache/`
(ignored by version control), keyed on the reference tool names and versions, the content hash of every corpus file, the
settings and a hash of the harness code that takes the measurement (`bench/ref-cache.ts`). A changed key is a miss,
never a stale hit; an entry that fails its checksum or schema is reported, measured again and overwritten.
`--no-ref-cache` turns the cache off and `--cache-dir` moves it. CI restores it with `actions/cache`, keyed on
`--print-tool-fingerprint` and the corpus manifest; the nightly run is the only writer.

**`--quick`** measures a representative subset per family, listed as `QUICK_SUBSET` in `bench/config.ts`: the image
cases `photo-a.jpg->webp`, `photo-b.png->avif` (photographs, 4:2:0, the image library), `screenshot.png->avif` (graphics, 4:2:0, the library's command-line encoder),
`lineart.png->avif` (grey, 4:0:0), `lineart.png->jpg` and `lineart.png->webp`, so every target format and AVIF encoder path
has a quality row (`tests/bench-quick-subset.test.ts`); the video cases for H.264 and VP9; the audio
cases `music.wav->opus`, `speech.wav->aac` and `music.wav->flac`; and every case of OCR, office, compression, PDF operations, data, ebooks, fonts, CAD, RAW and vector graphics, which
are one case or seconds each. The per-push quality gate uses it; the nightly run measures everything.

**Which families a pull request runs** is decided by `bench/family-map.json`: each path under `src/lib/conversions/`,
`src/lib/workers/` and `src/worker/`, and the two graph files `src/lib/jobs/artifact-helpers.ts` (PDF merge, pdf-ops) and `src/lib/queue/graph/node-executor.ts` (dispatches every node, so every family), maps to a family (`scripts/ci-parity-families.mjs`, which the `changes` job of
`ci.yml` runs). Shared code (the dispatcher, the worker pool, the sandbox) maps to every benchmarked family, and so does what every
conversion runs on: the tool runner `src/lib/security/process-sandbox.ts`, `package.json` and `package-lock.json`, the
Dockerfiles, the seccomp profiles and `.github/actions/ci-setup/` (the SVG sanitizer maps to image). A path in
that scope that no rule covers fails the `changes` job, so a new file cannot escape the gate. A path that maps to a
family with `"bench": null` fails with "add reference-compared
bench rows for <family>" until the same change adds a runner in `bench/families/` and sets the family's `bench` to its
own name.

The benchmark's own files are mapped too, so a change to what measures or judges cannot skip the measurement: a family's
runner and helpers (`bench/families/<family>.ts`, `bench/pdf-stamp.ts`, `bench/structure-*.ts`, `bench/bd-rate.ts`, ...) map to
that family; the harness, the gate, the map, the corpus, `scripts/ci-parity-*.mjs` and `ci.yml` map to every family;
`bench/baseline.json` and `bench/parity-gaps.json` map to the families of the rows whose entries changed against the base
(`PR_BASE_SHA`; every family when the base cannot be read or a row names an unknown family).

A known-gap entry a pull request adds or edits is checked against that pull request's own speed run: the `parity speed` job
passes the base's `bench/parity-gaps.json` as `--base-gaps`, and the recorded ratio and every new history point (which must
carry the commit of a CI run) have to lie within the speed-ratio interval the job measured for the row, widened by
`GAP_BACKING_LOG_MARGIN`. A made-up entry fails with `gap-not-backed`; an entry the base already holds is not rechecked. A shard checks the entries of the family of its `--family` argument only (`run.ts` parses the argument and is the change's own file, so the judge of the base receives the head's value; an empty list counts as every family, and neither the `families` field nor the rows of the report say which family a shard is); the shard of another family checks that family's entries, and a family that emitted no rows is refused as unmeasured. The `changes` job fails when a changed entry's family has no shard in the run (`scripts/ci-parity-shards.mjs`, reading the base's family map and gap file). A row
measured against the base (above) was timed from a lighter benchmark process than the history, whose reference ratio is not
the same number for rows that are mostly a spawn (`mixed.tar->zst` 0.33 against 0.60, `document/pdf-text->txt` 0.59 against 1.2); for
such a row only the form of a changed entry is checked (a history point needs the commit of its run), and the history rule
applies to what the change did to the row.

**Known gaps and the staged rollout.** Every quality and speed row currently meets the reference (`bench/parity-gaps.json`
holds `gaps: []` and `acceptedSlowdowns: []`). When a future regression or newly introduced row cannot immediately match the
reference, `bench/parity-gaps.json` provides a staged tracking ratchet:

- *Quality is immediate.* Every quality row of a touched family must be at or above the reference, unless an entry in
  `bench/parity-gaps.json` tracks it (next bullet group). An unlisted row below the reference fails.
- *A quality row that is listed is "tracked" at a recorded value.* The entry has `ratio: null`, the policy `entry`, the `recorded`
  value of the row and the `reference` value then. The row's own direction and allowance judge it: not worse than `recorded`
  by more than the allowance passes (`TRACK`); worse fails (`tracked-worse-than-recorded`); better but still below the
  reference fails too (`tracked-better-than-recorded`: set `recorded` to the new value, so the ratchet tightens and a lenient
  record cannot stay); a row that passes the normal rule is reported (`DONE`) and its entry is removed. The entry excuses no
  other row, and a run that is about the row (its family, `--quick` subset and `--quality-only`/`--speed-only` scope, as the
  baseline gate counts them) fails with `gap-row-missing` when the report lacks it. An entry a pull request adds or edits is
  backed by the base's `bench/baseline.json` (`--base-gaps` and `--base-baseline`, read from the first parent of the tested
  merge by the quality job): for a row that baseline holds, `recorded` may not be worse than its value by more than that
  entry's own allowance, or the entry fails with `gap-not-backed`; a row the base does not baseline is new and is allowed.
- *A speed row that is not listed* has to pass the sign-test rule outright.
- *A speed row that is listed is "tracked".* Being below the reference does not fail it, but it fails when its median gets
  slower than its own history predicts or falls 35 percent under the median of its history (next section). A tracked row that now passes the normal rule is reported as
  "now at parity: remove it from bench/parity-gaps.json". A row already at parity is not tracked and has to keep its
  interval lower bound at or above 0.90 in the same job, unchanged.
- *Every tracked entry names the policy entry that records it* (`entry` is required, a positive integer, and `readGaps` refuses a number with no `## <n>.` heading in `docs/policy-decisions.md`; the repository has no issues). Speed entries carry
  the latest CI-measured `ratio` for display and a `history` of the ratios of the latest runs; remove the entry when
  the row reaches parity.

**The boundary of a tracked row.** A tracked row used to fail when its ratio fell 3 percent under one recorded number;
on a shared runner the same code moves a ratio by 5 to 10 percent between nights, so that rule failed on noise. The
boundary is now taken from the row's history, the way a regression is separated from run-to-run variation in
continuous benchmarking (`bench/speed-history.ts`):

- `bench/parity-gaps.json` keeps, per tracked row, the median speed ratios of the latest `SPEED_HISTORY_MAX_POINTS` (10)
  CI runs as `history: [{ ratio, at }]`, oldest first, with `at` the run's report time. Only `bench:refresh-speed --write`
  writes it, and only from reports measured on the runner (the nightly `bench-speed-results` artifact or the
  `parity-speed-results` artifact of a pull request); a laptop measurement cannot enter it, and refreshing the same
  report twice adds nothing.
- With the n historical ratios r_i, take x_i = ln r_i (ratios combine multiplicatively), their mean m and sample standard
  deviation s. A new measurement is predicted, with 99 percent one-sided confidence (`SPEED_HISTORY_CONFIDENCE`), to be
  above `exp(m - t * s * sqrt(1 + 1/n))`, where t is the Student's t quantile with n - 1 degrees of freedom (2.82 at
  ten runs, 3.75 at five, 6.96 at three). This is a one-sided prediction bound for one new observation, not a bound on the
  mean, so it includes the run-to-run variance of the runner.
- The row fails when its **median** (the number the history stores, and the one the bound predicts) is below that bound.
  The interval of the job's own pairs decides only whether the row passes the normal rule; its upper end, which for a
  heavy row can be a single lucky pair, is not used.
- **The floor.** The bound alone admits a large slowdown whenever a history is noisy, so a tracked row also fails when
  its median is below `SPEED_GAP_FLOOR` (0.65) times the median of its history since the last step, whichever limit is
  higher. The number comes from the runner: over three nightly runs of unchanged code the log ratio of a row moved by a
  standard deviation of 0.108 per run, the worst fall between two runs was 31 percent and the fifth percentile 24 percent,
  and a whole run is fast or slow together. A floor of 85 percent of the latest point failed 7 of 17 rows on the next
  run, so the level is the history's median (one lucky run does not set it) and the share is 65 percent, which still
  fails a halving of a speed.
- With fewer than `SPEED_HISTORY_MIN_POINTS` (3) runs there is no bound, and the floor is the only limit: a row with no
  history is held to 65 percent of its recorded `ratio`. A run that ended undecided at the cap counts the same way, by its
  median; the pass line of 0.90 is not used for a tracked row.
- **A history restarts at a step.** A speed-up that lands on main puts the older points on the wrong side of a code
  change, and their spread then measures the change, not the runner. A run more than `SPEED_STEP_FACTOR` (1.6) times the
  geometric mean of the history, or above the upper edge of its 99 percent prediction interval (the spread no lower than
  `SPEED_HISTORY_MIN_LOG_SPREAD`, 0.11), is a step up: the history restarts at that run. A drop never restarts it.
  `bench:refresh-speed -- --reseed --write` applies this to the histories on file.
- Each point keeps the commit its report was measured at.
- A tracked row's `ratio` field is the latest point rounded down, kept for display and for the gap note.

The report has separate sections: failing rows, tracked rows (with entry, ratio and interval), rows now at parity, then
the rows at or above the reference and the rows not evaluated.

**No exemption** (`scripts/ci-parity-policy.mjs`): a row below the reference, a metric worse than our own baseline, a
run without strict mode or a failed benchmark fails the job. The job opens no issue and posts no comment; the rows are in
the job summary.

`ci.yml` wires this into `verify`: `parity-quality` runs on every push to `main` that changes a conversion family, compared
with the commit the push replaces. Speed parity is not measured there (docs/policy-decisions.md, entry 123): the nightly
workflow runs the full parity benchmark on every family and case on `main`, and a failing night is a failed run in
Actions, which GitHub emails to the owner.

## Refreshing recorded numbers from CI

Speed depends on the machine, so the speed ratios in `bench/baseline.json` and `bench/parity-gaps.json`, and the
per-part durations in `.github/ci/conformance-durations.json`, are recorded from a CI run and never from a laptop.

**Speed ratios.** The nightly workflow's `bench-parity-speed` job measures every non-office throughput row on the runner
(office speed parity runs on LibreOffice 26.8 inside the worker image in `bench-parity-office-image`) and keeps
the report as the `bench-speed-results` artifact for 30 days. The job summary also lists what a refresh would change. To
refresh:

```sh
gh workflow run nightly.yml --ref <branch>        # main once merged
gh run download <run id> -n bench-speed-results -D speed-results
npm run bench:refresh-speed -- speed-results            # dry run: prints every change
npm run bench:refresh-speed -- --write speed-results    # rewrites baseline.json and parity-gaps.json
```

The command takes only reports measured on Linux under `ORACLE_STRICT_MODE=1` by a `--parity` run, without an injected
regression, by a schedule, workflow_dispatch or push run of `main` (the report records its commit, branch and event);
anything else is exit 2, so a pull request's regressed report cannot lower the bound of later pull requests. A branch that
refreshes its own numbers before it merges names itself with `--allow-branch <branch>`. It sets the baseline `ratio` of every measured speed row (informational, see "Gate"), adds the median of each tracked
gap's interval to its `history` (four decimals, the latest ten runs since the last step, ordered by the report's time, with the commit), and sets the
gap's `ratio` to the latest point rounded down to two decimals (a note it generated is rewritten with it; a note written
by hand stays). Run it once per report: `bench:refresh-speed -- --write <run 1 artifact>`, then `... <run 2 artifact>`. A row whose interval was still undecided at the cap keeps its baseline ratio, but its median joins the history. A tracked row that now
passes is listed, not removed: delete its entry by hand in the same commit. Review the diff before committing.

**Conformance durations.** Each part of the `conformance` job uploads `conformance-durations-<part>` (14 days):

```sh
gh run download <run id> -p 'conformance-durations-*' -D conformance-durations
node scripts/ci-conformance-parts.mjs --update conformance-durations/*/conformance-part-*.json
node scripts/ci-conformance-parts.mjs --summary 10    # planned load per part, to check the balance
```

## Real-world corpus

`npm run bench:realworld` runs thousands of real files through the conversions users can request, to find crashes,
hangs and broken outputs that hand-authored fixtures miss. It runs nightly in ten shards (`.github/workflows/nightly.yml`).

```sh
npm run bench:realworld -- run --shard 1/10 [--per-file 3] [--workers N] [--deadline-ms 180000] [--limit 50] [--sources a,b]
npm run bench:realworld -- merge --out realworld-results realworld-shard-*.json [--update-baseline]
```

- **Corpus:** `bench/realworld/manifest.json` lists every file's origin, size, SHA-256 and the licence statement of its
  source. Files are never committed; the runner downloads them (single ZIP entries are read with range requests),
  checks each digest and caches them in `~/.cache/easyconvert-realworld`. `scripts/realworld-manifest.ts` rebuilds the
  manifest deterministically. A file that holds no content (an empty sheet, a body with no text) carries `emptyInput` and
  the reason it is empty, read with a tool other than the converter; only such a file may convert to zero bytes, and the
  rebuild keeps the mark while the file's digest is unchanged. The rebuild also keeps every source it does not generate:
  the hand-picked format samples below.
- **Format samples:** every input format of the registry has at least three real sample files in the corpus manifests, or
  an entry in `bench/realworld/format-coverage-exceptions.json` with the reason and the sources searched
  (`tests/corpus-format-coverage.test.ts`; `npx tsx bench/realworld/format-coverage.ts` prints the table). The licence and
  address of every source are in `bench/realworld/PROVENANCE.md`. `--sources a,b` runs only the files of the named
  sources, for example the format samples of a change.
- **Jobs:** each file goes through `--per-file` of its format's advertised targets, rotating so that the corpus covers
  every pair. Jobs run in child processes with a deadline and a heap cap. The deadline is the one the converter holds the job to; a job
  that has not answered 10 s after it (`ANSWER_GRACE_MS`) kills its process group and every process below it.
- **Verdicts:** `ok`; `refused` (a typed error the API answers with 4xx or 503); `crash` (anything the API would answer
  with 500, or a dead job server); `hang` (no answer 10 s after the deadline the converter holds the job to, so a conversion that ran to that deadline and refused it is `refused`); `bad-output` (empty, wrong magic bytes, or refused by
  `pdfinfo` or ImageMagick `identify`).
- **Gate:** any crash, hang or bad output fails, and so does a pair whose refusal rate grew more than 2 points over
  `bench/realworld/baseline.json` (pairs with at least 20 jobs).
  A file whose source host cannot be reached (after the fetch retries) is written to the shard report's `unavailable`
  list, is not judged, and is listed under "Sources unreachable" in `corpus.md`. The gate still passes while at most
  1% of the run's files and at most 10 files are unreachable (`MAX_UNAVAILABLE_SHARE`, `MAX_UNAVAILABLE_FILES` in
  `bench/realworld/report.ts`); above either bound it fails. A file whose bytes differ from the manifest digest is also
  listed as unreachable. The regression corpus (`bench:regression`) applies the same bound.
- **Triage:** reduce each failing file to a minimal input, commit it under `tests/fixtures/regressions/` with a failing
  test, then fix the reader.

## Regression corpus

`npm run bench:regression` runs about 20,000 office and PDF files through the conversions, to find the crashes, hangs and bad
outputs that a corpus of thousands misses, and to catch a conversion that worked and no longer does (#780, QA decision 2026-10-17).
The open document engines test their import and export against corpora of this size; this is ours, drawn from the public
government documents corpus and the web-crawl PDF corpus. Its sources, licence statements and selection rules are in
`bench/realworld/PROVENANCE.md` (Regression corpus), the policy in `docs/policy-decisions.md` (entry 37).

```sh
npm run bench:regression -- stats
npm run bench:regression -- run --mode full|nightly --shard 1/16 [--date YYYY-MM-DD] [--per-file 1] [--limit 40] [--out FILE]
npm run bench:regression -- merge --out regression-results [--previous corpus.json] [--record-failures] regression-shard-*.json
npx tsx scripts/regression-corpus-manifest.ts index|profile|select --work DIR
```

- **Corpus:** `bench/realworld/regression-manifest.json` holds one file per line (id, format, archive, entry, offsets, size, SHA-256,
  producer). Nothing is committed: a shard reads each file out of the publisher's ZIP archive with range requests, checks its
  digest, judges it and deletes it, in batches of 200 files, so a runner never holds more than two batches. A file whose bytes differ
  from the manifest, or that the host does not serve, is listed as unavailable, fails the run and is not judged; the others are.
  The manifest holds 19,996 files, 23.5 GB: 14,996 from the government corpus (doc 3,996, xls 3,300, ppt 2,400, pps 397,
  docx 162, xlsx 37, pptx 204, pdf 4,500) and 5,000 PDFs of the crawl, in 1,352 combinations of format and producer class
  (1,325 of them PDF producers; the office files of the government corpus come from a handful of applications). `npm run bench:regression -- stats` prints the table.
- **Strata:** the draw takes the same number of files from every combination of format, producing application and size class, so a
  rare producer is present in full (`scripts/regression-corpus-manifest.ts` rebuilds the manifest deterministically in three
  resumable steps; the producer is read from the file's own metadata).
- **Jobs:** each file goes through one target of its format's advertised list, chosen by the hash of the file's id, so the pair of a
  file does not change when the corpus grows or when only part of it runs.
- **Schedule** (`.github/workflows/regression-corpus.yml`): on Sunday the whole corpus runs as 16 shards (about 26 minutes of
  conversion each at 3.7 s a job on 3 workers: 3.1 s from the times of the real-world run for this mix, 3.65 s measured in a trial of 3,600 jobs on the CI runner; 60 minutes at most); on the other six days a seventh of it runs as 8 shards,
  the seventh chosen by the date (the hash of the id modulo 7 against the days since 1970-01-01 modulo 7), so seven nights cover the
  corpus once. Every night also runs the canary: one file of every format and producer class, and every file listed in
  `bench/realworld/regression/failed-before.json`. `merge --record-failures` adds the files that failed in a run to that list; it is
  a reviewed commit. A failed run is a failed run in Actions; the run summary lists each file by verdict.
- **Verdicts and gate:** as for the real-world corpus (crash, hang, bad output, refusal), and also against the last full run on
  `main`: the merge job downloads its result set (the `regression-baseline` artifact, kept 90 days) and any job that was `ok`
  there and is not now is listed under "Converted before, not now" and fails the run, even when no reference tool can open the file.
  A job that crashed or was refused in both runs is not a regression. Without an earlier full run (the first one, or after 90 days
  without one) the run says so and judges the verdicts alone. The baseline is up to a week old, so a regression stays flagged on each
  night until the next Sunday run records it as the new baseline; by then it has to be fixed or listed.
- **Known failures:** `bench/realworld/regression/known-failures.json`, entries as for the real-world corpus (pair, verdict, a
  pattern of the detail, the corpus file where it applies, the issue that tracks the fix). A tracked failure, and a regression it
  explains, is reported but does not fail the run; an entry without an issue is refused when the list is read.
- **Triage:** as for the real-world corpus; the run summary lists each failing file with its pair, producer class and detail, and the
  non-ok jobs by format and producer class.

## Production probe

`npx tsx bench/production/run.ts` converts real sample files through the live service (`https://convert.aquilaxk.site`) with the QA account's API key and
judges what comes back; `bench/production/PROVENANCE.md` records where its parts come from and `docs/policy-decisions.md`, entry 516, the decisions
behind it. `.github/workflows/production-probe.yml` runs it every day at 19:13 UTC (the daily set: 66 pairs, 4 to 6 for each source category) and every
Sunday at 17:41 UTC (every advertised pair, one sample per source format), and by hand with `mode`, `pairs` and `limit`.

| Command | Effect |
|---|---|
| `EASYCONVERT_PROD_PROBE_API_KEY=... npx tsx bench/production/run.ts --mode daily` | The daily set, one request at a time. Without the variable the run exits 2 before any request. Writes `probe-results/production-probe.json` and `.md`. Exit 0 gate passed, 1 gate failed or the run stopped before it finished, 2 it could not start. |
| `... --mode weekly` | Every pair `GET /api/formats` of production advertises, two requests at a time, 150 minutes at most. |
| `... --pairs png->pdf,docx->pdf,mp3->wav --limit 3` | A manual run of those pairs (the first 3). `--async` queues each conversion (`Prefer: respond-async`) and polls the job; `--concurrency 2` is the most. |
| `... --update-baseline` | After a run that was not stopped, merge its pairs into `bench/production/baseline.json`. |
| `npx tsx bench/production/run.ts --baseline-from-report probe-results/production-probe.json` | The same from a saved report (the artifact of a workflow run), without a key and without a request. |

Each job records the pair, the sample (its corpus id or fixture path and size), the HTTP status, the time of upload, convert and download, the output size
and type, the verdict of the output check (`pdfinfo`, ImageMagick `identify`, magic bytes, ZIP of pages: the checks of the real-world corpus) with the page
count and size of a PDF or the size of a picture, a quality score where the quality benchmark has a metric (SSIM, word F1, duration ratio), and whether the
result was deleted on the server (`DELETE /api/storage/file/{key}`; a refusal leaves it to the retention sweep). A run needs `pdfinfo`, `pdftotext`, ImageMagick
`identify`, `ffmpeg` and `ffprobe` on the path; `--strict-tools` (the workflow's setting) fails the run when one is missing instead of skipping its check.

The run stops, and the gate fails, after 5 answers of 5xx in a row, when the readiness route stays unhealthy, when a `Retry-After` is longer than 120 s,
when the credits fall to the reserve (`--credit-reserve`, default 50) or at the time cap. A 429 or a 503 that asks to wait is waited for and tried again twice. The
gate compares with `bench/production/baseline.json` (pairs that were ok, median convert time per family, quality scores); with an empty baseline, which is
how it is committed, it judges only completeness and the reachability of the samples. To start the baseline, run the weekly workflow once, read the report,
and apply `--baseline-from-report` to its artifact.

