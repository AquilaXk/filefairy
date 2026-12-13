/**
 * Loads `.env.local` and `.env` in non-production Node entrypoints (such as `npm run worker` and `npm run worker:dev`)
 * using Node's built-in `process.loadEnvFile` (Node >= 21.7 / >= 24).
 *
 * Precedence matches Next.js `npm run dev`:
 *   shell environment > `.env.local` > `.env`
 * (`process.loadEnvFile` never overwrites variables that are already set in `process.env`).
 */
import fs from 'node:fs';
import path from 'node:path';

export function loadLocalEnvFiles(cwd: string = process.cwd()): void {
  // Only load local dotenv files in development (or when NODE_ENV is unset), never in production or other explicit modes.
  const nodeEnv = process.env.NODE_ENV;
  if (nodeEnv && nodeEnv !== 'development') return;
  if (typeof process.loadEnvFile !== 'function') return;
  for (const filename of ['.env.local', '.env']) {
    const filePath = path.join(cwd, filename);
    let isRegularFile = false;
    try {
      isRegularFile = fs.statSync(filePath).isFile();
    } catch {
      isRegularFile = false;
    }
    if (isRegularFile) {
      process.loadEnvFile(filePath);
    }
  }
}

loadLocalEnvFiles();
