#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PINNED = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const IMAGE_DIGEST = /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const ALLOWED_RUNNERS = /^(ubuntu-24\.04|ubuntu-24\.04-arm)$/;
const DEFAULT_MAX_JOB_TIMEOUT_MINUTES = 60;
const LIGHTWEIGHT_MAX_JOB_TIMEOUT_MINUTES = 10;
const LIGHTWEIGHT_JOBS = new Set([
  'ci.yml:changes',
  'ci.yml:workflow-lint',
  'ci.yml:pin-digest',
  'ci.yml:verify',
  'deploy-docs.yml:deploy',
  'deploy-oci.yml:gate',
  'deploy-oci.yml:purge-edge-cache',
  'deploy-oci.yml:dispatch-probe',
  'nightly.yml:licenses',
  'nightly.yml:libreoffice-backports',
  'nightly.yml:realworld-gate',
  'regression-corpus.yml:plan',
  'regression-corpus.yml:gate',
  'rerun-unacquired.yml:rerun',
  'soak-test.yml:plan',
  'uptime.yml:probe',
]);
const LONG_RUNNING_JOB_MAX_TIMEOUT_MINUTES = {
  'deploy-oci.yml:build': 120,
  'deploy-oci.yml:promote': 105,
  'regression-corpus.yml:shard': 90,
  'production-probe.yml:probe': 180,
  'soak-test.yml:endurance-soak': 340,
};

function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeWorkflow(document) {
  if (isMapping(document) && document['true'] !== undefined && document.on === undefined) {
    document.on = document['true'];
  }
  return document;
}

function readYamlWithPackage(files) {
  return import('yaml').then(({ parse }) =>
    files.map((file) => {
      try {
        return { file, doc: parse(fs.readFileSync(file, 'utf8')) };
      } catch (error) {
        return { file, error: error instanceof Error ? error.message : String(error) };
      }
    })
  );
}

function readYamlWithRuby(files) {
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
  const result = spawnSync('ruby', ['-e', script, ...files], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`YAML parsing fallback failed: ${(result.stderr || result.stdout || 'unknown error').trim()}`);
  }
  const parsed = JSON.parse(result.stdout);
  return files.map((file) => {
    const entry = parsed[file];
    if (!entry) return { file, error: 'no parser result' };
    if (!entry.ok) return { file, error: entry.error };
    return { file, doc: normalizeWorkflow(entry.doc) };
  });
}

async function readYamlFiles(files) {
  try {
    return await readYamlWithPackage(files);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes('Cannot find package') && !message.includes('ERR_MODULE_NOT_FOUND')) throw error;
    return readYamlWithRuby(files);
  }
}

