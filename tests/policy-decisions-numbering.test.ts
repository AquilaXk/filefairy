import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadShardsForIndex, policyIndexFaults, policyNumberingFaults } from '../scripts/guard-policy-decisions.mjs';

const ROOT = path.resolve(__dirname, '..');
const GUARD = path.join(ROOT, 'scripts', 'guard-policy-decisions.mjs');
const POLICY_INDEX_PATH = path.join(ROOT, 'docs', 'policy-decisions.md');
const POLICY_INDEX = readFileSync(POLICY_INDEX_PATH, 'utf-8');
const POLICY_SHARDS = loadShardsForIndex(POLICY_INDEX_PATH);
const ci = readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf-8');

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function editedIndex(from: string, to: string): string {
  expect(POLICY_INDEX.split(from).length - 1, `"${from}" appears once in the index`).toBe(1);
  return POLICY_INDEX.replace(from, to);
}

function editedShards(shardPath: string, from: string, to: string): Map<string, string> {
  const next = new Map(POLICY_SHARDS);
  const current = next.get(shardPath);
  expect(current, `shard ${shardPath} exists`).toBeDefined();
  expect(current!.split(from).length - 1, `"${from}" appears once in ${shardPath}`).toBe(1);
  next.set(shardPath, current!.replace(from, to));
  return next;
}

const SHARD_001 = 'policy-decisions/001-199.md';
const SHARD_200 = 'policy-decisions/200-399.md';
const HEADING_63 = '## 63. Flaky unit tests of the shard run';
const HEADING_67 = '## 67. Page images of a document';
const ROW_66 = '66. [Opus from a source';
const ROW_67 = '67. [Page images of a document';

