import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LibreOfficePoolManager, standaloneProfileArguments } from '../src/worker/libreoffice-pool';
import { writeKeepExcelObjectsSetting, writeOfficeProfile } from '../src/worker/libreoffice-profile';
import { hasSafeFlatOdfEmbeddedObject, withFlatOdfEmbeddedObjectRetry, type OfficeSuiteRun } from '../src/worker/office-suite-route';
import { SandboxedProcessError, type SandboxedExecutionOptions, type SandboxedExecutionResult } from '../src/lib/security/process-sandbox';

/**
 * Every office suite run starts from the fixed profile: macros off, links never updated. The settings are read back from the file the suite
 * reads (`user/registrymodifications.xcu`) at the moment the program is started, in the standalone run, in a pool slot, and in the
 * readiness probe; `tests/office-import-filters.test.ts` checks the names against the schema of the installed suite.
 */

const SETTINGS = [
  ['/org.openoffice.Office.Common/Security/Scripting', 'MacroSecurityLevel', '3'],
  ['/org.openoffice.Office.Common/Security/Scripting', 'DisableMacrosExecution', 'true'],
  ['/org.openoffice.Office.Common/Security/Scripting', 'DisableActiveContent', 'true'],
  ['/org.openoffice.Office.Common/Security/Scripting', 'BlockUntrustedRefererLinks', 'true'],
  ['/org.openoffice.Office.Calc/Content/Update', 'Link', '2'],
  ['/org.openoffice.Office.Writer/Content/Update', 'Link', '2'],
] as const;

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const scratch = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixed-profile-'));
  made.push(dir);
  return dir;
};

const registry = (profileRoot: string): string => fs.readFileSync(path.join(profileRoot, 'user', 'registrymodifications.xcu'), 'utf-8');

function expectFixedSettings(xcu: string): void {
  for (const [section, name, value] of SETTINGS) {
    expect(xcu, `${section} ${name}`).toContain(`<item oor:path="${section}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>`);
  }
}

