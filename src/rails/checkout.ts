/**
 * Shared card-rail leg 2: submit single-use credentials to the merchant's
 * checkout endpoint — where the actual charge happens. Used by every rail
 * adapter that settles through a merchant checkout (real or mock).
 */
import type { ChargeResult } from './index.ts';

export interface CardCredentials {
  token: string;
  cvv: string;
  expiryMonth: string;
  expiryYear: string;
}

export async function submitToMerchantCheckout(
  checkoutUrl: string,
  creds: CardCredentials,
  params: { amount: string; currency: string; reference: string },
  timeoutMs = 20_000,
): Promise<ChargeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(checkoutUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        cardNumber: creds.token,
        cvv: creds.cvv,
        expiryMonth: creds.expiryMonth,
        expiryYear: creds.expiryYear,
        amount: params.amount,
        currency: params.currency,
        orderRef: params.reference,
      }),
    });
    const body = (await resp.json().catch(() => ({}))) as { status?: string; orderId?: string; reason?: string };

    if (resp.ok && body.status === 'paid') {
      return {
        ok: true,
        transactionId: body.orderId ?? null,
        chargedAmount: params.amount,
        errorCode: null,
        errorMessage: null,
        deduplicated: false,
      };
    }
    return {
      ok: false,
      transactionId: null,
      chargedAmount: null,
      errorCode: 'MERCHANT_DECLINED',
      errorMessage: body.reason ?? `merchant checkout returned HTTP ${resp.status}`,
      deduplicated: false,
    };
  } catch {
    // aborted or network error — the outcome is UNKNOWN, not failed:
    // credentials may already have been consumed by the merchant
    return {
      ok: false,
      transactionId: null,
      chargedAmount: null,
      errorCode: 'MERCHANT_TIMEOUT',
      errorMessage: 'merchant checkout did not answer in time; outcome unknown',
      deduplicated: false,
    };
  } finally {
    clearTimeout(timer);
  }
}
