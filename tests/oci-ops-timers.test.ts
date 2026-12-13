import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The host timers of the hourly guard, the hourly reconcile and the daily sweep of deploy.sh (docs/deploy-oci.md, step 10):
 * each timer starts the one template service with its command as the instance name, at the times the deploy guide gives.
 */

const read = (file: string): string => readFileSync(path.join(__dirname, '..', file), 'utf8');
const setting = (unit: string, key: string): string[] => [...unit.matchAll(new RegExp(`^${key}=(.*)$`, 'gm'))].map((match) => match[1]);

describe('the deploy.sh maintenance timers', () => {
  const service = read('deploy/oci/easyconvert-ops@.service');

  it('runs deploy.sh with the instance name as its command, once, after Docker', () => {
    expect(setting(service, 'ExecStart')).toEqual(['/opt/easyconvert/bin/deploy.sh %i']);
    expect(setting(service, 'Type')).toEqual(['oneshot']);
    expect(setting(service, 'Requires')).toEqual(['docker.service']);
    // root, as the crontab the guide used to name: no User= line.
    expect(setting(service, 'User')).toEqual([]);
  });

  it.each([
    ['guard', '*-*-* *:00:00 UTC'],
    ['reconcile', '*-*-* *:15:00 UTC'],
    ['sweep', '*-*-* 04:30:00 UTC'],
  ])('starts deploy.sh %s at %s and makes up a missed run', (command, calendar) => {
    const timer = read(`deploy/oci/easyconvert-${command}.timer`);
    expect(setting(timer, 'OnCalendar')).toEqual([calendar]);
    expect(setting(timer, 'Unit')).toEqual([`easyconvert-ops@${command}.service`]);
    expect(setting(timer, 'Persistent')).toEqual(['true']);
    expect(setting(timer, 'WantedBy')).toEqual(['timers.target']);
  });

  it('is what the deploy guide tells the operator to install and enable', () => {
    const guide = read('docs/deploy-oci.md');
    const installed = /`sudo install -m 0644 ((?:deploy\/oci\/easyconvert-[^ `]+ )+)\/etc\/systemd\/system\/`/.exec(guide)?.[1].trim().split(' ');
    const enabled = /`sudo systemctl enable --now ((?:easyconvert-[a-z]+\.timer ?)+)`/.exec(guide)?.[1].trim().split(' ');
    const units = readdirSync(path.join(__dirname, '..', 'deploy/oci')).filter((name) => /^easyconvert-(ops@\.service|guard\.timer|reconcile\.timer|sweep\.timer)$/.test(name));
    expect(installed?.map((file) => path.basename(file)).sort()).toEqual(units.sort());
    expect(enabled?.sort()).toEqual(units.filter((name) => name.endsWith('.timer')).sort());
  });
});