describe('the fixed office profile', () => {
  it('turns macros off and never updates links', () => {
    const root = scratch();
    writeOfficeProfile(root);
    const xcu = registry(root);
    expectFixedSettings(xcu);
    expect(xcu).not.toContain('ExcelToCalc');
    expect(fs.statSync(path.join(root, 'user', 'registrymodifications.xcu')).mode & 0o777).toBe(0o600);
  });

  it('keeps the setting for embedded Excel objects beside the fixed ones, and does not drop them', () => {
    const root = scratch();
    writeKeepExcelObjectsSetting(root);
    const xcu = registry(root);
    expectFixedSettings(xcu);
    expect(xcu).toMatch(/<prop oor:name="ExcelToCalc" oor:op="fuse"><value>false<\/value><\/prop>/);
  });

  it('is written for the standalone run of every source, with the import filter of a declared format and none for a detected one', () => {
    const word = scratch();
    expect(standaloneProfileArguments(word, {}, 'docx', `${word}/input.docx`)).toEqual([`-env:UserInstallation=file://${word}/user`, '--infilter=MS Word 2007 XML']);
    expectFixedSettings(registry(`${word}/user`));
    const html = scratch();
    expect(standaloneProfileArguments(html, {}, 'html', `${html}/input.html`)).toEqual([`-env:UserInstallation=file://${html}/user`]);
    expectFixedSettings(registry(`${html}/user`));
    const keep = scratch();
    fs.writeFileSync(`${keep}/input.ppt`, 'not a compound file');
    standaloneProfileArguments(keep, { keepEmbeddedExcelObjects: true }, 'ppt', `${keep}/input.ppt`);
    expect(registry(`${keep}/user`)).toContain('ExcelToCalc');
  });

  it('is written again before every job of a pool slot, so one job cannot hand a changed profile to the next', async () => {
    const seen: string[] = [];
    let slotProfile = '';
    const executor = async (_binary: string, args: string[], _options?: SandboxedExecutionOptions): Promise<SandboxedExecutionResult> => {
      const installation = args.find((arg) => arg.startsWith('-env:UserInstallation=file://'))!.slice('-env:UserInstallation=file://'.length);
      slotProfile = installation;
      if (args.includes('--convert-to')) {
        seen.push(registry(installation));
        // The suite writes its settings back when it ends: this job leaves macros allowed and links always updated.
        fs.writeFileSync(path.join(installation, 'user', 'registrymodifications.xcu'), registry(installation).replace('<value>3</value>', '<value>0</value>').replace(/<value>2<\/value>/g, '<value>0</value>'));
        fs.writeFileSync(path.join(args[args.indexOf('--outdir') + 1], 'input.pdf'), '%PDF-1.4\n');
      }
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, durationMs: 0, sandboxed: true, sandboxType: 'host' };
    };
    const pool = new LibreOfficePoolManager({ minWorkers: 0, maxWorkers: 1, enabled: true, sofficePath: '/mock/soffice', executor, readinessProbe: false });
    try {
      await pool.convert(Buffer.from('one'), 'docx', 'pdf', {}, 'one.docx');
      expect(registry(slotProfile)).toContain('<value>0</value>');
      await pool.convert(Buffer.from('two'), 'docx', 'pdf', {}, 'two.docx');
      expect(seen).toHaveLength(2);
      for (const xcu of seen) expectFixedSettings(xcu);
    } finally {
      await pool.shutdown();
    }
  });

  it('is in place before the pre-warm run and the conversion of a pool slot, and the conversion names the import filter', async () => {
    const calls: Array<{ args: string[]; profile: string | undefined }> = [];
    const executor = async (_binary: string, args: string[], _options?: SandboxedExecutionOptions): Promise<SandboxedExecutionResult> => {
      const installation = args.find((arg) => arg.startsWith('-env:UserInstallation=file://'))?.slice('-env:UserInstallation=file://'.length);
      calls.push({ args, profile: installation && fs.existsSync(path.join(installation, 'user', 'registrymodifications.xcu')) ? registry(installation) : undefined });
      const outdir = args[args.indexOf('--outdir') + 1];
      if (outdir) fs.writeFileSync(path.join(outdir, 'input.pdf'), '%PDF-1.4\n');
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0, durationMs: 0, sandboxed: true, sandboxType: 'host' };
    };
    const pool = new LibreOfficePoolManager({ minWorkers: 0, maxWorkers: 1, enabled: true, sofficePath: '/mock/soffice', executor, readinessProbe: false });
    try {
      await pool.convert(Buffer.from('word'), 'docx', 'pdf', {}, 'letter.docx');
      expect(calls.length).toBeGreaterThanOrEqual(2);
      for (const call of calls) {
        expect(call.profile, `profile when ${call.args.slice(0, 6).join(' ')} starts`).toBeDefined();
        expectFixedSettings(call.profile!);
      }
      const conversion = calls.find((call) => call.args.includes('--convert-to'))!;
      expect(conversion.args).toContain('--infilter=MS Word 2007 XML');
      expect(conversion.args.indexOf('--infilter=MS Word 2007 XML')).toBeLessThan(conversion.args.indexOf('--convert-to'));
    } finally {
      await pool.shutdown();
    }
  });

  it('omits only DisableActiveContent when allowFlatOdfEmbeddedObjects is set, keeping all macro and link locks', () => {
    const root = scratch();
    writeOfficeProfile(root, { allowFlatOdfEmbeddedObjects: true });
    const xcu = registry(root);
    expect(xcu).not.toContain('DisableActiveContent');
    for (const [section, name, value] of SETTINGS) {
      if (name === 'DisableActiveContent') continue;
      expect(xcu, `${section} ${name}`).toContain(`<item oor:path="${section}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>`);
    }
  });

  it('hasSafeFlatOdfEmbeddedObject allows inline ODF chart objects and rejects OLE, DDE, scripts, active elements, namespace-prefix bypasses, entity-encoded hrefs, and DOCTYPE', () => {
    const ns =
      'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ' +
      'xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" ' +
      'xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" ' +
      'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" ' +
      'xmlns:script="urn:oasis:names:tc:opendocument:xmlns:script:1.0" ' +
      'xmlns:ooo="http://openoffice.org/2004/office" ' +
      'xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" ' +
      'xmlns:xforms="http://www.w3.org/2002/xforms" ' +
      'xmlns:xlink="http://www.w3.org/1999/xlink"';
    const safeChart =
      `<office:document ${ns} office:mimetype="application/vnd.oasis.opendocument.spreadsheet">` +
      '<office:scripts><office:script script:language="ooo:Basic"><ooo:libraries><ooo:library-embedded ooo:name="Standard"/></ooo:libraries></office:script></office:scripts>' +
      `<office:body><draw:object><office:document ${ns} office:mimetype="application/vnd.oasis.opendocument.chart"><chart:chart xlink:href=".."/></office:document></draw:object></office:body></office:document>`;
    expect(hasSafeFlatOdfEmbeddedObject(safeChart)).toBe(true);
    expect(hasSafeFlatOdfEmbeddedObject(`\uFEFF${safeChart}`)).toBe(true);
    expect(hasSafeFlatOdfEmbeddedObject(`<office:document ${ns}><office:body><table:table/></office:body></office:document>`)).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('<draw:object>', '<draw:object><draw:object-ole/>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('<office:body>', '<office:body><table:dde-link/>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('<office:body>', '<office:body><ooo:module ooo:name="M1"/>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('<office:body>', '<office:body><script:event-listener/>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('xlink:href=".."', 'xlink:href="https://evil.example/x"'))).toBe(false);
    // Namespace-prefix, entity-encoding, linked-object, active-tag, comment-spoof, and DOCTYPE bypasses must all fail closed.
    expect(hasSafeFlatOdfEmbeddedObject(`<office:document ${ns} xmlns:d="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><office:body><draw:object><office:document ${ns}/></draw:object><d:object-ole/></office:body></office:document>`)).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(`<office:document ${ns} xmlns:x="http://www.w3.org/1999/xlink"><office:body><draw:object><office:document ${ns}/></draw:object><draw:image x:href="http://169.254.169.254/"/></office:body></office:document>`)).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('xlink:href=".."', 'xlink:href="&#x66;ile:///etc/passwd"'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('</office:body>', '<draw:applet/></office:body>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('</office:body>', '<draw:floating-frame/></office:body>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('</office:body>', '<table:table-source/></office:body>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('</office:body>', '<form:form/></office:body>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('</office:body>', '<draw:object xlink:href="../../etc/passwd"/></office:body>'))).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(`<office:document ${ns}><!-- <office:document --><draw:object/></office:document>`)).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(`<!DOCTYPE office:document [<!ENTITY x "y">]>${safeChart}`)).toBe(false);
    expect(hasSafeFlatOdfEmbeddedObject(safeChart.replace('<ooo:libraries>', 'Sub Main(): End Sub<ooo:libraries>'))).toBe(false);
  });

  it('withFlatOdfEmbeddedObjectRetry retries safe embedded-chart Flat ODF load failures once and never retries hostile or non-Flat-ODF inputs', async () => {
    const ns = 'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"';
    const safeChart = Buffer.from(`<office:document ${ns}><draw:object><office:document ${ns} office:mimetype="application/vnd.oasis.opendocument.chart"/></draw:object></office:document>`);
    const hostileOle = Buffer.from(`<office:document ${ns} xmlns:d="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0"><draw:object><office:document ${ns}/><d:object-ole/></draw:object></office:document>`);
    const loadErr = new SandboxedProcessError('Error: source file could not be loaded', 1, 'Error: source file could not be loaded', null, 'soffice');
    const ok = { buffer: Buffer.from('ok'), mimeType: 'application/pdf', filename: 'out.pdf', size: 2, engineUsed: 'native-soffice' as const, executionTimeMs: 1 };

    const seenOpts: Array<Record<string, unknown>> = [];
    const run: OfficeSuiteRun = async (_input, _src, _tgt, opts) => {
      seenOpts.push({ ...(opts ?? {}) });
      if (!opts?.allowFlatOdfEmbeddedObjects) throw loadErr;
      return ok;
    };

    expect(await withFlatOdfEmbeddedObjectRetry(run)(safeChart, 'fods', 'xlsx', {}, 'chart.fods')).toBe(ok);
    expect(seenOpts).toEqual([{}, { allowFlatOdfEmbeddedObjects: true }]);

    seenOpts.length = 0;
    await expect(withFlatOdfEmbeddedObjectRetry(run)(hostileOle, 'fods', 'xlsx', {}, 'ole.fods')).rejects.toBe(loadErr);
    expect(seenOpts).toEqual([{}]);

    seenOpts.length = 0;
    await expect(withFlatOdfEmbeddedObjectRetry(run)(safeChart, 'ods', 'xlsx', {}, 'plain.ods')).rejects.toBe(loadErr);
    expect(seenOpts).toEqual([{}]);
  });
});
