/**
 * Shared bounded JSON reader and SPDX expression evaluator for licence and lockfile guards.
 */
import node_fs from 'node:fs';

export const SUPPORTED_LOCKFILE_VERSION = 3;
export const MAX_LOCKFILE_BYTES = 64 * 1024 * 1024;
export const MAX_ALLOWLIST_BYTES = 1024 * 1024;
export const MAX_PACKAGES = 20_000;
export const MAX_ALLOWED_LICENSES = 500;
export const MAX_EXCEPTIONS = 1_000;
export const MAX_SPDX_LENGTH = 1_024;
export const MAX_SPDX_TOKENS = 256;
export const MAX_SPDX_DEPTH = 16;

export const NODE_MODULES_SEGMENT = 'node_modules/';
export const PACKAGE_NAME_PATTERN = /^(@[^/@\s]+\/)?[^/@\s]+$/;
export const EXCEPTION_KEY_PATTERN = /^((?:@[^/@\s]+\/)?[^/@\s]+)@([^@\s]+)$/;

const SPDX_TOKEN_PATTERN = /\(|\)|[A-Za-z0-9][A-Za-z0-9.+-]*/y;
/** LGPL-3.0 is allowed only for the dynamically loaded libvips binaries; see docs/licensing.md. */
const LGPL3_FAMILY = new Set(['LGPL-3.0', 'LGPL-3.0-only', 'LGPL-3.0-or-later']);
const SPDX_KEYWORDS = new Set(['AND', 'OR', 'WITH']);

export class SpdxError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpdxError';
  }
}

export function compareCodeUnits(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function readBoundedJson(file, maxBytes, ErrorType, label) {
  let size;
  try {
    size = node_fs.statSync(file).size;
  } catch (err) {
    throw new ErrorType(`cannot read ${label} ${file}: ${err.message}`);
  }
  if (size > maxBytes) throw new ErrorType(`${label} is larger than ${maxBytes} bytes`);
  try {
    return JSON.parse(node_fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ErrorType(`${label} ${file} is not valid JSON: ${err.message}`);
  }
}

function tokenizeSpdx(expression) {
  if (expression.length > MAX_SPDX_LENGTH) throw new SpdxError('expression is too long');
  const tokens = [];
  let pos = 0;
  while (pos < expression.length) {
    if (/\s/.test(expression[pos])) {
      pos += 1;
      continue;
    }
    SPDX_TOKEN_PATTERN.lastIndex = pos;
    const match = SPDX_TOKEN_PATTERN.exec(expression);
    if (match === null) throw new SpdxError(`unexpected character "${expression[pos]}"`);
    tokens.push(match[0]);
    if (tokens.length > MAX_SPDX_TOKENS) throw new SpdxError('expression has too many tokens');
    pos += match[0].length;
  }
  return tokens;
}

function isAtomAllowed(id, allowed) {
  if (allowed.has(id)) return true;
  return allowed.has('LGPL-3.0') && LGPL3_FAMILY.has(id);
}

/** Recursive descent over: or := and ('OR' and)*, and := atom ('AND' atom)*, atom := '(' or ')' | id ['WITH' id]. */
export function evaluateSpdx(expression, allowed) {
  const tokens = tokenizeSpdx(expression);
  let index = 0;

  const peek = () => tokens[index];
  const isId = (token) => token !== undefined && token !== '(' && token !== ')' && !SPDX_KEYWORDS.has(token);

  function parseAtom(depth) {
    if (depth > MAX_SPDX_DEPTH) throw new SpdxError('expression is nested too deeply');
    const token = tokens[index];
    if (token === '(') {
      index += 1;
      const value = parseOr(depth + 1);
      if (tokens[index] !== ')') throw new SpdxError('missing ")"');
      index += 1;
      return value;
    }
    if (!isId(token)) {
      throw new SpdxError(`expected a licence identifier, found ${token === undefined ? 'end of input' : `"${token}"`}`);
    }
    index += 1;
    if (peek() === 'WITH') {
      index += 1;
      const exception = tokens[index];
      if (!isId(exception)) throw new SpdxError('WITH needs an exception identifier');
      index += 1;
      return allowed.has(`${token} WITH ${exception}`);
    }
    return isAtomAllowed(token, allowed);
  }

  function parseAnd(depth) {
    let value = parseAtom(depth);
    while (peek() === 'AND') {
      index += 1;
      const next = parseAtom(depth);
      value = value && next;
    }
    return value;
  }

  function parseOr(depth) {
    let value = parseAnd(depth);
    while (peek() === 'OR') {
      index += 1;
      const next = parseAnd(depth);
      value = value || next;
    }
    return value;
  }

  const result = parseOr(0);
  if (index !== tokens.length) throw new SpdxError(`unexpected "${tokens[index]}"`);
  return result;
}
