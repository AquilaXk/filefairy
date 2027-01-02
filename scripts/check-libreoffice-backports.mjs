#!/usr/bin/env node
/**
 * Checks whether Debian `trixie-backports` still offers the LibreOffice and Orcus
 * versions pinned in `Dockerfile.worker` on both `amd64` and `arm64`, and whether
 * the Debian security tracker lists an open vulnerable LibreOffice issue in `trixie`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_DOCKERFILE_BYTES = 256 * 1024;
export const MAX_POLICY_BYTES = 1024 * 1024;
export const MAX_ADVISORY_BYTES = 2 * 1024 * 1024;
export const ARCHITECTURES = ['amd64', 'arm64'];
const BACKPORTS_PREFIX = 'trixie-backports/';
const TARGET_RELEASE = 'trixie';
const SECURITY_TRACKER_URL = 'https://security-tracker.debian.org/tracker/source-package/libreoffice';
const ADVISORY_TIMEOUT_SECONDS = 60;
const ALLOWED_CLIS = new Set(['docker', 'podman']);
const CONTAINER_TIMEOUT_MS = 180_000;
const CONTAINER_MAX_BUFFER = 4 * 1024 * 1024;
const PIN_BUMP_HINT =
  'check LibreOffice advisories and bump LIBREOFFICE_VERSION, LIBORCUS_VERSION, LIBEXTTEXTCAT_VERSION and the backport package names in Dockerfile.worker together';

function canonicalImageRef(image) {
  const firstSegment = image.split(/[:@]/, 1)[0];
  return firstSegment.includes('/') ? image : `docker.io/library/${image}`;
}

function extractArg(section, name) {
  const match = new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(section);
  if (!match) throw new Error(`Dockerfile.worker has no ARG ${name}`);
  return match[1];
}

function collectPinnedPackages(runnerSection, libreofficeVersion, orcusVersion, exttextcatVersion) {
  const packages = [];
  const linePattern = /^\s+(libreoffice-[a-z0-9-]+|liborcus-[a-z0-9.-]+|libexttextcat-[a-z0-9.-]+)=\$\{(LIBREOFFICE_VERSION|LIBORCUS_VERSION|LIBEXTTEXTCAT_VERSION)\}\s*\\?\s*$/;
  for (const line of runnerSection.split(/\r?\n/)) {
    const match = linePattern.exec(line);
    if (!match) continue;
    const [, name, argVar] = match;
    const source = argVar === 'LIBORCUS_VERSION' ? 'liborcus' : argVar === 'LIBEXTTEXTCAT_VERSION' ? 'libexttextcat' : 'libreoffice';
    const expected = argVar === 'LIBORCUS_VERSION' ? orcusVersion : argVar === 'LIBEXTTEXTCAT_VERSION' ? exttextcatVersion : libreofficeVersion;
    packages.push({
      name,
      expected,
      source,
      archIndependent: name === 'libreoffice-common' || name === 'libexttextcat-data',
    });
  }
  if (!packages.some((entry) => entry.source === 'libreoffice')) {
    throw new Error('Dockerfile.worker runner stage pins no libreoffice packages');
  }
  if (!packages.some((entry) => entry.source === 'liborcus')) {
    throw new Error('Dockerfile.worker runner stage pins no liborcus packages');
  }
  if (!packages.some((entry) => entry.source === 'libexttextcat')) {
    throw new Error('Dockerfile.worker runner stage pins no libexttextcat packages');
  }
  return packages;
}

/** Extracts the pinned base image, versions and package list from `Dockerfile.worker`. */
export function readDockerfileBackportsSpec(dockerfileText) {
  if (typeof dockerfileText !== 'string' || dockerfileText.length === 0) {
    throw new Error('Dockerfile.worker content must be a non-empty string');
  }
  if (dockerfileText.length > MAX_DOCKERFILE_BYTES) {
    throw new Error(`Dockerfile.worker exceeds ${MAX_DOCKERFILE_BYTES} bytes`);
  }
  const runnerIndex = dockerfileText.indexOf(' AS runner');
  if (runnerIndex < 0) throw new Error('Dockerfile.worker has no runner stage');
  const header = dockerfileText.slice(0, runnerIndex);
  const runnerSection = dockerfileText.slice(runnerIndex);
  const nodeImage = canonicalImageRef(extractArg(header, 'NODE_IMAGE'));
  const libreofficeVersion = extractArg(runnerSection, 'LIBREOFFICE_VERSION');
  const orcusVersion = extractArg(runnerSection, 'LIBORCUS_VERSION');
  const exttextcatVersion = extractArg(runnerSection, 'LIBEXTTEXTCAT_VERSION');
  const packages = collectPinnedPackages(runnerSection, libreofficeVersion, orcusVersion, exttextcatVersion);
  return { nodeImage, libreofficeVersion, orcusVersion, exttextcatVersion, packages };
}

