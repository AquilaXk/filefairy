import { createLogger } from '../logger';
import type { ChargeNote } from './types';

const log = createLogger('billing');

/**
 * The minimum record of a charged conversion request: which request and API key spent the credits, for which account, and how
 * many credits it cost. It has no file name, options, address or document content, and is written only when a reservation ends
 * successfully with a positive amount, so refusals, failures, rollbacks and free work leave no line.
 */
export interface ChargedConversionRecord {
  requestId: string | null;
  ownerUserId: string;
  apiKeyId: string | null;
  amount: number;
  source?: string;
  target?: string;
  kind?: 'graph' | 'batch';
}

/** The credits a charge actually took: its class cost and surcharge less what the account could not pay. */
export function chargedAmountOf(note: ChargeNote, uncharged: number): number {
  return Math.max(0, note.base + (note.surcharge ?? 0) - uncharged);
}

/** Writes one structured line for a successful charged conversion; a log that cannot be written never changes the result. */
export function logChargedConversion(ownerUserId: string, note: ChargeNote, uncharged: number): void {
  const amount = chargedAmountOf(note, uncharged);
  if (amount <= 0) return;
  const record: ChargedConversionRecord = {
    requestId: note.requestId ?? null,
    ownerUserId,
    apiKeyId: note.apiKeyId ?? null,
    amount,
    ...(note.from === undefined ? {} : { source: note.from }),
    ...(note.to === undefined ? {} : { target: note.to }),
    ...(note.kind === undefined ? {} : { kind: note.kind }),
  };
  try {
    log.info('charged', { event: 'billing-charged', ...record });
  } catch {
    // Logging must never turn a charged conversion into a failed request.
  }
}
