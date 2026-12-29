import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseDockerfile } from './helpers/dockerfile';
import { skipUnless } from './helpers/strict-skip';

/**
 * The worker image carries the ONNX Korean OCR engine: the models (PaddleOCR weights, Apache-2.0, converted by RapidOCR, Apache-2.0), the
 * onnxruntime native library (MIT, built statically from libraries that have notices of their own) and the notices that go with them. The
 * npm package of onnxruntime ships no licence file, so the install script fetches them by digest and the image copies them to /licenses.
 * The expectations come from the licence terms (the text and the notices ship with what they cover) and from the pins of the script.
 */

const ROOT = path.resolve(__dirname, '..');
const DOCKERFILE = fs.readFileSync(path.join(ROOT, 'Dockerfile.worker'), 'utf-8');
const INSTALL_FILE = path.join(ROOT, 'scripts', 'install-onnx-ocr-models.sh');
const INSTALL = fs.readFileSync(INSTALL_FILE, 'utf-8');
const VERIFY_CONTAINER = fs.readFileSync(path.join(ROOT, 'scripts', 'verify-worker-container.sh'), 'utf-8');
const LICENSING = fs.readFileSync(path.join(ROOT, 'docs', 'licensing.md'), 'utf-8');
const EXPECTED_MODEL_FILES = [
  'det.onnx',
  'cls.onnx',
  'rec.onnx',
  'dict.txt',
  'rec-eng.onnx',
  'dict-eng.txt',
  'rec-cjk.onnx',
  'dict-cjk.txt',
  'rec-latin.onnx',
  'dict-latin.txt',
  'rec-arabic.onnx',
  'dict-arabic.txt',
  'rec-eslav.onnx',
  'dict-eslav.txt',
  'rec-htr.onnx',
  'dict-htr.json',
] as const;
const PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf-8')) as { dependencies: Record<string, string> };
const stages = parseDockerfile(DOCKERFILE);
const stage = stages.find((candidate) => candidate.name === 'ocronnx');
const runner = stages[stages.length - 1];
const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

const pin = (name: string): string => {
  const match = new RegExp(`^${name}="([^"]+)"$`, 'm').exec(INSTALL);
  expect(match, name).not.toBeNull();
  return match?.[1] ?? '';
};

describe('the ocronnx stage of the worker image', () => {
  it('runs the pinned install script into /opt/ocr-onnx on the base of the other stages', () => {
    expect(stage?.baseImage).toBe(stages[0].baseImage);
    const run = stage?.instructions.filter((instruction) => instruction.keyword === 'RUN').map((instruction) => instruction.argument) ?? [];
    expect(run).toContain('/tmp/install-onnx-ocr-models.sh /opt/ocr-onnx');
  });

  it('copies the models, with their licence directory and NOTICE, into the runner and then into /licenses', () => {
    const copies = runner.instructions.filter((instruction) => instruction.keyword === 'COPY').map((instruction) => instruction.argument);
    expect(copies).toContain('--from=ocronnx /opt/ocr-onnx /opt/ocr-onnx');
    const copyToLicenses = runner.instructions.find((instruction) => instruction.keyword === 'RUN' && instruction.argument.includes('/licenses/onnx-ocr.'));
    expect(copyToLicenses?.argument).toContain('cd /opt/ocr-onnx/licenses');
    expect(copyToLicenses?.argument).toContain('cp "$f" "/licenses/onnx-ocr.$f"');
    expect(copyToLicenses?.argument).toContain('cp /opt/ocr-onnx/NOTICE /licenses/onnx-ocr.NOTICE');
    // the licence copy comes after /licenses was made, by the same step that collects the other tools' notices
    const order = runner.instructions.map((instruction) => instruction.argument);
    expect(order.indexOf(copyToLicenses?.argument ?? '')).toBeGreaterThan(order.findIndex((argument) => argument.startsWith('cp /usr/share/doc/oxipng/SOURCE /licenses/')));
  });

  it('removes the native libraries of the other platforms and checks the one that is left', () => {
    const build = stages[0].instructions.filter((instruction) => instruction.keyword === 'RUN').map((instruction) => instruction.argument).join('\n');
    expect(/rm -rf (darwin win32)/.exec(build)?.[1]).toBe('darwin win32');
    expect(/ls linux\/"\$ort_arch"\/(libonnxruntime\.so\.1) /.exec(build)?.[1]).toBe('libonnxruntime.so.1');
  });

  it('verifies every pinned ONNX model and dictionary file in Dockerfile.worker and verify-worker-container.sh', () => {
    const modelCheck = runner.instructions.find(
      (instruction) => instruction.keyword === 'RUN' && instruction.argument.includes('/opt/ocr-onnx/det.onnx')
    );
    expect(modelCheck).toBeDefined();
    expect(pin('CLS_SHA256')).toBe('54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7');
    for (const file of EXPECTED_MODEL_FILES) {
      expect(modelCheck?.argument, `Dockerfile.worker check for ${file}`).toContain(`test -s /opt/ocr-onnx/${file}`);
      expect(VERIFY_CONTAINER, `verify-worker-container.sh check for ${file}`).toContain(file);
    }
  });

  it('explicitly installs tesseract-ocr-osd alongside tesseract-ocr-eng in Dockerfile.worker', () => {
    const aptStep = runner.instructions.find(
      (instruction) => instruction.keyword === 'RUN' && instruction.argument.includes('tesseract-ocr-eng')
    );
    const packages = new Set((aptStep?.argument ?? '').split(/\s+/));
    expect(['tesseract-ocr', 'tesseract-ocr-eng', 'tesseract-ocr-osd'].filter((pkg) => packages.has(pkg))).toEqual([
      'tesseract-ocr',
      'tesseract-ocr-eng',
      'tesseract-ocr-osd',
    ]);
  });
});