function addBackportVersion(backports, key, version) {
  const list = backports.get(key);
  if (!list) {
    backports.set(key, [version]);
    return;
  }
  if (!list.includes(version)) list.push(version);
}

function recordVersionTableLine(state, line, backports) {
  const originMatch = /^\s+\d+\s+\S+\s+(\S+)\s+([a-z0-9]+)\s+Packages\s*$/.exec(line);
  if (originMatch) {
    const [, suite, originArch] = originMatch;
    if (state.currentVersion && suite.startsWith(BACKPORTS_PREFIX)) {
      addBackportVersion(backports, `${state.pkg}:${originArch}`, state.currentVersion);
    }
    return;
  }
  const versionMatch = /^\s+(?:\*\*\*\s+)?(\S+)\s+-?\d+(?:\s+\([^)]*\))?\s*$/.exec(line);
  if (versionMatch) state.currentVersion = versionMatch[1];
}

/** Parses `apt-cache policy` output into per-`(package, arch)` candidates and `trixie-backports` versions. */
export function parseAptCachePolicy(text, nativeArch) {
  if (typeof text !== 'string') throw new TypeError('apt-cache policy output must be a string');
  if (text.length > MAX_POLICY_BYTES) throw new Error(`apt-cache policy output exceeds ${MAX_POLICY_BYTES} bytes`);
  if (!ARCHITECTURES.includes(nativeArch)) throw new Error(`Unsupported native architecture: ${String(nativeArch)}`);

  const candidates = new Map();
  const backports = new Map();
  const state = { pkg: null, arch: nativeArch, inTable: false, currentVersion: null };

  for (const line of text.split(/\r?\n/)) {
    const headerMatch = /^([a-z0-9.+-]+)(?::([a-z0-9]+))?:\s*$/.exec(line);
    if (headerMatch) {
      state.pkg = headerMatch[1];
      state.arch = headerMatch[2] ?? nativeArch;
      state.inTable = false;
      state.currentVersion = null;
      continue;
    }
    if (!state.pkg) continue;
    const candidateMatch = /^\s+Candidate:\s+(\S+)\s*$/.exec(line);
    if (candidateMatch) {
      candidates.set(`${state.pkg}:${state.arch}`, candidateMatch[1]);
      continue;
    }
    if (/^\s+Version table:\s*$/.test(line)) {
      state.inTable = true;
      state.currentVersion = null;
      continue;
    }
    if (state.inTable) recordVersionTableLine(state, line, backports);
  }
  return { candidates, backports };
}

function evaluatePackageArch(pkgSpec, arch, backports) {
  const versions = backports.get(`${pkgSpec.name}:${arch}`) ?? [];
  if (versions.length === 0) {
    return {
      cell: 'missing',
      fault: `${pkgSpec.name} (${arch}): absent from trixie-backports (pinned ${pkgSpec.expected}; ${PIN_BUMP_HINT})`,
      warning: null,
    };
  }
  if (!versions.includes(pkgSpec.expected)) {
    const available = versions.join(', ');
    return {
      cell: available,
      fault: `${pkgSpec.name} (${arch}): trixie-backports has ${available}, replacing pinned ${pkgSpec.expected} (${PIN_BUMP_HINT})`,
      warning: null,
    };
  }
  if (versions.length > 1) {
    const available = versions.join(', ');
    return {
      cell: available,
      fault: null,
      warning: `${pkgSpec.name} (${arch}): trixie-backports lists ${available} alongside pinned ${pkgSpec.expected}`,
    };
  }
  return { cell: pkgSpec.expected, fault: null, warning: null };
}

function packageStatus(faultCount, hasWarning) {
  if (faultCount > 0) return 'FAIL';
  return hasWarning ? 'warn' : 'ok';
}

