/**
 * Rail selection by RAIL_MODE. This file (inside src/rails/) is the single
 * place outside the vendor directory allowed to name the vendor.
 *
 *   RAIL_MODE=mock          — no external calls, full loop against the mock merchant
 *   RAIL_MODE=prava         — real card rail via its CLI (live-only!)
 *   RAIL_MODE=prava-sandbox — REST sandbox API (test credentials, no real funds)
 *
 * The sandbox secret key is read from the vendor-neutral env var
 * RAIL_SANDBOX_SECRET_KEY and is never logged or committed.
 */
import type { PaymentRail } from './index.ts';
import { MockRail } from './mock/adapter.ts';
import { PravaAdapter } from './prava/adapter.ts';
import { PravaSandboxAdapter } from './prava-sandbox/adapter.ts';

export interface RailFactoryOptions {
  checkoutUrl: string;
  merchantUrls?: Record<string, string>;
  checkoutTimeoutMs?: number;
  /** sandbox secret key override; defaults to RAIL_SANDBOX_SECRET_KEY. */
  sandboxSecretKey?: string;
}

export function createRail(mode: string, opts: RailFactoryOptions): PaymentRail {
  switch (mode) {
    case 'mock':
      return new MockRail({ checkoutUrl: opts.checkoutUrl, checkoutTimeoutMs: opts.checkoutTimeoutMs });
    case 'prava':
      return new PravaAdapter(opts);
    case 'prava-sandbox': {
      const secretKey = opts.sandboxSecretKey ?? process.env.RAIL_SANDBOX_SECRET_KEY ?? '';
      if (!secretKey) {
        throw new Error(
          'RAIL_MODE=prava-sandbox requires RAIL_SANDBOX_SECRET_KEY (an sk_test_ sandbox key). ' +
          'Create one at the rail dashboard and export it; nothing is called without it.',
        );
      }
      return new PravaSandboxAdapter({
        secretKey,
        checkoutUrl: opts.checkoutUrl,
        checkoutTimeoutMs: opts.checkoutTimeoutMs,
      });
    }
    default:
      throw new Error(`unknown RAIL_MODE "${mode}" — expected "mock", "prava" or "prava-sandbox"`);
  }
}
