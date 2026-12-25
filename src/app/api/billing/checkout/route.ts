import { NextRequest, NextResponse } from 'next/server';
import { alreadySubscribed, billingHold, billingUnavailable, guardingStore, invalidProduct, providerFailed } from '@/lib/api/billing-refusal';
import { redisKeyStore } from '@/lib/api-keys/redis-key-store';
import { readJsonObject } from '@/lib/api/json-body';
import { codedRefusal } from '@/lib/api/problem-details';
import { respondOnce } from '@/lib/api/with-idempotency';
import { readSessionOrRefusal } from '@/lib/auth/session-refusal';
import { getBillingProvider } from '@/lib/billing';
import { isPackageSize, isSubscriptionSize, type Product } from '@/lib/billing/credits';
import { entitlementOf } from '@/lib/billing/entitlement';
import { subscriptionStore } from '@/lib/billing/subscription-store';
import { redactSecrets } from '@/lib/security/redact';
import { createLogger } from '@/lib/logger';

const log = createLogger('api/billing/checkout');

export const dynamic = 'force-dynamic';

const HTTP_UNAUTHORIZED = 401;
const HTTP_CONFLICT = 409;
/** Per-account lock lease TTL (released in `finally` on completion, renewed periodically while alive so multi-step GET/PATCH/GET never outlives it). */
const CHECKOUT_LOCK_TTL_MS = 35_000;
const CHECKOUT_LOCK_RENEW_INTERVAL_MS = 10_000;
const CHECKOUT_LOCK_RETRY_AFTER_SECONDS = '2';

/** The product a request body names (`{ kind, credits }`), or undefined when it is not a package or subscription size that is sold. */
function productOf(body: Record<string, unknown> | null): Product | undefined {
  if (body?.kind === 'package' && isPackageSize(body.credits)) return { kind: 'package', credits: body.credits };
  if (body?.kind === 'subscription' && isSubscriptionSize(body.credits)) return { kind: 'subscription', credits: body.credits };
  return undefined;
}

/**
 * What the browser needs to open the checkout of a package or a subscription for the signed-in account: the price, the customer's
 * address and the account id signed by this server, which the webhook trusts to tell whose purchase it is. A package can be bought at
 * any time, also with a subscription. An account that already has a subscription is moved to the size it asks for at once (the new price
 * is billed in full, the credits left of the old size do not carry over, and the answer has `changed: true`) instead of buying a second subscription.
 */
export async function POST(req: NextRequest) {
  const billing = getBillingProvider();
  if (!billing) return billingUnavailable();

  return guardingStore(async () => {
    const session = await readSessionOrRefusal(req);
    if ('refused' in session) return session.refused;
    const { user } = session;
    if (!user) return codedRefusal(HTTP_UNAUTHORIZED, undefined, 'Unauthorized: sign in to buy credits.');

    const rawBody = await readJsonObject(req);
    const product = productOf(rawBody);
    if (!product) return invalidProduct();

    return respondOnce(
      req,
      user.id,
      '/api/billing/checkout',
      async () => {
        const lockName = `checkout:${user.id}`;
        const lockToken = await subscriptionStore.acquireLock(lockName, CHECKOUT_LOCK_TTL_MS);
        if (!lockToken) {
          return codedRefusal(
            HTTP_CONFLICT,
            undefined,
            'Another checkout or subscription change is already in progress for this account. Please retry shortly.',
            {},
            { 'Retry-After': CHECKOUT_LOCK_RETRY_AFTER_SECONDS }
          );
        }

        const renewTimer = setInterval(() => {
          void subscriptionStore.renewLock(lockName, lockToken, CHECKOUT_LOCK_TTL_MS).catch(() => undefined);
        }, CHECKOUT_LOCK_RENEW_INTERVAL_MS);
        renewTimer.unref?.();

        try {
          if (await redisKeyStore.hasBillingHold(user.id)) return billingHold();

          if (product.kind === 'subscription') {
            const existing = await subscriptionStore.findByUser(user.id);
            if (existing && entitlementOf(existing, Date.now()).tier !== 'free') {
              if (existing.credits === product.credits) return alreadySubscribed();
              let appliedChange;
              try {
                appliedChange = await billing.provider.changeSubscription(existing, product.credits);
              } catch (error) {
                log.error('[billing] subscription change failed:', { error: redactSecrets(error instanceof Error ? error.message : String(error)) });
                return providerFailed();
              }
              if (appliedChange) {
                await subscriptionStore.apply(appliedChange).catch((applyError) => {
                  log.error('[billing] local subscription apply after change failed:', { error: redactSecrets(applyError instanceof Error ? applyError.message : String(applyError)) });
                });
              }
              return NextResponse.json({ success: true, changed: true });
            }
          }

          return NextResponse.json({
            success: true,
            checkout: billing.provider.createCheckout({ userId: user.id, email: user.email, product }),
          });
        } finally {
          clearInterval(renewTimer);
          await subscriptionStore.releaseLock(lockName, lockToken).catch(() => undefined);
        }
      },
      { parsedBody: rawBody, afterFailedRecord: 'keep-lock' }
    );
  });
}