function checkUses(root, file, uses, where, errors) {
  if (typeof uses !== 'string' || uses.trim() === '') {
    errors.push(`${file}: ${where}: uses must be a non-empty string`);
    return;
  }
  if (uses.startsWith('./')) {
    const relative = uses.replace(/^\.\//, '');
    const target = path.join(root, relative);
    const resolved = /\.ya?ml$/.test(uses) ? target : path.join(target, 'action.yml');
    const alternate = /\.ya?ml$/.test(uses) ? target : path.join(target, 'action.yaml');
    if (!fs.existsSync(resolved) && !fs.existsSync(alternate)) {
      errors.push(`${file}: ${where}: local uses target does not exist: ${uses}`);
    }
    return;
  }
  if (uses.startsWith('docker://')) {
    const image = uses.slice('docker://'.length);
    const at = image.lastIndexOf('@');
    if (at === -1 || !DIGEST.test(image.slice(at + 1))) {
      errors.push(`${file}: ${where}: container action must be pinned by sha256 digest: ${uses}`);
    }
    return;
  }
  const at = uses.lastIndexOf('@');
  const reference = at === -1 ? '' : uses.slice(at + 1);
  if (!/^[^@\s]+\/[^@\s]+$/.test(at === -1 ? '' : uses.slice(0, at)) || !PINNED.test(reference)) {
    errors.push(`${file}: ${where}: remote uses must be pinned to a full commit SHA: ${uses}`);
  }
}

function checkPermissions(file, permissions, where, errors) {
  if (permissions === undefined) return;
  if (permissions === 'write-all') {
    errors.push(`${file}: ${where}: write-all permissions are not allowed`);
    return;
  }
  if (typeof permissions === 'string') return;
  if (!isMapping(permissions)) {
    errors.push(`${file}: ${where}: permissions must be a mapping or a named level`);
    return;
  }
  for (const [name, level] of Object.entries(permissions)) {
    if (!['read', 'write', 'none'].includes(String(level))) {
      errors.push(`${file}: ${where}: permission ${name} has unsupported level ${JSON.stringify(level)}`);
    }
  }
}

function checkSteps(root, file, steps, where, errors) {
  if (!Array.isArray(steps) || steps.length === 0) {
    errors.push(`${file}: ${where}: steps must be a non-empty list`);
    return;
  }
  steps.forEach((step, index) => {
    const label = `${where} step ${index + 1}${isMapping(step) && step.name ? ` (${step.name})` : ''}`;
    if (!isMapping(step)) {
      errors.push(`${file}: ${label}: step must be a mapping`);
      return;
    }
    if (step.uses === undefined && step.run === undefined) {
      errors.push(`${file}: ${label}: step needs uses or run`);
    }
    if (step.uses !== undefined && step.run !== undefined) {
      errors.push(`${file}: ${label}: step cannot have both uses and run`);
    }
    if (step.uses !== undefined) checkUses(root, file, step.uses, label, errors);
    if (step.run !== undefined && (typeof step.run !== 'string' || step.run.trim() === '')) {
      errors.push(`${file}: ${label}: run must be a non-empty string`);
    }
    const text = `${step.run ?? ''}\n${step.name ?? ''}`;
    const unmatched = text.replace(/\$\{\{[\s\S]*?\}\}/g, '');
    if (unmatched.includes('${{')) errors.push(`${file}: ${label}: unbalanced expression braces`);
  });
}

function checkTriggers(file, triggers, errors) {
  if (triggers === undefined) {
    errors.push(`${file}: missing on trigger`);
    return;
  }
  const names = isMapping(triggers)
    ? Object.keys(triggers)
    : Array.isArray(triggers)
      ? triggers.map(String)
      : [String(triggers)];
  if (names.includes('pull_request_target')) {
    errors.push(`${file}: pull_request_target trigger is not allowed`);
  }
}

function checkRunner(file, job, name, errors) {
  const runner = job['runs-on'];
  if (runner === undefined) {
    errors.push(`${file}: job ${name}: runs-on is missing`);
    return;
  }
  const labels = Array.isArray(runner) ? runner.map(String) : [String(runner)];
  if (labels.length === 0) {
    errors.push(`${file}: job ${name}: runs-on is empty`);
    return;
  }
  if (labels.some((label) => /latest$/.test(label))) {
    errors.push(`${file}: job ${name}: runner label must not float: ${labels.join(', ')}`);
  }
  const hosted = labels.filter((label) => /^(ubuntu|macos|windows)-/.test(label));
  for (const label of hosted) {
    if (!ALLOWED_RUNNERS.test(label)) errors.push(`${file}: job ${name}: unexpected hosted runner image ${label}`);
  }
}

function hasReleaseTrigger(triggers) {
  if (!isMapping(triggers)) return triggers === 'release' || (Array.isArray(triggers) && triggers.includes('release'));
  if ('release' in triggers) return true;
  if (!isMapping(triggers.push)) return false;
  if (triggers.push.tags !== undefined || triggers.push['tags-ignore'] !== undefined) return true;
  const branches = triggers.push.branches;
  return Array.isArray(branches) && branches.some((branch) => String(branch).toLowerCase().includes('release'));
}

function checkPublishSetupNodeCache(file, jobName, steps, isReleaseWorkflow, errors) {
  if (!Array.isArray(steps)) return;
  const publishesArtifacts =
    isReleaseWorkflow ||
    steps.some((step) => isMapping(step) && typeof step.uses === 'string' && step.uses.startsWith('pypa/gh-action-pypi-publish@'));
  if (!publishesArtifacts) return;
  steps.forEach((step, index) => {
    if (!isMapping(step) || typeof step.uses !== 'string' || !step.uses.startsWith('actions/setup-node@')) return;
    const label = `job ${jobName} step ${index + 1}${step.name ? ` (${step.name})` : ''}`;
    const withMap = isMapping(step.with) ? step.with : {};
    if (withMap.cache !== undefined && withMap.cache !== false && withMap.cache !== '') {
      errors.push(`${file}: ${label}: actions/setup-node must not enable cache in a publishing workflow`);
    }
    if (withMap['package-manager-cache'] !== false) {
      errors.push(`${file}: ${label}: actions/setup-node must set package-manager-cache: false in a publishing workflow`);
    }
  });
}

function checkWorkflow(root, file, raw, errors) {
  const doc = normalizeWorkflow(raw);
  if (!isMapping(doc)) {
    errors.push(`${file}: workflow must be a mapping`);
    return;
  }
  if (typeof doc.name !== 'string' || doc.name.trim() === '') errors.push(`${file}: workflow needs a name`);
  checkTriggers(file, doc.on, errors);
  const isReleaseWorkflow = hasReleaseTrigger(doc.on);
  checkPermissions(file, doc.permissions, 'workflow permissions', errors);
  if (!isMapping(doc.jobs) || Object.keys(doc.jobs).length === 0) {
    errors.push(`${file}: workflow needs a non-empty jobs mapping`);
    return;
  }
  for (const [name, job] of Object.entries(doc.jobs)) {
    if (!isMapping(job)) {
      errors.push(`${file}: job ${name}: must be a mapping`);
      continue;
    }
    checkPermissions(file, job.permissions, `job ${name} permissions`, errors);
    if (job.uses !== undefined) {
      checkUses(root, file, job.uses, `job ${name}`, errors);
      if (job.steps !== undefined) errors.push(`${file}: job ${name}: a reusable workflow job cannot have steps`);
      continue;
    }
    checkRunner(file, job, name, errors);
    const workflowKey = `${path.basename(file)}:${name}`;
    const maxTimeout = LIGHTWEIGHT_JOBS.has(workflowKey)
      ? LIGHTWEIGHT_MAX_JOB_TIMEOUT_MINUTES
      : (LONG_RUNNING_JOB_MAX_TIMEOUT_MINUTES[workflowKey] ?? DEFAULT_MAX_JOB_TIMEOUT_MINUTES);
    const timeout = job['timeout-minutes'];
    if (!Number.isInteger(timeout) || timeout <= 0 || timeout > maxTimeout) {
      errors.push(`${file}: job ${name}: timeout-minutes must be an integer from 1 to ${maxTimeout}, got ${JSON.stringify(timeout)}`);
    }
    if (isMapping(job.services)) {
      for (const [svcName, svc] of Object.entries(job.services)) {
        if (!isMapping(svc) || typeof svc.image !== 'string' || !IMAGE_DIGEST.test(svc.image)) {
          errors.push(`${file}: job ${name} service ${svcName}: image must be pinned by @sha256 digest, got ${JSON.stringify(isMapping(svc) ? svc.image : svc)}`);
        }
      }
    }
    if (job.container !== undefined) {
      const containerImage = typeof job.container === 'string'
        ? job.container
        : (isMapping(job.container) ? job.container.image : undefined);
      if (typeof containerImage !== 'string' || !IMAGE_DIGEST.test(containerImage)) {
        errors.push(`${file}: job ${name} container: image must be pinned by @sha256 digest, got ${JSON.stringify(containerImage ?? job.container)}`);
      }
    }
    checkSteps(root, file, job.steps, `job ${name}`, errors);
    checkPublishSetupNodeCache(file, name, job.steps, isReleaseWorkflow, errors);
  }
}

function checkAction(root, file, raw, errors) {
  const doc = normalizeWorkflow(raw);
  if (!isMapping(doc)) {
    errors.push(`${file}: action must be a mapping`);
    return;
  }
  if (typeof doc.name !== 'string' || doc.name.trim() === '') errors.push(`${file}: action needs a name`);
  if (typeof doc.description !== 'string' || doc.description.trim() === '') errors.push(`${file}: action needs a description`);
  if (!isMapping(doc.runs)) {
    errors.push(`${file}: action needs a runs mapping`);
    return;
  }
  const runtime = doc.runs.using;
  if (runtime === 'composite') {
    checkSteps(root, file, doc.runs.steps, 'composite', errors);
    return;
  }
  if (typeof runtime === 'string' && runtime.startsWith('node')) {
    const main = doc.runs.main;
    if (typeof main !== 'string' || !fs.existsSync(path.join(root, main))) {
      errors.push(`${file}: action main entry does not exist: ${JSON.stringify(main)}`);
    }
    return;
  }
  if (runtime === 'docker') {
    if (typeof doc.runs.image !== 'string' || doc.runs.image.trim() === '') {
      errors.push(`${file}: docker action needs an image`);
    }
    return;
  }
  errors.push(`${file}: unsupported action runtime ${JSON.stringify(runtime)}`);
}

function listFiles(dir, suffix) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && suffix.test(entry.name))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

