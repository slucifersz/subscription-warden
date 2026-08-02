/**
 * PaymentRail adapter for the Prava SANDBOX REST API.
 *
 * Distinct from the CLI Live adapter (../prava): this one talks to
 * https://sandbox.api.prava.space over HTTP with an `sk_test_` bearer key.
 * No real card, no real funds — the sandbox mints TEST credentials that we
 * submit to our Mock Merchant (the acquirer of record for the demo).
 *
 * Verified endpoint mapping (see docs/PRAVA_SANDBOX_IMPLEMENTATION.md):
 *   createAuthorization → POST /v1/sessions      (with mandate_setup, authorizeOnly)
 *   waitForActivation   → GET  /v1/mandates      (match the row by terms → mandate id)
 *   getAuthorization    → GET  /v1/mandates      (map status)
 *   charge (leg 1)      → POST /v1/mandates/{id}/charge  (mint test credentials)
 *   charge (leg 2)      → submit credentials to the merchant checkout
 *
 * Rail-agnostic on the outside: returns only PaymentRail / RailErrorCode types.
 * Secrets (key, token, dynamic CVV) are never logged.
 */
import type {
  AuthorizationStatus,
  ChargeResult,
  PaymentRail,
  RailCapabilities,
  RailErrorCode,
} from '../index.ts';
import type { SubscriptionTerms } from '../../domain/terms.ts';
import { toCents } from '../../domain/money.ts';
import { submitToMerchantCheckout, type CardCredentials } from '../checkout.ts';
import type { SandboxHttpClient, SandboxResponse } from './http.ts';
import { createSandboxHttpClient } from './http.ts';

const VALID_FREQUENCIES = new Set(['one_time', 'weekly', 'monthly', 'yearly']);

export interface PravaSandboxAdapterOptions {
  /** sk_test_ secret key. Required unless an httpClient is injected (tests). */
  secretKey?: string;
  baseUrl?: string;
  /** merchant checkout endpoint credentials are submitted to (leg 2). */
  checkoutUrl: string;
  merchantCountry?: string;
  checkoutTimeoutMs?: number;
  /** test seam: replaces the real REST transport (offline tests). */
  httpClient?: SandboxHttpClient;
  /** test seam: replaces the merchant-checkout submission (offline tests). */
  submitCheckout?: typeof submitToMerchantCheckout;
}

interface MandateRow {
  id?: unknown;
  status?: unknown;
  merchantName?: unknown;
  approvedAmount?: unknown;
  currency?: unknown;
  recurringFrequency?: unknown;
  [k: string]: unknown;
}

export class PravaSandboxAdapter implements PaymentRail {
  private readonly http: SandboxHttpClient;
  private readonly submit: typeof submitToMerchantCheckout;

  constructor(private readonly opts: PravaSandboxAdapterOptions) {
    this.http = opts.httpClient
      ?? createSandboxHttpClient({ secretKey: opts.secretKey ?? '', baseUrl: opts.baseUrl });
    this.submit = opts.submitCheckout ?? submitToMerchantCheckout;
  }

  private merchantUrlFor(terms: SubscriptionTerms): string {
    return `https://${terms.merchantName.toLowerCase().replace(/[^a-z0-9]+/g, '')}.example.com`;
  }

