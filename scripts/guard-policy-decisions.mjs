import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Checks the numbering of docs/policy-decisions.md and its docs/policy-decisions/*.md shards.
const DEFAULT_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'policy-decisions.md');
const HEADING = /^## (\d+)\. (.+)$/;
const CONTENTS_START = /^## Contents\s*$/;
const CONTENTS_END = /^(---|## )/;
const NUMBERED_ROW_PREFIX = /^\d+\. \[/;
const ROW = /^(\d+)\. \[(.+)\]\(([^#)]*)#([^)]+)\)$/;
const SHARD_RANGE = /^policy-decisions\/(\d+)-(\d+)\.md$/;

/** GitHub's anchor for a heading text: lower case, punctuation dropped, spaces and hyphens kept. */
export function anchorOf(number, title) {
  return `${number}. ${title}`
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-');
}

function readHeadings(lines, file) {
  const headings = [];
  lines.forEach((text, index) => {
    const match = HEADING.exec(text);
    if (match) headings.push({ number: Number(match[1]), title: match[2], file, line: index + 1 });
  });
  return headings;
}

function formatLocation(file, line) {
  return file ? `${file} line ${line}` : `line ${line}`;
}

function readRows(lines) {
  const start = lines.findIndex((text) => CONTENTS_START.test(text));
  if (start === -1) return { rows: [], malformed: [], found: false };
  const rows = [];
  const malformed = [];
  let group = '';
  for (let index = start + 1; index < lines.length && !CONTENTS_END.test(lines[index]); index++) {
    const text = lines[index].trim();
    if (text === '') continue;
    const match = ROW.exec(text);
    if (match) {
      rows.push({
        number: Number(match[1]),
        title: match[2],
        targetFile: match[3],
        anchor: match[4],
        group,
        line: index + 1,
      });
    } else if (NUMBERED_ROW_PREFIX.test(text)) {
      malformed.push(`line ${index + 1}: malformed contents row "${text}"`);
    } else {
      group = text;
    }
  }
  return { rows, malformed, found: true };
}

function duplicates(items, describe) {
  const seen = new Map();
  const faults = [];
  for (const item of items) {
    const first = seen.get(item.number);
    if (first) faults.push(describe(item, first));
    else seen.set(item.number, item);
  }
  return faults;
}

function rowFaults(row, heading) {
  const faults = [];
  if (row.targetFile !== heading.file) {
    const expected = heading.file || 'index document';
    const actual = row.targetFile || 'index document';
    faults.push(
      `line ${row.line}: the row for ${row.number} links to ${actual} but the heading on ${formatLocation(heading.file, heading.line)} is in ${expected}`
    );
  }
  if (row.title !== heading.title) {
    faults.push(
      `line ${row.line}: the row for ${row.number} reads "${row.title}" but the heading on ${formatLocation(heading.file, heading.line)} reads "${heading.title}"`
    );
  }
  const anchor = anchorOf(heading.number, heading.title);
  if (row.anchor !== anchor) {
    faults.push(
      `line ${row.line}: the row for ${row.number} links to #${row.anchor} but the heading on ${formatLocation(heading.file, heading.line)} is #${anchor}`
    );
  }
  return faults;
}

function orderFaults(rows) {
  const faults = [];
  for (let index = 1; index < rows.length; index++) {
    const previous = rows[index - 1];
    const row = rows[index];
    if (row.group === previous.group && row.number < previous.number) {
      faults.push(`line ${row.line}: row ${row.number} follows row ${previous.number} in the group "${row.group}"`);
    }
  }
  return faults;
}

function shardRangeFaults(headings) {
  const faults = [];
  for (const heading of headings) {
    const match = SHARD_RANGE.exec(heading.file);
    if (!match) continue;
    const min = Number(match[1]);
    const max = Number(match[2]);
    if (heading.number < min || heading.number > max) {
      faults.push(`${formatLocation(heading.file, heading.line)}: entry ${heading.number} is outside shard range ${min}-${max}`);
    }
  }
  return faults;
}