describe('the install script of the ONNX OCR models', () => {
  it('pins every model file and every licence file by SHA-256, and the licence texts by the commit of a tag or by the PyPI wheel', () => {
    for (const name of [
      'DET_SHA256',
      'CLS_SHA256',
      'REC_SHA256',
      'DICT_SHA256',
      'EN_REC_SHA256',
      'EN_DICT_SHA256',
      'CJK_REC_SHA256',
      'CJK_DICT_SHA256',
      'LATIN_REC_SHA256',
      'LATIN_DICT_SHA256',
      'ARABIC_REC_SHA256',
      'ARABIC_DICT_SHA256',
      'ESLAV_REC_SHA256',
      'ESLAV_DICT_SHA256',
      'HTR_REC_SHA256',
      'HTR_DICT_SHA256',
      'ORT_WHEEL_SHA256',
      'ORT_LICENSE_SHA256',
      'ORT_NOTICES_SHA256',
      'PADDLEOCR_LICENSE_SHA256',
      'RAPIDOCR_LICENSE_SHA256',
      'KRAKEN_LICENSE_SHA256',
    ]) {
      expect(pin(name), name).toMatch(SHA256);
    }
    expect(pin('CLS_SHA256')).toBe('54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7');
    expect(pin('HTR_REC_SHA256')).toBe('8a9442932438bd8b41506f863fd59e3d9708463472e403f8e1deef78e2b5c3a4');
    expect(pin('HTR_DICT_SHA256')).toBe('2e4a7f570276883c105eb9b12658e4ecf5fb094376d68080f56ee1e3684db39c');
    for (const file of EXPECTED_MODEL_FILES) {
      expect(INSTALL, `install_file/install_from for ${file}`).toMatch(
        new RegExp(`install_(?:file|from) "[^"]+" "\\$\\w+" ${file.replaceAll('.', '\\.')}$`, 'm')
      );
      expect(INSTALL, `NOTICE line for ${file}`).toMatch(new RegExp(`^${file.replaceAll('.', '\\.')}\\s+`, 'm'));
    }
    for (const name of ['PADDLEOCR_COMMIT', 'RAPIDOCR_COMMIT', 'HTR_HF_COMMIT', 'KRAKEN_COMMIT']) {
      expect(pin(name), name).toMatch(COMMIT);
    }
    expect(pin('ORT_WHEEL_URL')).toMatch(new RegExp(`^https://files\\.pythonhosted\\.org/packages/[0-9a-f/]+/onnxruntime-${pin('ORT_VERSION').replaceAll('.', '\\.')}-[^/]+\\.whl$`));
    expect(INSTALL).toContain('install_from_wheel onnxruntime/LICENSE "$ORT_LICENSE_SHA256" licenses/onnxruntime.LICENSE');
    expect(INSTALL).toContain('install_from_wheel onnxruntime/ThirdPartyNotices.txt "$ORT_NOTICES_SHA256" licenses/onnxruntime.ThirdPartyNotices.txt');
    expect(INSTALL).not.toContain('microsoft/onnxruntime');
    expect(INSTALL).toContain('raw.githubusercontent.com/PaddlePaddle/PaddleOCR/${PADDLEOCR_COMMIT}/LICENSE');
    expect(INSTALL).toContain('raw.githubusercontent.com/RapidAI/RapidOCR/${RAPIDOCR_COMMIT}/LICENSE');
    expect(INSTALL).toContain('raw.githubusercontent.com/mittagessen/kraken/${KRAKEN_COMMIT}/LICENSE');
    expect(INSTALL).toContain('https://huggingface.co/Magn1mf/pp-ocrv6-small-htr-onnx/resolve/${HTR_HF_COMMIT}');
  });

  it('keeps the onnxruntime notices in step with the version of the package it ships', () => {
    expect(PACKAGE.dependencies['onnxruntime-node']).toBe(pin('ORT_VERSION'));
  });

  it('installs the licence files named in the image copy and the licensing guide', () => {
    for (const file of [
      'onnxruntime.LICENSE',
      'onnxruntime.ThirdPartyNotices.txt',
      'paddleocr.LICENSE',
      'rapidocr.LICENSE',
      'kraken.LICENSE',
    ]) {
      expect(INSTALL, file).toContain(`licenses/${file}`);
      expect(LICENSING, file).toContain(`/licenses/onnx-ocr.${file}`);
    }
    expect(LICENSING).toContain('/licenses/onnx-ocr.NOTICE');
  });

  it('does not say that the licence of onnxruntime is in the npm package or in THIRD_PARTY_NOTICES', () => {
    const section = /### 2\.18 ONNX OCR[\s\S]*?(?=\n### |\n---)/.exec(LICENSING)?.[0] ?? '';
    expect(section).not.toBe('');
    expect(section).not.toMatch(/node_modules\/onnxruntime-node\/LICENSE/);
    expect(section).toContain('ships neither a `LICENSE` nor the third-party notices');
  });

  const sha256Missing = skipUnless('sha256sum', spawnSync('sha256sum', ['--version'], { stdio: 'ignore' }).status === 0);
  it.skipIf(sha256Missing)('installs nothing when a download does not match its digest', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onnx-ocr-install-'));
    try {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nprintf "not the file" \nexit 0\n', { mode: 0o755 });
      const target = path.join(dir, 'out');
      const run = spawnSync('bash', [INSTALL_FILE, target], { encoding: 'utf-8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(run.status).not.toBe(0);
      expect(run.stderr + run.stdout).toMatch(/FAILED|did NOT match|WARNING/i);
      expect(fs.existsSync(path.join(target, 'det.onnx'))).toBe(false);
      expect(fs.existsSync(path.join(target, 'licenses'))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