function collect(root) {
  const workflowsDir = path.join(root, '.github', 'workflows');
  const actionsDir = path.join(root, '.github', 'actions');
  const workflows = fs.existsSync(workflowsDir) ? listFiles(workflowsDir, /\.ya?ml$/) : [];
  const actions = fs.existsSync(actionsDir)
    ? fs
        .readdirSync(actionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .flatMap((entry) =>
          ['action.yml', 'action.yaml']
            .map((name) => path.join(actionsDir, entry.name, name))
            .filter((file) => fs.existsSync(file))
        )
        .sort()
    : [];
  return { workflows, actions };
}

async function main() {
  const rootArg = process.argv.indexOf('--root');
  const root = rootArg === -1 ? ROOT : path.resolve(process.argv[rootArg + 1] ?? ROOT);
  const { workflows, actions } = collect(root);
  if (workflows.length === 0) {
    console.error('ci-workflow-check: no workflow files found');
    process.exitCode = 1;
    return;
  }
  const files = [...workflows, ...actions];
  const parsed = await readYamlFiles(files);
  const errors = [];
  for (const entry of parsed) {
    if (entry.error) {
      errors.push(`${entry.file}: YAML parse error: ${entry.error}`);
      continue;
    }
    if (workflows.includes(entry.file)) checkWorkflow(root, entry.file, entry.doc, errors);
    else checkAction(root, entry.file, entry.doc, errors);
  }
  if (errors.length > 0) {
    const prefix = `${root}${path.sep}`;
    for (const error of errors) console.error(`ci-workflow-check: ${error.startsWith(prefix) ? error.slice(prefix.length) : error}`);
    console.error(`ci-workflow-check: ${errors.length} error(s)`);
    process.exitCode = 1;
    return;
  }
  console.log(`ci-workflow-check: ${workflows.length} workflow file(s) and ${actions.length} action file(s) passed`);
}

main().catch((error) => {
  console.error(`ci-workflow-check: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
