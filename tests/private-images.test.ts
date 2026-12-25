import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The worker and web packages of the container registry are private (docs/policy-decisions.md, entry 389), because the programs in them
 * are only run as a service and never handed out. Nothing may then read, inspect or tag an image anonymously, and no registry credential
 * may be kept: every consumer logs in with the token of its own run, with the right to read or write packages, before its first use.
 */

const ROOT = path.resolve(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf-8');

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  with?: Record<string, string | boolean>;
}
interface Job {
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  steps?: Step[];
}
interface Workflow {
  env?: Record<string, string>;
  jobs: Record<string, Job>;
}

const WORKFLOW_DIR = path.join(ROOT, '.github', 'workflows');
const workflows = fs.readdirSync(WORKFLOW_DIR).filter((file) => /\.ya?ml$/.test(file)).sort();

/** A step that needs the registry: it pulls, inspects or tags an image, pushes one, or runs the script that pulls them. */
const USES_REGISTRY = /docker pull|docker manifest\b|imagetools (create|inspect)|docker push|ci-commit-gate\.sh|deploy\.sh (deploy|rollback)|type=registry/;
const REGISTRY_SECRET_ENV_KEY = /(?:GHCR|REGISTRY|DOCKER)_(?:TOKEN|PASSWORD|CONFIG|AUTH|SECRET)/i;
const NON_WORKFLOW_SECRET = /secrets\.(?!GITHUB_TOKEN\b)/;
const isLogin = (step: Step) => step.uses?.startsWith('docker/login-action@') === true;
const isSudoTokenStage = (step: Step) =>
  step.env?.GHCR_TOKEN === '${{ secrets.GITHUB_TOKEN }}' && /\bGHCR_TOKEN_FILE=/.test(step.run ?? '');
const isRegistrySecretStep = (step: Step) =>
  isLogin(step) ||
  Object.keys(step.env ?? {}).some((key) => REGISTRY_SECRET_ENV_KEY.test(key)) ||
  /\bGHCR_TOKEN_FILE\b|\bdocker\b[^\n]*\blogin\b/.test(step.run ?? '');

function parseWorkflow(file: string): Workflow {
  return parse(read(path.join('.github', 'workflows', file))) as Workflow;
}

function jobsOf(file: string): Array<[string, Job]> {
  return Object.entries(parseWorkflow(file).jobs);
}

function needsRegistry(step: Step): boolean {
  return isLogin(step) === false && (USES_REGISTRY.test(step.run ?? '') || USES_REGISTRY.test(Object.entries(step.with ?? {}).map(([key, value]) => `${key}: ${String(value)}`).join('\n')) || /build-push-action@/.test(step.uses ?? ''));
}

function activeLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function shellFunction(script: string, name: string): string {
  const match = new RegExp(`^${name}\\(\\) \\{`, 'm').exec(script);
  expect(match, `shell function ${name}`).not.toBeNull();
  const start = match!.index;
  const end = script.indexOf('\n}\n', start);
  expect(end, `end of shell function ${name}`).toBeGreaterThan(start);
  return script.slice(start, end + 2);
}

function assertEnvHasNoLongLivedRegistrySecret(env: Record<string, string> | undefined, label: string): void {
  for (const [key, value] of Object.entries(env ?? {})) {
    if (REGISTRY_SECRET_ENV_KEY.test(key)) {
      expect(String(value), `${label} env.${key}`).not.toMatch(NON_WORKFLOW_SECRET);
    }
  }
}

function assertSudoDeployRegistryAuth(job: Job, first: number): void {
  const steps = job.steps ?? [];
  expect(steps.some(isLogin)).toBe(false);
  expect(job.env?.DOCKER_CONFIG).toBeUndefined();
  const stageIndex = steps.findIndex(isSudoTokenStage);
  expect(stageIndex, 'a GHCR_TOKEN_FILE staging step').toBeGreaterThanOrEqual(0);
  expect(stageIndex).toBeLessThan(first);
  const stageStep = steps[stageIndex];
  const stageLines = activeLines(stageStep.run ?? '');
  expect(stageStep.if).toBe("inputs.action == 'deploy'");
  expect(stageStep.env).toEqual({ GHCR_TOKEN: '${{ secrets.GITHUB_TOKEN }}' });
  const tempDirIdx = stageLines.indexOf('temp_dir="$(readlink -f "$RUNNER_TEMP")"');
  const rmIdx = stageLines.indexOf('rm -f -- "$temp_dir/ghcr.token"');
  const umaskIdx = stageLines.indexOf('umask 077');
  const writeIdx = stageLines.indexOf('printf \'%s\\n\' "$GHCR_TOKEN" > "$temp_dir/ghcr.token"');
  const exportIdx = stageLines.indexOf('echo "GHCR_TOKEN_FILE=$temp_dir/ghcr.token" >> "$GITHUB_ENV"');
  expect(tempDirIdx, 'canonical RUNNER_TEMP lookup').toBeGreaterThanOrEqual(0);
  expect(rmIdx, 'stale ghcr.token removal').toBeGreaterThan(tempDirIdx);
  expect(umaskIdx, 'umask 077 before token write').toBeGreaterThanOrEqual(0);
  expect(writeIdx, 'GHCR_TOKEN file write').toBeGreaterThan(umaskIdx);
  expect(writeIdx, 'stale removal before token write').toBeGreaterThan(rmIdx);
  expect(exportIdx, 'GHCR_TOKEN_FILE export to GITHUB_ENV').toBeGreaterThan(writeIdx);
  const deployStep = steps[first];
  expect(deployStep.if).toBe("inputs.action == 'deploy'");
  expect(deployStep.run).toBe('exec sudo -n /opt/easyconvert/bin/deploy.sh deploy "$IMAGE_REF"');
  expect(deployStep.env?.GHCR_USERNAME).toBe('${{ github.actor }}');
  expect(deployStep.env?.DOCKER_CONFIG).toBeUndefined();
  expect(steps.some((step) => /\bdocker\b/.test(activeLines(step.run ?? '').join('\n')))).toBe(false);
  expect(job.permissions?.packages).toBe('read');
}