  async createAuthorization(terms: SubscriptionTerms): Promise<{
    railAuthId: string | null;
    approvalUrl?: string;
    sessionId?: string;
    requiresUserAction: boolean;
  }> {
    if (!VALID_FREQUENCIES.has(terms.periodType)) {
      throw new Error(`unsupported period type "${terms.periodType}" for this rail`);
    }

    const res = await this.http({
      method: 'POST',
      path: '/v1/sessions',
      body: {
        user_id: terms.payerId,
        user_email: `${terms.payerId}@example.com`,
        total_amount: terms.amountPerPeriod,
        currency: terms.currency,
        purchase_context: [
          {
            merchant_details: {
              name: terms.merchantName,
              url: this.merchantUrlFor(terms),
              country_code_iso2: this.opts.merchantCountry ?? 'US',
            },
            product_details: [{ description: `${terms.merchantName} subscription`, unit_price: terms.amountPerPeriod }],
          },
        ],
        // recurring authorization — one charge per period, merchant-locked.
        // maxTotalAmount / endAt are NOT sent (rail can't express them) → Warden enforces.
        mandate_setup: {
          intent: 'mandate_setup',
          recurring_frequency: terms.periodType,
          merchant_scope: 'listed',
          ...(terms.maxPeriods !== null ? { max_charges: terms.maxPeriods } : {}),
        },
      },
    });

    if (!res.ok) {
      throw new Error(`sandbox session creation failed (HTTP ${res.status}): ${describeError(res)}`);
    }
    const body = (res.body ?? {}) as Record<string, unknown>;
    const sessionId = firstString(body, ['session_id', 'sessionId']);
    const approvalUrl = firstString(body, ['iframe_url', 'iframeUrl', 'approval_url', 'url']);

    // A mandate id does not exist until the user approves. Missing id is the
    // normal pending_approval case. But without a way to resume we must fail.
    if (!sessionId && !approvalUrl) {
      throw new Error('sandbox session created but neither session_id nor approval URL was returned');
    }
    return {
      railAuthId: null,
      approvalUrl: approvalUrl ?? undefined,
      sessionId: sessionId ?? undefined,
      requiresUserAction: true,
    };
  }

  async waitForActivation(terms: SubscriptionTerms): Promise<{ railAuthId: string }> {
    const rows = await this.listMandates(terms.payerId);
    const matches = rows.filter((row) => matchesTerms(row, terms));
    const match = matches[matches.length - 1];
    if (!match || typeof match.id !== 'string') {
      throw new Error(
        `no active sandbox mandate matching terms (${terms.amountPerPeriod} ${terms.currency} ` +
        `${terms.periodType} @ ${terms.merchantName}) — has the user approved yet?`,
      );
    }
    return { railAuthId: match.id };
  }

  private async listMandates(customerId: string): Promise<MandateRow[]> {
    const res = await this.http({
      method: 'GET',
      path: '/v1/mandates',
      query: { customer_id: customerId, standing_only: 'true' },
    });
    if (!res.ok) throw new Error(`sandbox mandate list failed (HTTP ${res.status}): ${describeError(res)}`);
    const body = res.body;
    if (Array.isArray(body)) return body as MandateRow[];
    const wrapped = (body as { mandates?: unknown; data?: unknown } | null) ?? {};
    if (Array.isArray(wrapped.mandates)) return wrapped.mandates as MandateRow[];
    if (Array.isArray(wrapped.data)) return wrapped.data as MandateRow[];
    return [];
  }

  async getAuthorization(railAuthId: string): Promise<AuthorizationStatus> {
    const res = await this.http({ method: 'GET', path: '/v1/mandates', query: { standing_only: 'true' } });
    const rows = res.ok && Array.isArray(res.body) ? (res.body as MandateRow[]) : [];
    const row = rows.find((r) => r.id === railAuthId);
    if (!row) return { status: 'pending', spent: '0.00', chargeCount: 0, renewsAt: null };
    return {
      status: mapMandateStatus(String(row.status ?? 'active')),
      spent: '0.00',
      chargeCount: 0,
      renewsAt: (row['renewsAt'] ?? null) as string | null,
    };
  }

  async charge(params: { railAuthId: string; amount: string; reference: string }): Promise<ChargeResult> {
    // leg 1 — mint single-use TEST credentials from the sandbox mandate
    const res = await this.http({
      method: 'POST',
      path: `/v1/mandates/${encodeURIComponent(params.railAuthId)}/charge`,
      body: { amount: params.amount, reference: params.reference },
    });

    if (!res.ok) {
      return {
        ok: false,
        transactionId: null,
        chargedAmount: null,
        errorCode: mapChargeError(res),
        errorMessage: describeError(res).slice(0, 300),
        deduplicated: isDeduplicated(res),
      };
    }

    const creds = extractCredentials(res.body);
    if (!creds) {
      return {
        ok: false,
        transactionId: null,
        chargedAmount: null,
        errorCode: 'CREDENTIAL_UNAVAILABLE',
        errorMessage: 'sandbox charge returned no usable credentials',
        deduplicated: isDeduplicated(res),
      };
    }

    // leg 2 — the actual charge happens at the (mock) merchant checkout
    return this.submit(
      this.opts.checkoutUrl,
      creds,
      { amount: params.amount, currency: 'USD', reference: params.reference },
      this.opts.checkoutTimeoutMs ?? 20_000,
    );
  }

