#!/usr/bin/env node

/**
 * FileFairy Worker Healthcheck Script
 *
 * Verifies:
 * 1. Worker heartbeat file vitality (`WORKER_HEARTBEAT_FILE` or `<os.tmpdir()>/worker-heartbeat.json`)
 * 2. Redis broker connectivity via `REDIS_URL` (supporting `redis://` and `rediss://` TLS + AUTH)
 *    or `REDIS_HOST` / `REDIS_PORT` / `REDIS_TLS` / `REDIS_PASSWORD`.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');

const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE || path.join(os.tmpdir(), 'worker-heartbeat.json');
const RAW_MAX_STALE_MS = (process.env.WORKER_HEARTBEAT_MAX_STALE_MS || '35000').trim();
const MAX_STALE_MS = /^\d+$/.test(RAW_MAX_STALE_MS) ? Number.parseInt(RAW_MAX_STALE_MS, 10) : Number.NaN;

function parseRedisTarget(env = process.env) {
  const rawUrl = typeof env.REDIS_URL === 'string' ? env.REDIS_URL.trim() : '';
  if (rawUrl) {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Invalid REDIS_URL format');
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error(`Unsupported REDIS_URL scheme: ${parsed.protocol}`);
    }
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid Redis port in REDIS_URL: ${parsed.port}`);
    }
    return {
      host: parsed.hostname || '127.0.0.1',
      port,
      tls: parsed.protocol === 'rediss:',
      username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : (env.REDIS_PASSWORD || undefined),
    };
  }

  const host = typeof env.REDIS_HOST === 'string' ? env.REDIS_HOST.trim() : '';
  if (!host) return null;
  const rawPort = (env.REDIS_PORT ?? '6379').trim();
  const port = /^\d+$/.test(rawPort) ? Number.parseInt(rawPort, 10) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid REDIS_PORT: ${env.REDIS_PORT}`);
  }
  const tlsEnabled = env.REDIS_TLS === 'true' || env.REDIS_TLS === '1';
  return {
    host,
    port,
    tls: tlsEnabled,
    username: env.REDIS_USERNAME || undefined,
    password: env.REDIS_PASSWORD || undefined,
  };
}

function encodeRespCommand(parts) {
  let out = `*${parts.length}\r\n`;
  for (const part of parts) {
    const str = String(part);
    out += `$${Buffer.byteLength(str, 'utf8')}\r\n${str}\r\n`;
  }
  return out;
}

async function checkRedisConnectivity(hostOrTarget, portArg, timeoutMs = 3000) {
  const target =
    typeof hostOrTarget === 'object' && hostOrTarget !== null
      ? hostOrTarget
      : { host: hostOrTarget, port: portArg, tls: false, username: undefined, password: undefined };
  const effectiveTimeoutMs =
    typeof hostOrTarget === 'object' && hostOrTarget !== null && typeof portArg === 'number'
      ? portArg
      : timeoutMs;

  return new Promise((resolve, reject) => {
    let settled = false;
    let buffer = '';
    const expectsAuth = Boolean(target.password);
    let authDone = !expectsAuth;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    };

    const socket = target.tls
      ? tls.connect({ host: target.host, port: target.port, servername: net.isIP(target.host) ? undefined : target.host })
      : net.connect({ host: target.host, port: target.port });

    const timer = setTimeout(() => {
      finish(new Error(`Redis connection timed out after ${effectiveTimeoutMs}ms`));
    }, effectiveTimeoutMs);

    const onConnected = () => {
      if (expectsAuth) {
        const authCmd = target.username
          ? encodeRespCommand(['AUTH', target.username, target.password])
          : encodeRespCommand(['AUTH', target.password]);
        socket.write(authCmd);
      }
      socket.write(encodeRespCommand(['PING']));
    };

    if (target.tls) {
      socket.once('secureConnect', onConnected);
    } else {
      socket.once('connect', onConnected);
    }

    socket.on('data', (chunk) => {
      if (settled) return;
      buffer += chunk.toString('utf8');
      while (buffer.includes('\r\n')) {
        const idx = buffer.indexOf('\r\n');
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (!authDone) {
          if (line === '+OK') {
            authDone = true;
            continue;
          }
          finish(new Error(`Redis AUTH failed: ${line}`));
          return;
        }
        if (line === '+PONG') {
          finish(null, true);
          return;
        }
        finish(new Error(`Unexpected Redis response: ${line}`));
        return;
      }
    });

    socket.on('error', (err) => {
      finish(err);
    });

    socket.once('end', () => {
      finish(new Error('Redis connection closed before reply'));
    });

    socket.once('close', () => {
      finish(new Error('Redis connection closed before reply'));
    });
  });
}

async function runHealthcheck() {
  // 1. Check local heartbeat vitality
  if (!fs.existsSync(HEARTBEAT_FILE)) {
    console.error(`[Healthcheck] Failure: Heartbeat file not found at ${HEARTBEAT_FILE}`);
    process.exit(1);
  }

  let heartbeat;
  try {
    const raw = fs.readFileSync(HEARTBEAT_FILE, 'utf-8');
    heartbeat = JSON.parse(raw);
  } catch (err) {
    console.error(`[Healthcheck] Failure: Unable to parse heartbeat file:`, err);
    process.exit(1);
  }

  if (!Number.isFinite(MAX_STALE_MS) || MAX_STALE_MS <= 0) {
    console.error(`[Healthcheck] Failure: Invalid WORKER_HEARTBEAT_MAX_STALE_MS=${RAW_MAX_STALE_MS}`);
    process.exit(1);
  }
  const ageMs = Date.now() - (heartbeat.timestamp || 0);
  if (ageMs > MAX_STALE_MS) {
    console.error(`[Healthcheck] Failure: Heartbeat is stale (age: ${ageMs}ms > max: ${MAX_STALE_MS}ms)`);
    process.exit(1);
  }

  if (heartbeat.status === 'draining' || heartbeat.status === 'stopped') {
    console.error(`[Healthcheck] Failure: Worker status is '${heartbeat.status}'`);
    process.exit(1);
  }

  // 2. Check Redis broker connectivity if configured
  if (process.env.CHECK_REDIS !== 'false') {
    let target;
    try {
      target = parseRedisTarget(process.env);
    } catch (err) {
      console.error(`[Healthcheck] Failure: Invalid Redis configuration:`, err.message);
      process.exit(1);
    }
    if (target) {
      try {
        await checkRedisConnectivity(target);
      } catch (err) {
        console.error(`[Healthcheck] Failure: Redis connectivity check failed:`, err.message);
        process.exit(1);
      }
    }
  }

  console.log(`[Healthcheck] Healthy. Worker PID ${heartbeat.pid}, active jobs: ${heartbeat.activeJobs || 0}, age: ${ageMs}ms.`);
  process.exit(0);
}

module.exports = { parseRedisTarget, checkRedisConnectivity, runHealthcheck };

if (require.main === module) {
  runHealthcheck().catch((err) => {
    console.error('[Healthcheck] Unexpected error:', err);
    process.exit(1);
  });
}
