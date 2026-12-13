import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The apt layer of each image names the date of its last Debian security refresh (`SECURITY_UPDATES`): the registry layer cache keeps
 * the packages of the build that made the layer, so moving the date is what brings a fixed Debian package into the image.
 */

const read = (file: string): string => readFileSync(path.join(__dirname, '..', file), 'utf8');

describe.each(['Dockerfile.worker', 'Dockerfile.web'])('the security refresh of %s', (file) => {
  const text = read(file);

  it('declares the refresh date and uses it in the layer that upgrades the packages', () => {
    const declared = /^ARG SECURITY_UPDATES=(\d{4}-\d{2}-\d{2})$/m.exec(text);
    expect(declared?.[1]).toMatch(/^20\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/);
    const after = text.slice(declared!.index);
    const run = after.slice(after.indexOf('\nRUN '), after.indexOf('apt-get upgrade -y --no-install-recommends'));
    expect(run.split('\n')[1]).toBe('RUN echo "security updates of ${SECURITY_UPDATES}" \\');
    expect(run.match(/\nRUN /g)).toHaveLength(1);
  });
});