describe('the numbering of the sharded policy decisions', () => {
  it('holds in the committed index and range shards', () => {
    expect([...POLICY_SHARDS.keys()]).toEqual([
      'policy-decisions/001-199.md',
      'policy-decisions/200-399.md',
      'policy-decisions/400-599.md',
      'policy-decisions/600-799.md',
    ]);
    expect(policyIndexFaults(POLICY_INDEX_PATH)).toEqual([]);
    expect(policyNumberingFaults(POLICY_INDEX, POLICY_SHARDS)).toEqual([]);
  });

  it('refuses a heading that takes a number another heading has in the same shard', () => {
    const faults = policyNumberingFaults(POLICY_INDEX, editedShards(SHARD_001, HEADING_67, '## 66. Page images of a document'));
    expect(faults).toContainEqual(expect.stringMatching(/entry number 66 is already used by the heading on policy-decisions\/001-199\.md line \d+/));
  });

  it('refuses duplicate entry numbers across different shards', () => {
    const next = new Map(POLICY_SHARDS);
    next.set(SHARD_200, `${next.get(SHARD_200)}\n## 67. Duplicate across shards\n`);
    const faults = policyNumberingFaults(POLICY_INDEX, next);
    expect(faults).toContainEqual(expect.stringMatching(/policy-decisions\/200-399\.md line \d+: entry number 67 is already used by the heading on policy-decisions\/001-199\.md line \d+/));
    expect(faults).toContainEqual(expect.stringMatching(/entry 67 is outside shard range 200-399/));
  });

  it('refuses an orphan heading in a shard that has no row in the contents', () => {
    const next = new Map(POLICY_SHARDS);
    next.set('policy-decisions/600-799.md', `${next.get('policy-decisions/600-799.md')}\n## 799. An entry added without its row\n`);
    const faults = policyNumberingFaults(POLICY_INDEX, next);
    expect(faults).toContainEqual(expect.stringMatching(/policy-decisions\/600-799\.md line \d+: entry 799 has no row in the contents/));
  });

  it('refuses a row whose heading is gone from its shard', () => {
    const faults = policyNumberingFaults(POLICY_INDEX, editedShards(SHARD_001, HEADING_67, '## 901. Page images of a document'));
    expect(faults).toContainEqual(expect.stringMatching(/the contents list 67 but no heading has that number/));
    expect(faults).toContainEqual(expect.stringMatching(/entry 901 has no row in the contents/));
    expect(faults).toContainEqual(expect.stringMatching(/entry 901 is outside shard range 1-199/));
  });

  it('refuses a broken shard link pointing to a missing or wrong shard file', () => {
    const missingShard = editedIndex('(policy-decisions/001-199.md#67-', '(policy-decisions/999-999.md#67-');
    expect(policyNumberingFaults(missingShard, POLICY_SHARDS)).toContainEqual(
      expect.stringMatching(/the row for 67 links to missing shard "policy-decisions\/999-999\.md"/)
    );

    const wrongShard = editedIndex('(policy-decisions/001-199.md#67-', '(policy-decisions/200-399.md#67-');
    expect(policyNumberingFaults(wrongShard, POLICY_SHARDS)).toContainEqual(
      expect.stringMatching(/the row for 67 links to policy-decisions\/200-399\.md but the heading on policy-decisions\/001-199\.md line \d+ is in policy-decisions\/001-199\.md/)
    );
  });

  it('refuses an orphan shard file that no contents row links to', () => {
    const next = new Map(POLICY_SHARDS);
    next.set('policy-decisions/800-999.md', '# Policy decisions: entries 800 to 999\n');
    const faults = policyNumberingFaults(POLICY_INDEX, next);
    expect(faults).toContainEqual(expect.stringMatching(/orphan shard file "policy-decisions\/800-999\.md" is not linked from ## Contents/));
  });

  it('refuses the same number in two rows of the contents', () => {
    const dupRow = editedIndex(ROW_67, '66. [Page images of a document').replace('(policy-decisions/001-199.md#67-', '(policy-decisions/001-199.md#66-');
    const faults = policyNumberingFaults(dupRow, POLICY_SHARDS);
    expect(faults).toContainEqual(expect.stringMatching(/the contents list 66 twice/));
  });

  it('refuses a row whose title or anchor differs from its heading', () => {
    const faults = policyNumberingFaults(editedIndex(ROW_67, '67. [Page images, renamed in the index only'), POLICY_SHARDS);
    expect(faults).toContainEqual(expect.stringMatching(/the row for 67 reads "Page images, renamed in the index only/));
  });

  it('refuses rows out of numeric order within a group, and lets the groups follow each other in any order', () => {
    const lines = POLICY_INDEX.split('\n');
    const first = lines.findIndex((line) => line.startsWith(ROW_66));
    const second = lines.findIndex((line) => line.startsWith(ROW_67));
    expect(second).toBe(first + 1);
    [lines[first], lines[second]] = [lines[second], lines[first]];
    expect(policyNumberingFaults(lines.join('\n'), POLICY_SHARDS)).toContainEqual(
      expect.stringMatching(/row 66 follows row 67 in the group/)
    );
  });

  it('exits non-zero from the command line with the faults named, and zero on the committed sharded document', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'policy-numbering-'));
    temps.push(dir);
    const shardsDir = path.join(dir, 'policy-decisions');
    mkdirSync(shardsDir);
    const brokenIndex = path.join(dir, 'policy-decisions.md');
    writeFileSync(brokenIndex, POLICY_INDEX);
    for (const [shardRel, content] of POLICY_SHARDS) {
      const text = shardRel === SHARD_001 ? content.replace(HEADING_63, '## 62. Flaky unit tests of the shard run') : content;
      writeFileSync(path.join(dir, shardRel), text);
    }
    const refused = spawnSync(process.execPath, [GUARD, brokenIndex], { encoding: 'utf-8' });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/entry number 62 is already used/);

    const accepted = spawnSync(process.execPath, [GUARD], { encoding: 'utf-8' });
    expect(accepted.status, accepted.stderr).toBe(0);
  });

  it('runs in the CI job that every pull request starts, documentation-only ones included', () => {
    const changesJob = ci.slice(ci.indexOf('\n  changes:'), ci.indexOf('\n  checks:'));
    const step = /- name: Check the numbering of docs\/policy-decisions\.md\n\s+run: (.+)/.exec(changesJob);
    expect(step?.[1]).toBe('node scripts/guard-policy-decisions.mjs');
  });
});
