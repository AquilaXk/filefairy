import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { parseDockerfile } from './helpers/dockerfile';

/**
 * The worker image carries the DGN reader. cadkit is MIT OR Apache-2.0 (this repository uses MIT), and the image builds it
 * from one pinned commit in a stage of its own, with the pinned Rust toolchain and the checksums of its Cargo.lock, then
 * copies the binary, its licence text and source note into the runner. The expectations are written out from those terms
 * and from the install script's pins.
 */

const ROOT = path.resolve(__dirname, '..');
const DOCKERFILE = fs.readFileSync(path.join(ROOT, 'Dockerfile.worker'), 'utf-8');
const INSTALL = fs.readFileSync(path.join(ROOT, 'scripts', 'install-cadkit.sh'), 'utf-8');
const stages = parseDockerfile(DOCKERFILE);
const stage = stages.find((candidate) => candidate.name === 'cadkit');
const runner = stages[stages.length - 1];

describe('the cadkit stage of the worker image', () => {
  it('exists, builds on the same base as the runner and runs the pinned install script into /opt/cadkit', () => {
    expect(stage).toBeDefined();
    expect(stage?.baseImage).toBe(runner.baseImage);
    const run = stage?.instructions.filter((instruction) => instruction.keyword === 'RUN').map((instruction) => instruction.argument) ?? [];
    expect(run.some((argument) => argument.includes('ca-certificates'))).toBe(true);
    expect(run.some((argument) => argument.includes('git'))).toBe(true);
    expect(run).toContain('bash /tmp/install-cadkit.sh /opt/cadkit');
    const copies = stage?.instructions.filter((instruction) => instruction.keyword === 'COPY').map((instruction) => instruction.argument) ?? [];
    expect(copies).toContain('scripts/install-cadkit.sh /tmp/install-cadkit.sh');
  });

  it('puts only the program, its licence and provenance documents and its source note into the runner, and checks that it starts', () => {
    const instructions = (keyword: string) => runner.instructions.filter((instruction) => instruction.keyword === keyword).map((instruction) => instruction.argument);
    expect(instructions('COPY').filter((argument) => argument.includes('cadkit'))).toEqual([
      '--from=cadkit /opt/cadkit/bin/cadkit /usr/local/bin/cadkit',
      '--from=cadkit /opt/cadkit/share/doc/cadkit /usr/share/doc/cadkit',
    ]);
    // The notices step collects /usr/share/doc/*/copyright into /licenses; the source note and the extra licence files are copied beside it.
    expect(instructions('RUN').filter((argument) => argument.includes('cadkit'))).toEqual([
      'cadkit --version',
      'cd /usr/share/doc/cadkit && for f in SOURCE NOTICE LICENSE-APACHE PROVENANCE.md; do cp "$f" "/licenses/cadkit.$f" || exit 1; done',
    ]);
  });

  it('is installed before the privileges are dropped, so that the unprivileged account only runs it', () => {
    const copy = runner.instructions.find((instruction) => instruction.argument.includes('/usr/local/bin/cadkit'));
    const user = runner.instructions.find((instruction) => instruction.keyword === 'USER');
    expect(copy).toBeDefined();
    expect(user).toBeDefined();
    expect((copy?.index ?? Infinity) < (user?.index ?? -Infinity)).toBe(true);
  });
});

describe('the install script of the DGN reader', () => {
  it('pins one full commit and checks the version of the workspace and the fetched commit before building', () => {
    expect(INSTALL).toMatch(/^CADKIT_VERSION="\d+\.\d+\.\d+"$/m);
    const commit = /^CADKIT_COMMIT="([0-9a-f]{40})"$/m.exec(INSTALL);
    expect(commit).not.toBeNull();
    expect(INSTALL).toContain('git -C "$source_dir" fetch');
    expect(INSTALL).toMatch(/if \[ "\$fetched" != "\$CADKIT_COMMIT" \]/);
    expect(INSTALL).toContain('grep -q "^version = \\"$CADKIT_VERSION\\"$" "$src/Cargo.toml"');
    expect(INSTALL).not.toMatch(/\bpatch\b|\bgit apply\b|\bsed -i\b/);
  });

  it('pins the Rust toolchain with digests and builds only the command-line program with the lockfile', () => {
    expect(INSTALL).toMatch(/^RUST_VERSION="\d+\.\d+\.\d+"$/m);
    expect(INSTALL.match(/^RUSTC_SHA256_(?:AARCH64|X86_64)="[0-9a-f]{64}"$/gm)).toHaveLength(2);
    expect(INSTALL.match(/^CARGO_SHA256_(?:AARCH64|X86_64)="[0-9a-f]{64}"$/gm)).toHaveLength(2);
    expect(INSTALL.match(/^RUST_STD_SHA256_(?:AARCH64|X86_64)="[0-9a-f]{64}"$/gm)).toHaveLength(2);
    expect(INSTALL).toContain('sha256sum --check --strict -');
    expect(INSTALL).toContain('cargo build --release --locked -p cadkit-cli --bin cadkit');
    expect(INSTALL).toContain('$program" --version');
  });

  it('installs the MIT licence text with the upstream notice and provenance document, and a source note naming the commit and digest', () => {
    expect(INSTALL).toContain('$src/LICENSE-MIT" "$INSTALL_DIR/share/doc/cadkit/copyright"');
    expect(INSTALL).toContain('$src/LICENSE-APACHE" "$INSTALL_DIR/share/doc/cadkit/LICENSE-APACHE"');
    expect(INSTALL).toContain('$src/NOTICE" "$INSTALL_DIR/share/doc/cadkit/NOTICE"');
    expect(INSTALL).toContain('$src/docs/PROVENANCE.md" "$INSTALL_DIR/share/doc/cadkit/PROVENANCE.md"');
    expect(INSTALL).toMatch(/printf '[^']*%s[^']*' \\\n\s+"\$CADKIT_VERSION" "\$CADKIT_COMMIT" "\$CADKIT_URL" "\$RUST_VERSION" "\$host" "\$digest" > "\$INSTALL_DIR\/share\/doc\/cadkit\/SOURCE"/);
  });

  it('links the program into /usr/local/bin when run as root and the directory is not /usr/local', () => {
    expect(INSTALL).toMatch(/if \[ "\$\(id -u\)" -eq 0 \] && \[ "\$INSTALL_DIR" != "\/usr\/local" \]; then\n\s+ln -sf "\$INSTALL_DIR\/bin\/cadkit" \/usr\/local\/bin\/cadkit/);
  });
});
