/**
 * Mock rail — no external calls. Authorizations activate instantly; charges
 * mint fake credentials and settle at the (mock) merchant checkout, so the
 * whole scheduler → checkout → ledger loop runs unattended.
 *
 * Outcome simulation is the merchant's job (see scripts/mock-merchant.ts):
 * amount ending .13 → declined, .99 → timeout, anything else → paid.
 */
import type { AuthorizationStatus, ChargeResult, PaymentRail, RailCapabilities } from '../index.ts';
import type { SubscriptionTerms } from '../../domain/terms.ts';
import { submitToMerchantCheckout } from '../checkout.ts';

export interface MockRailOptions {
  checkoutUrl: string;
  checkoutTimeoutMs?: number;
}

const FAKE_CREDENTIALS = {
  token: '4111111111111111',
  cvv: '123',
  expiryMonth: '12',
  expiryYear: '2030',
};

export class MockRail implements PaymentRail {
  constructor(private readonly opts: MockRailOptions) {}

  private authIdFor(terms: SubscriptionTerms): string {
    return `mock_auth_${terms.subscriptionId}`;
  }

  async createAuthorization(terms: SubscriptionTerms): Promise<{
    railAuthId: string | null;
    approvalUrl?: string;
    requiresUserAction: boolean;
  }> {
    return { railAuthId: this.authIdFor(terms), requiresUserAction: false };
  }

  async waitForActivation(terms: SubscriptionTerms): Promise<{ railAuthId: string }> {
    return { railAuthId: this.authIdFor(terms) };
  }

  async getAuthorization(): Promise<AuthorizationStatus> {
    return { status: 'active', spent: '0.00', chargeCount: 0, renewsAt: null };
  }

  async charge(params: { railAuthId: string; amount: string; reference: string }): Promise<ChargeResult> {
    return submitToMerchantCheckout(
      this.opts.checkoutUrl,
      FAKE_CREDENTIALS,
      { amount: params.amount, currency: 'USD', reference: params.reference },
      this.opts.checkoutTimeoutMs ?? 5_000,
    );
  }

  async cancelAuthorization(): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  /** Mirrors the card rail so layer ③ exercises the same enforcement paths. */
  capabilities(): RailCapabilities {
    return {
      nativeRecurring: true,
      enforcesMaxTotal: false,
      enforcesMaxCharges: false,
      fundsReserved: false,
      minAmount: null,
    };
  }
}
