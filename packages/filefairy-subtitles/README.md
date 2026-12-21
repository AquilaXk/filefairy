# filefairy-subtitles

Zero-dependency subtitle structure parser, header sniffer, cue counter, and format metadata for SubRip (`.srt`), WebVTT (`.vtt`), Advanced SubStation Alpha (`.ass`), SubStation Alpha (`.ssa`), and MicroDVD (`.sub`).

Ships dual ESM and CommonJS entrypoints with TypeScript declarations. Requires Node.js 24 or newer (or any runtime with `TextDecoder`).

## Install

```bash
npm install filefairy-subtitles
```

## Usage

```ts
import {
  SUBTITLE_DEFINITIONS,
  SUBTITLE_FORMATS,
  countSubtitleCues,
  hasSubtitleHeader,
  isSubtitleFormat,
  isSubtitleHead,
  subtitleTextOfBytes,
} from 'filefairy-subtitles';

const raw = new TextEncoder().encode(
  'WEBVTT\n\n00:00:01.000 --> 00:00:03.500\nHello from FileFairy.\n'
);

if (isSubtitleHead('vtt', raw)) {
  const text = subtitleTextOfBytes(raw);
  const cues = countSubtitleCues('vtt', text);
  console.log({
    formats: SUBTITLE_FORMATS,
    validHeader: hasSubtitleHeader('vtt', text),
    cues,
    mimeType: SUBTITLE_DEFINITIONS.vtt.mimeType,
    isKnown: isSubtitleFormat('vtt'),
  });
}
```

## API

- `SUBTITLE_FORMATS`: `readonly SubtitleFormat[]` (`['srt', 'vtt', 'ass', 'ssa', 'sub']`)
- `SUBTITLE_DEFINITIONS`: registry metadata (`id`, `name`, `extension`, `mimeType`, `category`, `description`, `targetFormats`)
- `isSubtitleFormat(format)`: type guard narrowing `string` to `SubtitleFormat`
- `subtitleTextOfBytes(bytes)`: decodes UTF-16LE/BE BOM or Latin-1/UTF-8 BOM bytes for structure checks
- `hasNonTextControl(text)`: detects binary C0/DEL control bytes
- `hasSubtitleHeader(format, text)`: checks whether text matches the format's structural header
- `countSubtitleCues(format, text)`: counts cues in `srt`, `vtt`, `ass`, `ssa`, or `sub` (excluding MicroDVD frame-rate header lines)
- `isSubtitleHead(format, bytes)`: checks that raw bytes are text and open with the expected subtitle header

## License

Apache-2.0