function formatSummaryTable(rows) {
  const lines = [
    '### LibreOffice and Orcus pins in trixie-backports',
    '',
    '| Package | Pinned | amd64 | arm64 | Result |',
    '|---|---|---|---|---|',
  ];
  for (const row of rows) {
    lines.push(`| \`${row.name}\` | \`${row.expected}\` | \`${row.amd64}\` | \`${row.arm64}\` | ${row.status} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Verifies every pinned LibreOffice and Orcus package against parsed `apt-cache policy` output. */
export function checkBackportsPolicy(spec, parsed, nativeArch) {
  if (!ARCHITECTURES.includes(nativeArch)) throw new Error(`Unsupported native architecture: ${String(nativeArch)}`);
  /** @type {string[]} */
  const faults = [];
  /** @type {string[]} */
  const warnings = [];
  const rows = [];

  for (const pkgSpec of spec.packages) {
    const amd64Result = evaluatePackageArch(pkgSpec, 'amd64', parsed.backports);
    const arm64Result = evaluatePackageArch(pkgSpec, 'arm64', parsed.backports);
    /** @type {string[]} */
    const packageFaults = [];
    if (amd64Result.fault) packageFaults.push(amd64Result.fault);
    if (arm64Result.fault) packageFaults.push(arm64Result.fault);
    if (amd64Result.warning) warnings.push(amd64Result.warning);
    if (arm64Result.warning) warnings.push(arm64Result.warning);

    if (pkgSpec.source === 'libreoffice') {
      const candidate = parsed.candidates.get(`${pkgSpec.name}:${nativeArch}`);
      if (candidate !== pkgSpec.expected) {
        packageFaults.push(
          `${pkgSpec.name} (${nativeArch}): apt candidate is ${candidate ?? '(none)'} instead of pinned ${pkgSpec.expected}`
        );
      }
    }
    faults.push(...packageFaults);
    rows.push({
      name: pkgSpec.name,
      expected: pkgSpec.expected,
      amd64: amd64Result.cell,
      arm64: arm64Result.cell,
      status: packageStatus(packageFaults.length, Boolean(amd64Result.warning || arm64Result.warning)),
    });
  }

  return { ok: faults.length === 0, faults, warnings, summary: formatSummaryTable(rows) };
}

function decodeHtmlText(text) {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTrackerIssueTable(html, heading) {
  const section = new RegExp(`<h2[^>]*>\\s*${heading}\\s*</h2>\\s*<table[^>]*>([\\s\\S]*?)</table>`, 'i').exec(html);
  if (!section) return null;
  const headers = [...section[1].matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map((match) => decodeHtmlText(match[1]).toLowerCase());
  const releaseIndex = headers.indexOf(TARGET_RELEASE);
  if (releaseIndex < 0) throw new Error(`security tracker table "${heading}" has no ${TARGET_RELEASE} column`);
  const descriptionIndex = headers.indexOf('description');
  const issues = [];
  for (const row of section[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((match) => match[1]);
    if (cells.length === 0) continue;
    if (cells.length !== headers.length) {
      throw new Error(`security tracker row in "${heading}" has ${cells.length} cells for ${headers.length} columns`);
    }
    const id = /CVE-\d{4}-\d+/.exec(decodeHtmlText(cells[0]))?.[0] ?? decodeHtmlText(cells[0]);
    const statusText = decodeHtmlText(cells[releaseIndex]).toLowerCase();
    const status = statusText === 'vulnerable' ? 'vulnerable' : statusText === 'fixed' || statusText === 'not-affected' ? 'fixed' : statusText;
    issues.push({ id, status, description: descriptionIndex >= 0 ? decodeHtmlText(cells[descriptionIndex]) : '' });
  }
  return issues;
}

/** Parses the open issue tables of the Debian security tracker source-package page. */
export function parseSecurityTrackerPage(html) {
  if (typeof html !== 'string' || html.length === 0) throw new Error('security tracker page must be a non-empty string');
  if (html.length > MAX_ADVISORY_BYTES) throw new Error(`security tracker page exceeds ${MAX_ADVISORY_BYTES} bytes`);
  const openIssues = parseTrackerIssueTable(html, 'Open issues');
  if (openIssues === null) throw new Error('security tracker page has no "Open issues" table');
  const unimportantIssues = parseTrackerIssueTable(html, 'Open unimportant issues') ?? [];
  return { openIssues, unimportantIssues };
}

/** Fails when an open important issue is vulnerable in the target release, or has an unrecognized status. */
export function checkSecurityAdvisories(parsed) {
  const vulnerable = parsed.openIssues.filter((issue) => issue.status === 'vulnerable');
  const unknown = parsed.openIssues.filter((issue) => issue.status !== 'vulnerable' && issue.status !== 'fixed');
  const faults = vulnerable.map((issue) => {
    const description = issue.description.length > 200 ? `${issue.description.slice(0, 197)}...` : issue.description;
    return `LibreOffice security tracker: ${issue.id} is open and vulnerable in ${TARGET_RELEASE}${description ? ` (${description})` : ''}`;
  });
  for (const issue of unknown) {
    faults.push(`LibreOffice security tracker: ${issue.id} has unknown status "${issue.status}" in ${TARGET_RELEASE}`);
  }
  const unimportantVulnerable = parsed.unimportantIssues.filter((issue) => issue.status === 'vulnerable').length;
  const summary = [
    '### LibreOffice security issues in trixie',
    '',
    `- Open issues: ${parsed.openIssues.length} total, ${vulnerable.length} vulnerable in ${TARGET_RELEASE}`,
    `- Open unimportant issues: ${parsed.unimportantIssues.length} total, ${unimportantVulnerable} vulnerable in ${TARGET_RELEASE}`,
    '',
  ].join('\n');
  return { ok: faults.length === 0, faults, warnings: [], summary };
}

function fetchSecurityTrackerPage() {
  try {
    return execFileSync(
      'curl',
      [
        '--fail',
        '--silent',
        '--show-error',
        '--proto',
        '=https',
        '--max-time',
        String(ADVISORY_TIMEOUT_SECONDS),
        '--max-filesize',
        String(MAX_ADVISORY_BYTES),
        SECURITY_TRACKER_URL,
      ],
      { encoding: 'utf8', timeout: (ADVISORY_TIMEOUT_SECONDS + 10) * 1000, maxBuffer: MAX_ADVISORY_BYTES }
    );
  } catch (error) {
    const detail = error && typeof error === 'object' && 'stderr' in error && error.stderr ? String(error.stderr).trim().split('\n')[0] : error instanceof Error ? error.message : String(error);
    throw new Error(`Could not fetch the LibreOffice security tracker page with curl: ${detail}`);
  }
}

function resolveContainerCli() {
  const requested = process.env.CONTAINER_CLI;
  if (requested) {
    if (!ALLOWED_CLIS.has(requested)) throw new Error(`CONTAINER_CLI must be docker or podman, got "${requested}"`);
    return requested;
  }
  for (const candidate of ALLOWED_CLIS) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // Try next container CLI candidate.
    }
  }
  throw new Error('Neither docker nor podman is available to query trixie-backports');
}

function buildContainerScript(spec) {
  const targets = [];
  for (const pkgSpec of spec.packages) {
    if (pkgSpec.archIndependent) {
      targets.push(pkgSpec.name);
      continue;
    }
    targets.push(`${pkgSpec.name}:amd64`, `${pkgSpec.name}:arm64`);
  }
  return [
    'set -eu',
    'native="$(dpkg --print-architecture)"',
    'if [ "$native" = "amd64" ]; then foreign=arm64; else foreign=amd64; fi',
    'dpkg --add-architecture "$foreign"',
    'printf "Types: deb\\nURIs: http://deb.debian.org/debian\\nSuites: trixie-backports\\nComponents: main\\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\\n" > /etc/apt/sources.list.d/debian-backports.sources',
    'printf "Package: src:libreoffice\\nPin: release n=trixie-backports\\nPin-Priority: 990\\n" > /etc/apt/preferences.d/libreoffice-backports',
    'apt-get -o Acquire::Retries=3 update -qq',
    'printf "__NATIVE_ARCH__=%s\\n" "$native"',
    `apt-cache policy ${targets.join(' ')} || true`,
  ].join('\n');
}

function runPolicyQuery(spec, cli) {
  const raw = execFileSync(cli, ['run', '--rm', spec.nodeImage, 'sh', '-ec', buildContainerScript(spec)], {
    encoding: 'utf8',
    timeout: CONTAINER_TIMEOUT_MS,
    maxBuffer: CONTAINER_MAX_BUFFER,
  });
  const marker = /^__NATIVE_ARCH__=(amd64|arm64)\r?\n/m.exec(raw);
  if (!marker) throw new Error('Container query did not report native dpkg architecture');
  return {
    nativeArch: marker[1],
    policyText: raw.slice(marker.index + marker[0].length),
  };
}

function emitResult(result) {
  process.stdout.write(result.summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${result.summary}\n`);
  }
  for (const warning of result.warnings) process.stdout.write(`::warning::${warning}\n`);
  for (const fault of result.faults) process.stderr.write(`::error::${fault}\n`);
  if (!result.ok) process.exitCode = 1;
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile.worker'), 'utf8');
  const spec = readDockerfileBackportsSpec(dockerfile);
  const cli = resolveContainerCli();
  const { nativeArch, policyText } = runPolicyQuery(spec, cli);
  const parsed = parseAptCachePolicy(policyText, nativeArch);
  const backports = checkBackportsPolicy(spec, parsed, nativeArch);
  const advisories = checkSecurityAdvisories(parseSecurityTrackerPage(fetchSecurityTrackerPage()));
  emitResult({
    ok: backports.ok && advisories.ok,
    faults: [...backports.faults, ...advisories.faults],
    warnings: [...backports.warnings, ...advisories.warnings],
    summary: `${backports.summary}\n${advisories.summary}`,
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
