/**
 * Rail selection by RAIL_MODE. This file (inside src/rails/) is the single
 * place outside the vendor directory allowed to name the vendor.
 *
 *   RAIL_MODE=mock   — no external calls, full loop against the mock merchant
 *   RAIL_MODE=prava  — real card rail via its CLI (live-only!)
 */
import type { PaymentRail } from './index.ts';
import { MockRail } from './mock/adapter.ts';
import { PravaAdapter } from './prava/adapter.ts';

export interface RailFactoryOptions {
  checkoutUrl: string;
  merchantUrls?: Record<string, string>;
  checkoutTimeoutMs?: number;
}

export function createRail(mode: string, opts: RailFactoryOptions): PaymentRail {
  switch (mode) {
    case 'mock':
      return new MockRail({ checkoutUrl: opts.checkoutUrl, checkoutTimeoutMs: opts.checkoutTimeoutMs });
    case 'prava':
      return new PravaAdapter(opts);
    default:
      throw new Error(`unknown RAIL_MODE "${mode}" — expected "mock" or the card rail name`);
  }
}
