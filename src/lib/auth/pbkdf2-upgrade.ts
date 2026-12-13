/**
 * PBKDF2 iteration upgrade and constant-work timing equalization helpers
 * (docs/policy-decisions.md, entry 341).
 */

/** Returns true when a stored PBKDF2 hash uses a different iteration count than the current target. */
export function mustUpdate(storedIterations: number, currentIterations: number): boolean {
  return storedIterations !== currentIterations;
}

/**
 * Returns the remaining PBKDF2 iterations needed to equalize verification cost when checking
 * a hash stored with fewer iterations than the current target.
 */
export function extraIterations(storedIterations: number, currentIterations: number): number {
  return currentIterations > storedIterations ? currentIterations - storedIterations : 0;
}
