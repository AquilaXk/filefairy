#!/usr/bin/env node
/**
 * Validates pin and digest formats across CI workflows, composite actions,
 * container compose files, Dockerfiles, install scripts, and Python requirement locks.
 *
 *   node scripts/ci-pin-digest-check.mjs [--root <dir>]
 *
 * Exit codes: 0 ok, 1 validation failure, 2 CLI/input error.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const FULL_SHA1 = /^[0-9a-f]{40}$/;
const FULL_SHA256 = /^[0-9a-f]{64}$/;
const IMAGE_WITH_DIGEST = /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const VERSION_COMMENT = /^v\d+(?:\.\d+)*$/;
const PLACEHOLDER_HEX = /^(?:([0-9a-f])\1{39,}|(?:0123456789abcdef){2,})$/;
const PYTHON_HASH_TOKEN = /^--hash=sha256:([0-9a-f]{64})$/;
const SHA256SUM_FILES = ['docker/sharp-libvips/sources.sha256'];

const PYTHON_REQ_FILES = [
  'sdk/python/generator-requirements.txt',
  'docker/sharp-libvips/requirements.txt',
];
const DOCKERFILES = ['Dockerfile.web', 'Dockerfile.worker'];
const COMPOSE_FILES = ['docker-compose.yml', 'docker-compose.prod.yml'];

function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readBoundedText(file) {
  const stat = fs.statSync(file);
  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(`${file}: exceeds ${MAX_FILE_BYTES} bytes`);
  }
  return fs.readFileSync(file, 'utf8');
}

function normalizeDoc(doc) {
  if (isMapping(doc) && doc['true'] !== undefined && doc.on === undefined) {
    doc.on = doc['true'];
  }
  return doc;
}

async function parseYamlFiles(files) {
  if (files.length === 0) return [];
  try {
    const { parse } = await import('yaml');
    return files.map((file) => {
      try {
        const text = readBoundedText(file);
        return { file, text, doc: normalizeDoc(parse(text)) };
      } catch (error) {
        return { file, error: error instanceof Error ? error.message : String(error) };
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('Cannot find package') && !message.includes('ERR_MODULE_NOT_FOUND')) throw error;
    const script = [
      'require "date"',
      'require "yaml"',
      'require "json"',
      'result = {}',
      'ARGV.each do |file|',
      '  begin',
      '    doc = YAML.respond_to?(:safe_load_file) ? YAML.safe_load_file(file, aliases: true, permitted_classes: [Date, Time]) : YAML.load_file(file)',
      '    result[file] = { "ok" => true, "doc" => doc }',
      '  rescue StandardError => error',
      '    result[file] = { "ok" => false, "error" => error.message }',
      '  end',
      'end',
      'STDOUT.write(JSON.generate(result))',
    ].join('\n');
    const res = spawnSync('ruby', ['-e', script, ...files], { encoding: 'utf8' });
    if (res.status !== 0) {
      throw new Error(`YAML fallback failed: ${(res.stderr || res.stdout || 'unknown').trim()}`);
    }
    const parsed = JSON.parse(res.stdout);
    return files.map((file) => {
      const entry = parsed[file];
      if (!entry || !entry.ok) return { file, error: entry?.error ?? 'no parser result' };
      return { file, text: readBoundedText(file), doc: normalizeDoc(entry.doc) };
    });
  }
}

function rel(root, file) {
  const prefix = `${root}${path.sep}`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}

function isPlaceholderHex(hex) {
  return PLACEHOLDER_HEX.test(hex);
}

function checkSha256Hex(fileLabel, where, value, errors) {
  if (typeof value !== 'string' || !FULL_SHA256.test(value)) {
    errors.push(`${fileLabel}: ${where}: expected 64 lowercase hex SHA-256, got ${JSON.stringify(value)}`);
    return false;
  }
  if (isPlaceholderHex(value)) {
    errors.push(`${fileLabel}: ${where}: SHA-256 looks like a placeholder: ${value}`);
    return false;
  }
  return true;
}

function checkCommitSha(fileLabel, where, value, errors) {
  if (typeof value !== 'string' || !FULL_SHA1.test(value)) {
    errors.push(`${fileLabel}: ${where}: expected 40 lowercase hex commit SHA, got ${JSON.stringify(value)}`);
    return false;
  }
  if (isPlaceholderHex(value)) {
    errors.push(`${fileLabel}: ${where}: commit SHA looks like a placeholder: ${value}`);
    return false;
  }
  return true;
}

function checkImageDigest(fileLabel, where, image, errors) {
  if (typeof image !== 'string' || !IMAGE_WITH_DIGEST.test(image)) {
    errors.push(`${fileLabel}: ${where}: image must be pinned by @sha256:<64-hex>, got ${JSON.stringify(image)}`);
    return false;
  }
  const digest = image.slice(image.lastIndexOf('@sha256:') + '@sha256:'.length);
  if (isPlaceholderHex(digest)) {
    errors.push(`${fileLabel}: ${where}: image digest looks like a placeholder: ${image}`);
    return false;
  }
  return true;
}

function checkParsedUses(fileLabel, uses, where, expectedRemoteUses, errors) {
  if (typeof uses !== 'string' || uses.trim() === '') {
    errors.push(`${fileLabel}: ${where}: uses must be a non-empty string`);
    return 0;
  }
  const trimmed = uses.trim();
  if (trimmed.startsWith('./')) return 0;
  if (trimmed.startsWith('docker://')) {
    checkImageDigest(fileLabel, `${where} docker uses`, trimmed.slice('docker://'.length), errors);
    return 1;
  }
  const at = trimmed.lastIndexOf('@');
  const repo = at === -1 ? '' : trimmed.slice(0, at);
  const sha = at === -1 ? '' : trimmed.slice(at + 1);
  if (!/^[^@\s]+\/[^@\s]+$/.test(repo)) {
    errors.push(`${fileLabel}: ${where}: remote uses must name owner/repo@<40-hex>, got ${JSON.stringify(trimmed)}`);
  } else {
    checkCommitSha(fileLabel, `${where} (${trimmed})`, sha, errors);
  }
  expectedRemoteUses.set(trimmed, (expectedRemoteUses.get(trimmed) ?? 0) + 1);
  return 1;
}

function checkRemoteUsesVersionComments(fileLabel, text, expectedRemoteUses, errors) {
  const commentedCounts = new Map();
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let blockIndent = null;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = raw.length - raw.trimStart().length;

    if (blockIndent !== null) {
      if (trimmed === '' || indent > blockIndent) continue;
      blockIndent = null;
    }

    if (trimmed === '' || trimmed.startsWith('#')) continue;

    // Detect start of YAML block scalar (`key: |`, `key: >-`, `- run: |2-`, etc.)
    const withoutComment = trimmed.replace(/\s+#.*$/, '');
    if (/(?:^|:\s+)[|>][+-]?\d*[+-]?$/.test(withoutComment)) {
      blockIndent = indent;
      continue;
    }

    const usesMatch = /^(?:-\s+)?uses:\s*(.+)$/.exec(trimmed);
    if (!usesMatch) continue;
    const rest = usesMatch[1].trim();
    const tokenMatch = /^(?:"([^"]+)"|'([^']+)'|([^\s#]+))(?:\s+#\s*(.*))?$/.exec(rest);
    if (!tokenMatch) continue;
    const ref = (tokenMatch[1] ?? tokenMatch[2] ?? tokenMatch[3] ?? '').trim();
    const comment = (tokenMatch[4] ?? '').trim();
    if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
    if (VERSION_COMMENT.test(comment)) {
      commentedCounts.set(ref, (commentedCounts.get(ref) ?? 0) + 1);
    } else if (expectedRemoteUses.has(ref)) {
      errors.push(`${fileLabel}:${i + 1}: remote uses must include '# vX(.Y)*' version comment: ${trimmed}`);
    }
  }

  for (const [ref, expected] of expectedRemoteUses.entries()) {
    const found = commentedCounts.get(ref) ?? 0;
    if (found < expected && !errors.some((e) => e.startsWith(`${fileLabel}:`) && e.includes(ref) && e.includes('version comment'))) {
      errors.push(`${fileLabel}: remote uses ${ref} is missing '# vX(.Y)*' version comment (e.g., multiline uses)`);
    }
  }
}

function checkInlineImages(fileLabel, where, runScript, errors) {
  let pins = 0;
  if (typeof runScript !== 'string') return pins;
  for (const match of runScript.matchAll(/\b([a-z0-9_]*image)\s*=\s*["']([^"'$\s]+)["']/gi)) {
    const value = match[2];
    const looksLikeImage = value.includes('@sha256:') || (/:[A-Za-z0-9._-]+$/.test(value) && !/^https?:\/\//.test(value));
    if (looksLikeImage) {
      pins += 1;
      checkImageDigest(fileLabel, `${where} inline ${match[1]}`, value, errors);
    }
  }
  return pins;
}

function checkEnvDigestPins(fileLabel, env, where, errors) {
  let count = 0;
  if (!isMapping(env)) return count;
  for (const [key, raw] of Object.entries(env)) {
    if (typeof raw !== 'string') continue;
    const value = raw.trim();
    if (value.includes('${{')) continue;
    if (/(?:^|_)SHA256(?:_|$)/.test(key)) {
      count += 1;
      checkSha256Hex(fileLabel, `${where} env.${key}`, value, errors);
    } else if (/(?:^|_)COMMIT(?:_|$)/.test(key)) {
      count += 1;
      checkCommitSha(fileLabel, `${where} env.${key}`, value, errors);
    }
  }
  return count;
}

function checkWorkflowOrAction(root, entry, isWorkflow, errors) {
  const label = rel(root, entry.file);
  const doc = entry.doc;
  if (!isMapping(doc)) return 0;

  let pins = 0;
  const expectedRemoteUses = new Map();

  if (isWorkflow && isMapping(doc.jobs)) {
    pins += checkEnvDigestPins(label, doc.env, 'workflow', errors);
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      if (!isMapping(job)) continue;
      if (job.uses !== undefined) {
        pins += checkParsedUses(label, job.uses, `job ${jobId}`, expectedRemoteUses, errors);
      }
      pins += checkEnvDigestPins(label, job.env, `job ${jobId}`, errors);
      if (isMapping(job.services)) {
        for (const [svcId, svc] of Object.entries(job.services)) {
          pins += 1;
          const svcImage = isMapping(svc) ? svc.image : svc;
          checkImageDigest(label, `job ${jobId} service ${svcId}`, svcImage, errors);
        }
      }
      if (job.container !== undefined) {
        pins += 1;
        const containerImage = typeof job.container === 'string'
          ? job.container
          : (isMapping(job.container) ? job.container.image : job.container);
        checkImageDigest(label, `job ${jobId} container`, containerImage, errors);
      }
      for (const step of Array.isArray(job.steps) ? job.steps : []) {
        if (!isMapping(step)) continue;
        const stepLabel = `job ${jobId} step ${step.name ?? step.id ?? '?'}`;
        if (step.uses !== undefined) {
          pins += checkParsedUses(label, step.uses, stepLabel, expectedRemoteUses, errors);
        }
        pins += checkEnvDigestPins(label, step.env, stepLabel, errors);
        pins += checkInlineImages(label, `job ${jobId}`, step.run, errors);
      }
    }
  } else if (!isWorkflow && isMapping(doc.runs)) {
    if (doc.runs.using === 'docker' && typeof doc.runs.image === 'string' && doc.runs.image.startsWith('docker://')) {
      pins += 1;
      checkImageDigest(label, 'docker action runs.image', doc.runs.image.slice('docker://'.length), errors);
    }
    if (Array.isArray(doc.runs.steps)) {
      for (const step of doc.runs.steps) {
        if (!isMapping(step)) continue;
        const stepLabel = `step ${step.name ?? step.id ?? '?'}`;
        if (step.uses !== undefined) {
          pins += checkParsedUses(label, step.uses, stepLabel, expectedRemoteUses, errors);
        }
        pins += checkEnvDigestPins(label, step.env, stepLabel, errors);
        pins += checkInlineImages(label, stepLabel, step.run, errors);
      }
    }
  }

  checkRemoteUsesVersionComments(label, entry.text, expectedRemoteUses, errors);
  return pins;
}

function checkShellPinFile(root, file, errors) {
  const label = rel(root, file);
  const lines = readBoundedText(file).replace(/\r\n?/g, '\n').split('\n');
  let pins = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const assign = /^(?:(?:export|readonly|local)\s+)?([A-Z0-9_]+)=(.+)$/.exec(trimmed);
    if (!assign) continue;
    const [, name, rawVal] = assign;
    const val = rawVal.replace(/\s+#.*$/, '').trim().replace(/^["']|["']$/g, '');
    if (val.includes('$') || val.includes('`')) continue;
    if (/(?:^|_)SHA256(?:_|$)/.test(name)) {
      pins += 1;
      checkSha256Hex(label, `line ${i + 1} ${name}`, val, errors);
    } else if (/(?:^|_)COMMIT(?:_|$)/.test(name)) {
      pins += 1;
      checkCommitSha(label, `line ${i + 1} ${name}`, val, errors);
    }
  }
  return pins;
}

function checkComposeFiles(root, parsedEntries, errors) {
  let pins = 0;
  for (const entry of parsedEntries) {
    const label = rel(root, entry.file);
    if (entry.error) {
      errors.push(`${label}: YAML parse error: ${entry.error}`);
      continue;
    }
    const services = isMapping(entry.doc?.services) ? entry.doc.services : {};
    for (const [svcId, svc] of Object.entries(services)) {
      if (!isMapping(svc) || svc.image === undefined) continue;
      if (typeof svc.image !== 'string') {
        pins += 1;
        errors.push(`${label}: service ${svcId}: image must be a string, got ${JSON.stringify(svc.image)}`);
        continue;
      }
      if (/^\$\{[A-Z0-9_]+:\?[^}]+\}$/.test(svc.image.trim())) continue;
      pins += 1;
      checkImageDigest(label, `service ${svcId}`, svc.image.trim(), errors);
    }
  }
  return pins;
}

function extractArgRef(ref) {
  const braced = /^\$\{([A-Z0-9_]+)\}$/.exec(ref);
  if (braced) return braced[1];
  const bare = /^\$([A-Z0-9_]+)$/.exec(ref);
  return bare ? bare[1] : null;
}

function checkDockerfiles(root, errors) {
  let pins = 0;
  for (const relPath of DOCKERFILES) {
    const file = path.join(root, relPath);
    if (!fs.existsSync(file)) continue;
    const lines = readBoundedText(file).replace(/\r\n?/g, '\n').split('\n');
    const stages = new Set();
    const pinnedArgs = new Set();
    let stageCount = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      const argMatch = /^ARG\s+([A-Z0-9_]+)=(.+)$/i.exec(line);
      if (argMatch) {
        const [, argName, rawVal] = argMatch;
        const val = rawVal.trim().replace(/^["']|["']$/g, '');
        if (/IMAGE$/i.test(argName)) {
          const refArg = extractArgRef(val);
          if (refArg && pinnedArgs.has(refArg)) {
            pinnedArgs.add(argName);
            continue;
          }
          pins += 1;
          if (checkImageDigest(relPath, `line ${i + 1} ARG ${argName}`, val, errors)) {
            pinnedArgs.add(argName);
          }
          continue;
        }
        if (!val.includes('$') && /(?:^|_)SHA256(?:_|$)/.test(argName)) {
          pins += 1;
          checkSha256Hex(relPath, `line ${i + 1} ARG ${argName}`, val, errors);
          continue;
        }
        if (!val.includes('$') && /(?:^|_)COMMIT(?:_|$)/.test(argName)) {
          pins += 1;
          checkCommitSha(relPath, `line ${i + 1} ARG ${argName}`, val, errors);
          continue;
        }
      }
      const fromMatch = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
      if (fromMatch) {
        const [, ref, stageName] = fromMatch;
        const lower = ref.toLowerCase();
        if (lower !== 'scratch' && !stages.has(lower)) {
          const argRef = extractArgRef(ref);
          if (argRef) {
            if (!pinnedArgs.has(argRef)) {
              errors.push(`${relPath}:${i + 1}: FROM ${ref} references unpinned ARG ${argRef}`);
            }
          } else {
            pins += 1;
            checkImageDigest(relPath, `line ${i + 1} FROM`, ref, errors);
          }
        }
        if (stageName) stages.add(stageName.toLowerCase());
        stageCount += 1;
        continue;
      }
      const copyMatch = /^COPY\b.*\s--from=(\S+)/i.exec(line);
      if (copyMatch) {
        const ref = copyMatch[1];
        const lower = ref.toLowerCase();
        if (stages.has(lower) || (/^\d+$/.test(ref) && Number(ref) < stageCount)) continue;
        const argRef = extractArgRef(ref);
        if (argRef) {
          if (!pinnedArgs.has(argRef)) {
            errors.push(`${relPath}:${i + 1}: COPY --from=${ref} references unpinned ARG ${argRef}`);
          }
        } else {
          pins += 1;
          checkImageDigest(relPath, `line ${i + 1} COPY --from`, ref, errors);
        }
      }
    }
  }
  return pins;
}

function checkPythonHashes(root, errors) {
  let pins = 0;
  for (const relPath of PYTHON_REQ_FILES) {
    const file = path.join(root, relPath);
    if (!fs.existsSync(file)) continue;
    const text = readBoundedText(file).replace(/\r\n?/g, '\n');
    const logical = [];
    let current = '';
    for (const raw of text.split('\n')) {
      const trimmed = raw.trim();
      if (trimmed === '' || trimmed.startsWith('#')) {
        if (current !== '') {
          logical.push(current.trim());
          current = '';
        }
        continue;
      }
      if (trimmed.endsWith('\\')) {
        current += `${trimmed.slice(0, -1)} `;
      } else {
        current += trimmed;
        logical.push(current.trim());
        current = '';
      }
    }
    if (current.trim() !== '') logical.push(current.trim());
    for (const line of logical) {
      const idx = line.indexOf('--hash=');
      if (idx === -1) {
        errors.push(`${relPath}: missing --hash=sha256:<64-hex> in "${line.slice(0, 80)}"`);
        continue;
      }
      const tokens = line.slice(idx).trim().split(/\s+/).filter(Boolean);
      for (const token of tokens) {
        pins += 1;
        const m = PYTHON_HASH_TOKEN.exec(token);
        if (!m) {
          errors.push(`${relPath}: invalid Python hash token "${token.slice(0, 80)}"`);
        } else if (isPlaceholderHex(m[1])) {
          errors.push(`${relPath}: Python hash looks like a placeholder: ${token}`);
        }
      }
    }
  }
  return pins;
}

function checkSha256SumFiles(root, errors) {
  let pins = 0;
  for (const relPath of SHA256SUM_FILES) {
    const file = path.join(root, relPath);
    if (!fs.existsSync(file)) continue;
    const lines = readBoundedText(file).replace(/\r\n?/g, '\n').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed === '' || trimmed.startsWith('#')) continue;
      const m = /^(\S+)\s+(.+)$/.exec(trimmed);
      pins += 1;
      if (!m) {
        errors.push(`${relPath}:${i + 1}: expected '<64-hex>  <target>', got ${JSON.stringify(trimmed.slice(0, 80))}`);
        continue;
      }
      checkSha256Hex(relPath, `line ${i + 1} (${m[2].trim()})`, m[1], errors);
    }
  }
  return pins;
}

function collectFiles(root) {
  const wfDir = path.join(root, '.github', 'workflows');
  const actDir = path.join(root, '.github', 'actions');
  const scriptsDir = path.join(root, 'scripts');

  const workflows = fs.existsSync(wfDir)
    ? fs.readdirSync(wfDir, { withFileTypes: true }).filter((e) => e.isFile() && /\.ya?ml$/.test(e.name)).map((e) => path.join(wfDir, e.name)).sort()
    : [];
  const actions = fs.existsSync(actDir)
    ? fs.readdirSync(actDir, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) =>
        ['action.yml', 'action.yaml'].map((n) => path.join(actDir, e.name, n)).filter((f) => fs.existsSync(f))
      ).sort()
    : [];
  const shellPins = [];
  if (fs.existsSync(scriptsDir)) {
    for (const entry of fs.readdirSync(scriptsDir, { withFileTypes: true })) {
      if (entry.isFile() && /^install-.*\.sh$/.test(entry.name)) {
        shellPins.push(path.join(scriptsDir, entry.name));
      }
    }
  }
  for (const extra of [
    '.github/actions/ci-setup/install-tools.sh',
    '.github/actions/ci-setup/libreoffice-suite.env',
    'docker/sharp-libvips/env.sh',
  ]) {
    const abs = path.join(root, extra);
    if (fs.existsSync(abs)) shellPins.push(abs);
  }
  shellPins.sort();
  const compose = COMPOSE_FILES.map((f) => path.join(root, f)).filter((f) => fs.existsSync(f));
  return { workflows, actions, shellPins, compose };
}

export async function runPinDigestCheck(root = ROOT) {
  const errors = [];
  const { workflows, actions, shellPins, compose } = collectFiles(root);
  const yamlEntries = await parseYamlFiles([...workflows, ...actions]);
  const composeEntries = await parseYamlFiles(compose);

  let totalPins = 0;
  for (const entry of yamlEntries) {
    if (entry.error) {
      errors.push(`${rel(root, entry.file)}: YAML parse error: ${entry.error}`);
      continue;
    }
    totalPins += checkWorkflowOrAction(root, entry, workflows.includes(entry.file), errors);
  }

  for (const file of shellPins) {
    totalPins += checkShellPinFile(root, file, errors);
  }

  const s3PinFile = path.join(root, '.github/actions/ci-setup/s3-test-server-image.txt');
  if (fs.existsSync(s3PinFile)) {
    totalPins += 1;
    checkImageDigest('.github/actions/ci-setup/s3-test-server-image.txt', 'image pin', readBoundedText(s3PinFile).trim(), errors);
  }

  totalPins += checkSha256SumFiles(root, errors);
  totalPins += checkComposeFiles(root, composeEntries, errors);
  totalPins += checkDockerfiles(root, errors);
  totalPins += checkPythonHashes(root, errors);

  return { errors, totalPins, workflows: workflows.length, actions: actions.length, shellPins: shellPins.length };
}

function parseArgs(argv) {
  let root = ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--root') throw new Error(`unknown argument "${argv[i]}"`);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) throw new Error('--root requires a directory path');
    root = path.resolve(next);
    i += 1;
  }
  return { root };
}

async function main() {
  let root;
  try {
    ({ root } = parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`ci-pin-digest-check: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  const result = await runPinDigestCheck(root);
  if (result.errors.length > 0) {
    for (const err of result.errors) console.error(`ci-pin-digest-check: ${err}`);
    console.error(`ci-pin-digest-check: ${result.errors.length} error(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(
    `ci-pin-digest-check: ${result.totalPins} pin/digest check(s) passed across ${result.workflows} workflow(s), ${result.actions} action(s), and ${result.shellPins} pin script(s)`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`ci-pin-digest-check: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  });
}
