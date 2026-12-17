import { describe, expect, it } from 'vitest';
import { entitlementOf, isEntitlingStatus } from '../src/lib/billing/entitlement';
import type { SubscriptionRecord } from '../src/lib/billing/types';

const NOW = Date.UTC(2026, 10, 12, 12);
const DAY = 86_400_000;

function record(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    userId: 'user-1',
    provider: 'paddle',
    providerSubscriptionId: 'sub_1',
    providerCustomerId: 'ctm_1',
    status: 'active',
    credits: 1000,
    currentPeriodEnd: NOW + 20 * DAY,
    eventAt: NOW,
    ...overrides,
  };
}

describe('entitlementOf', () => {
  it('gives the plan of an active or trialing subscription with no end', () => {
    expect(entitlementOf(record(), NOW)).toEqual({ tier: 'paid' });
    expect(entitlementOf(record({ status: 'trialing', credits: 2500 }), NOW)).toEqual({ tier: 'paid' });
  });

  it('keeps the plan until the end of a scheduled cancellation and then gives free', () => {
    const cancelAt = NOW + 3 * DAY;
    expect(entitlementOf(record({ cancelAt }), NOW)).toEqual({ tier: 'paid', until: cancelAt });
    expect(entitlementOf(record({ cancelAt }), cancelAt)).toEqual({ tier: 'free' });
  });

  it('keeps a past-due plan until the paid period ends, never past it', () => {
    const currentPeriodEnd = NOW + DAY;
    expect(entitlementOf(record({ status: 'past_due', currentPeriodEnd }), NOW)).toEqual({ tier: 'paid', until: currentPeriodEnd });
    expect(entitlementOf(record({ status: 'past_due', currentPeriodEnd: NOW - 1 }), NOW)).toEqual({ tier: 'free' });
    expect(entitlementOf(record({ status: 'past_due', currentPeriodEnd: NOW }), NOW)).toEqual({ tier: 'free' });
    expect(entitlementOf(record({ status: 'past_due', currentPeriodEnd: undefined }), NOW)).toEqual({ tier: 'free' });
  });

  it('keeps a trialing plan until its scheduled cancellation and drops an active plan at the exact cancelAt boundary', () => {
    const cancelAt = NOW + 2 * DAY;
    expect(entitlementOf(record({ status: 'trialing', currentPeriodEnd: NOW + DAY }), NOW)).toEqual({ tier: 'paid' });
    expect(entitlementOf(record({ status: 'trialing', cancelAt }), NOW)).toEqual({ tier: 'paid', until: cancelAt });
    expect(entitlementOf(record({ status: 'trialing', cancelAt }), cancelAt)).toEqual({ tier: 'free' });
    expect(entitlementOf(record({ status: 'active', cancelAt }), cancelAt - 1)).toEqual({ tier: 'paid', until: cancelAt });
    expect(entitlementOf(record({ status: 'active', cancelAt }), cancelAt)).toEqual({ tier: 'free' });
  });

  it('gives free to a canceled or paused subscription', () => {
    expect(entitlementOf(record({ status: 'canceled' }), NOW)).toEqual({ tier: 'free' });
    expect(entitlementOf(record({ status: 'paused' }), NOW)).toEqual({ tier: 'free' });
  });

  it('names the statuses that hold a plan', () => {
    expect(['active', 'trialing', 'past_due', 'paused', 'canceled'].filter((status) => isEntitlingStatus(status as SubscriptionRecord['status']))).toEqual(['active', 'trialing', 'past_due']);
  });
});