function assertDeployScriptRegistryCleanup(): void {
  const deployScript = read('deploy/oci/deploy.sh');
  expect(deployScript).toMatch(/^GHCR_REGISTRY='ghcr\.io'$/m);
  expect(shellFunction(deployScript, 'verify_sudo_bin_ownership')).toContain('unset DOCKER_CONFIG');

  const loginBegin = shellFunction(deployScript, 'ghcr_login_begin');
  expect(loginBegin).toContain('verify_caller_file "$token_file" "GHCR_TOKEN_FILE" 1');
  expect(loginBegin).toContain('open_verified_caller_fd8 "$token_file" "GHCR_TOKEN_FILE" 1');
  expect(loginBegin).toContain('DOCKER_CFG_DIR="$(umask 077 && mktemp -d)"');
  expect(loginBegin).toContain('DOCKER_CONFIG="$DOCKER_CFG_DIR" docker login "$GHCR_REGISTRY" --username "$ghcr_user" --password-stdin');
  expect(shellFunction(deployScript, 'pin')).toContain('DOCKER_CONFIG="$DOCKER_CFG_DIR" docker pull');

  const loginEnd = shellFunction(deployScript, 'ghcr_login_end');
  expect(loginEnd).toContain('DOCKER_CONFIG="$DOCKER_CFG_DIR" docker logout "$GHCR_REGISTRY"');
  expect(loginEnd).toContain('rm -rf -- "$DOCKER_CFG_DIR"');

  expect(shellFunction(deployScript, 'cleanup_exit')).toContain('[ -z "$DOCKER_CFG_DIR" ] || rm -rf -- "$DOCKER_CFG_DIR"');
  expect(deployScript).toMatch(/^trap cleanup_exit EXIT$/m);
  expect(deployScript).toMatch(/^trap cancelled_early INT TERM$/m);

  const deployFn = shellFunction(deployScript, 'deploy');
  const ownershipIdx = deployFn.indexOf('verify_sudo_bin_ownership');
  const beginIdx = deployFn.indexOf('ghcr_login_begin');
  const workerPinIdx = deployFn.indexOf('pin "$WORKER_REPO" "$ref"');
  const webPinIdx = deployFn.indexOf('pin "$WEB_REPO" "$ref"');
  const endIdx = deployFn.indexOf('ghcr_login_end');
  expect(ownershipIdx).toBeGreaterThan(0);
  expect(beginIdx).toBeGreaterThan(ownershipIdx);
  expect(workerPinIdx).toBeGreaterThan(beginIdx);
  expect(webPinIdx).toBeGreaterThan(workerPinIdx);
  expect(endIdx).toBeGreaterThan(webPinIdx);
}

function assertSudoersRegistryIsolation(): void {
  const sudoersLines = activeLines(read('deploy/oci/easyconvert-deploy.sudoers'));
  const defaultsLine = sudoersLines.find((line) => line.startsWith('Defaults!/opt/easyconvert/bin/deploy.sh '));
  expect(defaultsLine).toBe(
    'Defaults!/opt/easyconvert/bin/deploy.sh !setenv, env_reset, always_set_home, env_keep="ENV_FILE ANONYMOUS_DAILY_LIMIT GHCR_TOKEN_FILE GHCR_USERNAME"'
  );
  for (const line of sudoersLines) {
    expect(line).not.toMatch(/!always_set_home/);
    expect(line).not.toMatch(/env_keep\s*\+?=.*(?:DOCKER_CONFIG|\bHOME\b|SOURCE_DIR)/);
  }
}

