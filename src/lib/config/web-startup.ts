import { createLogger } from '../logger';
import { hasConfiguredRedis } from '../redis/client-factory';
import { ConfigurationError, loadConfig } from './index';

const log = createLogger('config');

/** Exit status of a process that refuses to start because its configuration is invalid. */
export const INVALID_CONFIGURATION_EXIT_CODE = 1;

/**
 * The web server's start-up configuration check, called from the Next.js `register` hook. Next.js logs an error
 * thrown from `register` and keeps serving, so a bad configuration would not stop the server; this prints the
 * ConfigurationError (variables and rules, never values) and exits instead.
 */
export function verifyWebConfiguration(): void {
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(process.env, { role: 'web' });
  } catch (error) {
    if (!(error instanceof ConfigurationError)) throw error;
    log.error(error.message);
    process.exit(INVALID_CONFIGURATION_EXIT_CODE);
  }
  if (config.NODE_ENV === 'development' && !hasConfiguredRedis(process.env)) {
    log.info(
      'Redis is not configured (REDIS_URL / REDIS_HOST unset): running in local in-memory mode. ' +
        'Set REDIS_HOST=127.0.0.1 in .env.local to share queues with `docker compose up` workers.'
    );
  }
}