  async cancelAuthorization(): Promise<{ ok: boolean }> {
    // No REST mandate-cancel path is documented for the sandbox; rather than
    // call an unverified endpoint we report failure. (See implementation doc.)
    return { ok: false };
  }

  capabilities(): RailCapabilities {
    return {
      nativeRecurring: true,
      enforcesMaxTotal: false,   // no cumulative cap on the rail → Warden/layer ③
      enforcesMaxCharges: false, // max_charges advisory → Warden/layer ③
      fundsReserved: false,      // mandate setup authorizes only
      minAmount: null,
    };
  }
}

/** Does a mandate row correspond to these terms? Strict on every field present. */
function matchesTerms(row: MandateRow, terms: SubscriptionTerms): boolean {
  if (mapMandateStatus(String(row.status ?? '')) !== 'active') return false;

  const name = firstString(row, ['merchantName', 'merchant_name']);
  if (name && name.toLowerCase() !== terms.merchantName.toLowerCase()) return false;

  const amt = firstString(row, ['approvedAmount', 'approved_amount', 'amount']);
  if (amt) {
    try {
      if (toCents(amt) !== toCents(terms.amountPerPeriod)) return false;
    } catch {
      return false;
    }
  }

  const cur = firstString(row, ['currency']);
  if (cur && cur.toUpperCase() !== terms.currency.toUpperCase()) return false;

  const freq = firstString(row, ['recurringFrequency', 'recurring_frequency', 'frequency']);
  if (freq && freq.toLowerCase() !== terms.periodType) return false;

  return true;
}

function mapMandateStatus(s: string): AuthorizationStatus['status'] {
  const v = s.toLowerCase();
  if (['pending', 'awaiting_approval', 'created', 'awaiting_result'].includes(v)) return 'pending';
  if (['active', 'approved', 'available'].includes(v)) return 'active';
  if (v === 'paused') return 'paused';
  if (['consumed', 'exhausted', 'completed'].includes(v)) return 'consumed';
  if (['cancelled', 'canceled', 'revoked'].includes(v)) return 'cancelled';
  if (['expired', 'failed'].includes(v)) return 'expired';
  return 'pending';
}

function mapChargeError(res: SandboxResponse): RailErrorCode {
  const text = describeError(res).toUpperCase();
  if (text.includes('THRESHOLD') || text.includes('LIMIT') || text.includes('EXCEED')) return 'AMOUNT_LIMIT_EXCEEDED';
  if (text.includes('MERCHANT')) return 'MERCHANT_MISMATCH';
  if (text.includes('NO_TOKEN') || text.includes('CREDENTIAL')) return 'CREDENTIAL_UNAVAILABLE';
  if (res.status === 400 || text.includes('EXPIRED') || text.includes('INACTIVE') || text.includes('NOT ACTIVE') || text.includes('CANCELLED')) {
    return 'AUTH_NOT_ACTIVE';
  }
  return 'RAIL_ERROR';
}

function isDeduplicated(res: SandboxResponse): boolean {
  const b = res.body as { deduplicated?: unknown } | null;
  return b?.deduplicated === true;
}

/** Pull credentials out of a mandate-charge body (nested under `credentials`). */
function extractCredentials(body: unknown): CardCredentials | null {
  const root = (body ?? {}) as Record<string, unknown>;
  const creds = (root['credentials'] ?? root) as Record<string, unknown>;
  const token = firstString(creds, ['token', 'card_number', 'cardNumber']);
  const cvv = firstString(creds, ['dynamicCvv', 'dynamic_cvv', 'cvv', 'cryptogram']);
  const expM = firstString(creds, ['expiryMonth', 'expiry_month']);
  const expY = firstString(creds, ['expiryYear', 'expiry_year']);
  if (token && cvv && expM && expY) {
    return { token, cvv, expiryMonth: expM, expiryYear: expY };
  }
  return null;
}

function describeError(res: SandboxResponse): string {
  const b = res.body as Record<string, unknown> | null;
  if (b) {
    const msg = firstString(b, ['error', 'message', 'error_message', 'detail']);
    if (msg) return msg;
  }
  return `HTTP ${res.status}`;
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return null;
}