describe('the private worker and web packages', () => {
  const consumers = workflows.flatMap((file) => jobsOf(file).filter(([, job]) => (job.steps ?? []).some(needsRegistry)).map(([name, job]) => ({ where: `${file} ${name}`, job })));

  it('finds the jobs that use the registry: the image build, the promotion, the deploy gate, the deploy and the nightly jobs that read the layer cache or the images', () => {
    expect(consumers.map((consumer) => consumer.where)).toEqual(expect.arrayContaining([
      'ci.yml container',
      'deploy-oci.yml build',
      'deploy-oci.yml promote',
      'deploy-oci.yml gate',
      'deploy-oci.yml deploy',
      'nightly.yml bench-parity-office-image',
      'nightly.yml trivy',
    ]));
  });

  for (const consumer of consumers) {
    it(`${consumer.where} logs in to ghcr.io with the token of the run before its first use of the registry, and asks for the packages scope`, () => {
      const steps = consumer.job.steps ?? [];
      const first = steps.findIndex(needsRegistry);
      expect(first, 'a registry-using step').toBeGreaterThanOrEqual(0);
      expect(['read', 'write']).toContain(consumer.job.permissions?.packages);
      if (consumer.where === 'deploy-oci.yml deploy') {
        assertSudoDeployRegistryAuth(consumer.job, first);
        return;
      }
      const login = steps.findIndex(isLogin);
      expect(login, 'a login step').toBeGreaterThanOrEqual(0);
      expect(login).toBeLessThan(first);
      expect(steps[login].with).toMatchObject({ registry: 'ghcr.io', username: '${{ github.actor }}', password: '${{ secrets.GITHUB_TOKEN }}' });
    });
  }

  it('keeps no registry credential: the only secret any workflow gives to a login is the workflow token', () => {
    for (const file of workflows) {
      const workflow = parseWorkflow(file);
      assertEnvHasNoLongLivedRegistrySecret(workflow.env, file);
      for (const [name, job] of Object.entries(workflow.jobs)) {
        assertEnvHasNoLongLivedRegistrySecret(job.env, `${file} ${name}`);
        for (const step of (job.steps ?? []).filter(isRegistrySecretStep)) {
          const serialized = JSON.stringify({ with: step.with, env: step.env, run: step.run });
          expect(serialized, `${file} ${name}`).not.toMatch(NON_WORKFLOW_SECRET);
          if (isLogin(step)) {
            expect(step.with?.registry, `${file} ${name}`).toBe('ghcr.io');
          }
        }
      }
    }
  });

  it('removes the ephemeral GHCR token file and root-owned DOCKER_CONFIG login when the deploy job ends', () => {
    const deploySteps = jobsOf('deploy-oci.yml').find(([name]) => name === 'deploy')?.[1].steps ?? [];
    expect(deploySteps.some(isLogin)).toBe(false);
    const lastSudoIndex = deploySteps.findLastIndex((step) => /\bsudo -n \/opt\/easyconvert\/bin\/deploy\.sh\b/.test(step.run ?? ''));
    const cleanupIndex = deploySteps.findIndex((step, index) => index > lastSudoIndex && step.if === 'always()' && (step.run ?? '').includes('ghcr.token'));
    expect(lastSudoIndex).toBeGreaterThanOrEqual(0);
    expect(cleanupIndex).toBeGreaterThan(lastSudoIndex);
    const cleanupLines = activeLines(deploySteps[cleanupIndex].run ?? '');
    expect(cleanupLines.some((line) => line.startsWith('temp_dir="$(readlink -f "$RUNNER_TEMP"'))).toBe(true);
    const rmLines = cleanupLines.filter(
      (line) => /^rm -f\b/.test(line) && line.includes('"$temp_dir/ghcr.token"') && line.includes('"$RUNNER_TEMP/ghcr.token"')
    );
    expect(rmLines.length).toBeGreaterThanOrEqual(1);

    assertDeployScriptRegistryCleanup();
    assertSudoersRegistryIsolation();
  });

  it('says in the docs that the images are private and run as a service, and no longer calls them public', () => {
    const deploy = read('docs/deploy-oci.md');
    expect(deploy).toMatch(/Container images \| GHCR, private packages/);
    expect(deploy).not.toMatch(/GHCR, public repository/);
    const licensing = read('docs/licensing.md');
    expect(licensing).toMatch(/images are private/i);
    expect(licensing).toMatch(/complete corresponding source/);
    const policy = read('docs/policy-decisions/200-399.md');
    expect(policy).toMatch(/^## 389\. The worker and web images are private packages/m);
    expect(policy).toMatch(
      /The open TODO line about the source and relinking terms of GNU MP and the GPL-2\.0-or-later Haskell packages of pandoc is removed, since those terms bind a recipient of the program and there is none\./
    );
    expect(policy).toMatch(
      /A private package that only our own jobs read keeps the programs inside our own service\./
    );
  });
});