function normalizeShards(shards) {
  if (!shards) return new Map();
  if (shards instanceof Map) return shards;
  return new Map(Object.entries(shards));
}

/** Loads all markdown shard files under `<dir(indexFile)>/policy-decisions/*.md`. */
export function loadShardsForIndex(indexFile = DEFAULT_FILE) {
  const shardsDir = path.join(path.dirname(indexFile), 'policy-decisions');
  const shards = new Map();
  if (!fs.existsSync(shardsDir) || !fs.statSync(shardsDir).isDirectory()) return shards;
  for (const name of fs.readdirSync(shardsDir).sort()) {
    if (!name.endsWith('.md')) continue;
    const fullPath = path.join(shardsDir, name);
    if (!fs.statSync(fullPath).isFile()) continue;
    shards.set(`policy-decisions/${name}`, fs.readFileSync(fullPath, 'utf8'));
  }
  return shards;
}

/**
 * Every numbering and index parity fault across an index document and optional shard map.
 * Returns an empty array when numbering, links, ranges, and shards are consistent.
 */
export function policyNumberingFaults(markdown, shards) {
  const indexLines = markdown.split(/\r?\n/);
  const { rows, malformed, found } = readRows(indexLines);
  if (!found) return ['the document has no "## Contents" section'];

  const shardMap = normalizeShards(shards);
  const headings = [...readHeadings(indexLines, '')];
  for (const [shardPath, content] of shardMap) {
    headings.push(...readHeadings(content.split(/\r?\n/), shardPath));
  }

  const faults = [
    ...malformed,
    ...duplicates(
      headings,
      (heading, first) =>
        `${formatLocation(heading.file, heading.line)}: entry number ${heading.number} is already used by the heading on ${formatLocation(first.file, first.line)}`
    ),
    ...duplicates(rows, (row, first) => `line ${row.line}: the contents list ${row.number} twice (first on line ${first.line})`),
    ...shardRangeFaults(headings),
  ];

  const headingByNumber = new Map(headings.map((heading) => [heading.number, heading]));
  const rowNumbers = new Set(rows.map((row) => row.number));
  const referencedShards = new Set();

  for (const heading of headings) {
    if (!rowNumbers.has(heading.number)) {
      faults.push(`${formatLocation(heading.file, heading.line)}: entry ${heading.number} has no row in the contents`);
    }
  }

  for (const row of rows) {
    if (row.targetFile !== '') {
      if (!shardMap.has(row.targetFile)) {
        faults.push(`line ${row.line}: the row for ${row.number} links to missing shard "${row.targetFile}"`);
        continue;
      }
      referencedShards.add(row.targetFile);
    }
    const heading = headingByNumber.get(row.number);
    if (heading) faults.push(...rowFaults(row, heading));
    else faults.push(`line ${row.line}: the contents list ${row.number} but no heading has that number`);
  }

  for (const shardPath of shardMap.keys()) {
    if (!referencedShards.has(shardPath)) {
      faults.push(`orphan shard file "${shardPath}" is not linked from ## Contents`);
    }
  }

  return [...faults, ...orderFaults(rows)];
}

/** Validates an index file on disk together with any sibling `policy-decisions/*.md` shard files. */
export function policyIndexFaults(indexFile = DEFAULT_FILE) {
  const markdown = fs.readFileSync(indexFile, 'utf8');
  const shards = loadShardsForIndex(indexFile);
  return policyNumberingFaults(markdown, shards);
}

function main() {
  const file = process.argv[2] ?? DEFAULT_FILE;
  const faults = policyIndexFaults(file);
  if (faults.length === 0) {
    console.log(`${path.relative(process.cwd(), file)}: numbering and contents are consistent`);
    return;
  }
  for (const fault of faults) console.error(`${path.relative(process.cwd(), file)}:${fault}`);
  console.error(`\n${faults.length} numbering fault(s). Take the next free number on origin/main and keep the contents rows in order within their group.`);
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
