/**
 * Production conversion probe (`npx tsx bench/production/run.ts`): converts real sample files through the live service with the QA
 * account's API key, times each step, checks every output with independent readers, scores quality where a metric exists and
 * gates the run against bench/production/baseline.json.
 *
 *   run.ts [--mode daily|weekly] [--pairs a->b,c->d] [--limit N] [--concurrency 1|2] [--async] [--raw-sync] [--base-url URL]
 *          [--out DIR] [--cache DIR] [--baseline FILE] [--update-baseline] [--credit-reserve N] [--credit-budget N]
 *          [--include-diversity] [--strict-tools]
 *   run.ts --baseline-from-report REPORT.json [--baseline FILE]     rewrite the baseline from a saved report; sends nothing
 *
 * The key is read from EASYCONVERT_PROD_PROBE_API_KEY only; the run refuses to start without it. Exit codes: 0 gate passed,
 * 1 gate failed (a regression, or the run stopped before it finished), 2 the run could not start (arguments, key, tools).
 * What protects the service is in protect.ts; what the gate judges is in gate.ts; the decisions are entry 516 of
 * docs/policy-decisions.md.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ArgumentError, commit, EXIT_ERROR, EXIT_GATE, EXIT_PASS, flag } from '../realworld/cli';
import { readRemoteManifest } from '../corpora';
import { readDiversityManifest } from '../corpus/diversity';
import { readManifest } from '../realworld/manifest';
import { readKnownRefusals } from '../realworld/report';
import { REPORT_SCHEMA, resolveProductionApiKey } from './config';
import { DEFAULT_BASELINE, parseCommand } from './args';
import { classifyFailures, renderClassificationMarkdown } from './classify';
import { ProbeClient, readApiKey } from './client';
import { type Baseline, emptyBaseline, evaluateGate, parseBaseline, updateBaseline } from './gate';
import { runProbe } from './probe';
import { renderMarkdown } from './report';
import { corpusCandidates, diversityCandidates, fixtureCandidates, rawFixtureCandidates, remoteManifestCandidates } from './samples';
import type { RunReport } from './types';
import { missingTools, resolveTools } from './validate';


function readBaselineFile(file: string): Baseline {
  return fs.existsSync(file) ? parseBaseline(fs.readFileSync(file, 'utf8')) : emptyBaseline();
}

const writeJson = (file: string, value: unknown): void => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

function runBaselineFromReport(args: string[]): number {
  const reportFile = flag(args, '--baseline-from-report')!;
  const baselineFile = flag(args, '--baseline') ?? DEFAULT_BASELINE;
  if (args.length > 0) throw new ArgumentError(`unknown arguments: ${args.join(' ')}`);
  const report = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as { report?: RunReport };
  if (report.report === undefined) throw new ArgumentError(`${reportFile} is not a probe report`);
  writeJson(baselineFile, updateBaseline(readBaselineFile(baselineFile), report.report));
  console.log(`updated ${baselineFile}`);
  return EXIT_PASS;
}

async function runCommand(args: string[]): Promise<number> {
  if (args.includes('--baseline-from-report')) return runBaselineFromReport(args);
  const { options, baseUrl, out, baselineFile, update, strict, apiKeyEnv } = parseCommand(args);
  const apiKey = apiKeyEnv !== undefined ? resolveProductionApiKey(apiKeyEnv).apiKey : readApiKey(process.env);
  const tools = resolveTools();
  const missing = missingTools(tools);
  if (missing.length > 0) {
    if (strict) throw new ArgumentError(`--strict-tools: ${missing.join(', ')} not installed`);
    console.warn(`warning: not installed, so these checks are skipped: ${missing.join(', ')}`);
  }
  const excluded = new Set(readKnownRefusals().filter((entry) => entry.target === undefined).map((entry) => entry.file));
  const candidates = [
    ...corpusCandidates(readManifest(), excluded),
    ...remoteManifestCandidates(readRemoteManifest(), excluded),
    ...rawFixtureCandidates(),
    ...fixtureCandidates(),
  ];
  const diversity = options.includeDiversity === true ? diversityCandidates(readDiversityManifest()) : undefined;
  const report = await runProbe(options, { client: new ProbeClient(baseUrl, apiKey), tools, candidates, diversity, commit: commit(), log: (line) => console.log(line) });
  const baseline = readBaselineFile(baselineFile);
  const gate = evaluateGate(report, baseline);
  const classification = classifyFailures(report);
  fs.mkdirSync(out, { recursive: true });
  writeJson(path.join(out, 'production-probe.json'), { schema: REPORT_SCHEMA, gate, classification, report });
  writeJson(path.join(out, 'failure-classification.json'), classification);
  const markdown = renderMarkdown(report, gate, baseline);
  const classificationMarkdown = renderClassificationMarkdown(classification);
  fs.writeFileSync(path.join(out, 'production-probe.md'), markdown);
  fs.writeFileSync(path.join(out, 'failure-classification.md'), classificationMarkdown);
  console.log(markdown);
  console.log(classificationMarkdown);
  if (update && report.stopped === null) {
    writeJson(baselineFile, updateBaseline(baseline, report));
    console.log(`updated ${baselineFile}`);
  }
  return gate.pass ? EXIT_PASS : EXIT_GATE;
}

async function main(): Promise<number> {
  try {
    return await runCommand(process.argv.slice(2));
  } catch (error) {
    console.error(`production probe failed: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_ERROR;
  }
}

void main().then((code) => process.exit(code));
