import { convertAmountFromLowestUnit } from '@/lib/billing/parse-money';
import type { PublicBillingConfig } from '@/lib/billing/types';

/**
 * Clean-room loader for the Paddle Billing v2 browser script (`https://cdn.paddle.com/paddle/v2/paddle.js`),
 * loaded lazily only when paid plans are enabled and a page requests price previews or checkout.
 */

const PADDLE_V2_SCRIPT_URL = 'https://cdn.paddle.com/paddle/v2/paddle.js';

interface PaddlePricePreviewLineItem {
  price: {
    id: string;
    billingCycle?: { frequency: number; interval: string } | null;
  };
  formattedTotals: { total: string };
  totals: { total: string };
}

interface PaddlePricePreviewResponse {
  data?: {
    currencyCode?: string;
    details: {
      lineItems: PaddlePricePreviewLineItem[];
    };
  };
}

export interface PaddleRuntime {
  Initialized?: boolean;
  Environment?: {
    set(environment: 'sandbox' | 'production'): void;
  };
  Initialize(options: {
    token: string;
    eventCallback?: (event: { name?: string }) => void;
  }): void;
  Update?(options: {
    token: string;
    eventCallback?: (event: { name?: string }) => void;
  }): void;
  PricePreview(request: { items: Array<{ priceId: string; quantity: number }> }): Promise<PaddlePricePreviewResponse>;
  Checkout: {
    open(options: CheckoutInput & { settings: { displayMode: 'overlay'; locale: string } }): void;
  };
}

declare global {
  interface Window {
    Paddle?: PaddleRuntime;
  }
}

let scriptLoadPromise: Promise<PaddleRuntime | undefined> | undefined;
let loading: { key: string; runtime?: PaddleRuntime; paddle: Promise<PaddleRuntime | undefined> } | undefined;
const completedListeners = new Set<() => void>();

function ensurePaddleRuntime(): Promise<PaddleRuntime | undefined> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(undefined);
  }
  if (window.Paddle) {
    return Promise.resolve(window.Paddle);
  }
  if (scriptLoadPromise) {
    return scriptLoadPromise;
  }

  const pending = new Promise<PaddleRuntime | undefined>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${PADDLE_V2_SCRIPT_URL}"]`);
    const script = existing ?? document.createElement('script');
    const created = !existing;

    const cleanup = () => {
      if (typeof script.removeEventListener === 'function') {
        script.removeEventListener('load', onLoad);
        script.removeEventListener('error', onError);
      } else {
        script.onload = null;
        script.onerror = null;
      }
    };
    const fail = (error: Error) => {
      cleanup();
      if (scriptLoadPromise === pending) scriptLoadPromise = undefined;
      script.remove?.();
      reject(error);
    };
    const onLoad = () => {
      cleanup();
      if (scriptLoadPromise === pending) scriptLoadPromise = undefined;
      if (window.Paddle) {
        resolve(window.Paddle);
      } else {
        script.remove?.();
        reject(new Error('Paddle.js loaded without exposing window.Paddle'));
      }
    };
    const onError = () => {
      fail(new Error('Failed to load Paddle.js'));
    };

    if (typeof script.addEventListener === 'function') {
      script.addEventListener('load', onLoad, { once: true });
      script.addEventListener('error', onError, { once: true });
    } else {
      script.onload = onLoad;
      script.onerror = onError;
    }

    if (created) {
      script.src = PADDLE_V2_SCRIPT_URL;
      script.async = true;
      const mount = document.head ?? document.body ?? document.documentElement;
      if (!mount) {
        fail(new Error('Document has no mount point for Paddle.js'));
        return;
      }
      mount.appendChild(script);
    }
  });

  scriptLoadPromise = pending;
  return pending;
}

function load(status: PublicBillingConfig): Promise<PaddleRuntime | undefined> {
  const key = `${status.environment}:${status.clientToken}`;
  const currentGlobal = typeof window !== 'undefined' ? window.Paddle : undefined;
  if (loading?.key === key && (loading.runtime === undefined || loading.runtime === currentGlobal)) {
    return loading.paddle;
  }
  const entry: { key: string; runtime?: PaddleRuntime; paddle: Promise<PaddleRuntime | undefined> } = {
    key,
    paddle: Promise.resolve(undefined),
  };
  const paddle = ensurePaddleRuntime()
    .then((runtime) => {
      if (!runtime) return undefined;
      runtime.Environment?.set(status.environment);
      const initOptions = {
        token: status.clientToken,
        eventCallback: (event: { name?: string }) => {
          if (event?.name === 'checkout.completed') {
            for (const listener of completedListeners) listener();
          }
        },
      };
      if (runtime.Initialized && typeof runtime.Update === 'function') {
        runtime.Update(initOptions);
      } else {
        runtime.Initialize(initOptions);
      }
      entry.runtime = runtime;
      return runtime;
    })
    .catch((error: unknown) => {
      if (loading?.paddle === paddle) loading = undefined;
      throw error;
    });
  entry.paddle = paddle;
  loading = entry;
  return paddle;
}

/** Calls `listener` when a checkout of this page has been paid; returns the function that stops it. */
export function onCheckoutCompleted(listener: () => void): () => void {
  completedListeners.add(listener);
  return () => completedListeners.delete(listener);
}

export interface PlanPrice {
  /** The price as Paddle formats it for the visitor's country, tax included where it applies. */
  formatted: string;
  /** The same price as a number of whole currency units, and the currency, for a price per credit. */
  amount: number;
  currency: string;
  interval?: 'month' | 'year';
}

/**
 * The prices of `priceIds` for this visitor, by price id, in one request; empty when Paddle.js is unavailable or gives none. The amount
 * comes from the lowest-unit string Paddle returns, read by the money helper of the starter kit.
 */
export async function previewPrices(status: PublicBillingConfig, priceIds: readonly string[]): Promise<Record<string, PlanPrice>> {
  const paddle = await load(status);
  const { data } = (await paddle?.PricePreview({ items: priceIds.map((priceId) => ({ priceId, quantity: 1 })) })) ?? {};
  const prices: Record<string, PlanPrice> = {};
  for (const line of data?.details.lineItems ?? []) {
    const cycle = line.price.billingCycle;
    const interval = cycle?.frequency === 1 && (cycle.interval === 'month' || cycle.interval === 'year') ? cycle.interval : undefined;
    prices[line.price.id] = {
      formatted: line.formattedTotals.total,
      amount: convertAmountFromLowestUnit(line.totals.total, data?.currencyCode ?? 'USD'),
      currency: data?.currencyCode ?? 'USD',
      ...(interval ? { interval } : {}),
    };
  }
  return prices;
}

export interface CheckoutInput {
  items: { priceId: string; quantity: number }[];
  customer: { email: string };
  customData: Record<string, string>;
}

/** Opens the overlay checkout; false when Paddle.js could not be loaded. */
export async function openCheckout(status: PublicBillingConfig, input: CheckoutInput, locale: string): Promise<boolean> {
  const paddle = await load(status);
  if (!paddle) return false;
  paddle.Checkout.open({ ...input, settings: { displayMode: 'overlay', locale } });
  return true;
}
