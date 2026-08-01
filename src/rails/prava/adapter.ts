/**
 * PaymentRail adapter backed by Prava mandates + a merchant checkout.
 *
 * Charge flow on this rail (unlike on-chain, it is two-legged):
 *   1. `prava mandate charge` mints single-use card credentials
 *      (Visa network token + expiry + dynamic CVV) — this does NOT move money
 *   2. we submit those credentials to the merchant's own checkout endpoint,
 *      which is where the actual charge happens
 *
 * Known rail quirks handled here (see RAIL_COMPARISON.md):
 *   - `reference` is the idempotency key, BUT Prava clears it after a failed
 *     charge — replaying a failed reference creates a NEW charge. The retry
 *     policy in layer ③ owns that distinction; this adapter just reports
 *     MERCHANT_TIMEOUT (outcome unknown) vs hard failures accurately.
 *   - no maxTotalAmount capability, max_charges semantics contradictory →
 *     capabilities() declares both unenforced; layer ③ validates.
 */
import type {
  AuthorizationStatus,
  ChargeResult,
  PaymentRail,
  RailCapabilities,
  RailErrorCode,
} from '../index.ts';
import type { SubscriptionTerms } from '../../domain/terms.ts';
import { extract, parseJsonLoose, runPravaCli, type CliResult } from './cli.ts';

export interface PravaAdapterOptions {
  /** Merchant checkout endpoint credentials are submitted to. */
  checkoutUrl: string;
  /** merchantName → merchant site URL (required by listed-scope mandates). */
  merchantUrls?: Record<string, string>;
  merchantCountry?: string;
  /** How long to wait for the merchant checkout before declaring the outcome unknown. */
  checkoutTimeoutMs?: number;
}

interface MandateRow {
  id: string;
  status?: string;
  spent?: string;
  remaining?: string;
  charge_count?: number;
  chargeCount?: number;
  renews_at?: string;
  renewsAt?: string;
  merchant_url?: string;
  merchantUrl?: string;
  [k: string]: unknown;
}

export class PravaAdapter implements PaymentRail {
  constructor(private readonly opts: PravaAdapterOptions) {}

  async createAuthorization(terms: SubscriptionTerms): Promise<{
    railAuthId: string;
    approvalUrl?: string;
    requiresUserAction: boolean;
  }> {
    const merchantUrl =
      this.opts.merchantUrls?.[terms.merchantName] ??
      `https://${terms.merchantName.toLowerCase().replace(/[^a-z0-9]+/g, '')}.com`;

    const args = [
      'mandate', 'create',
      '--merchant-name', terms.merchantName,
      '--merchant-url', merchantUrl,
      '--merchant-country', this.opts.merchantCountry ?? 'US',
      '--amount', terms.amountPerPeriod,
      '--currency', terms.currency,
      '--frequency', terms.periodType,
      '--scope', 'listed',
      '-y',
    ];
    // NOTE: terms.maxPeriods / maxTotalAmount / endAt are deliberately NOT
    // sent — the rail either lacks the field or treats it as advisory.
    // Layer ③ enforces all three.

    const res = await runPravaCli(args, 120_000);
    if (res.code !== 0) {
      throw new Error(`rail mandate creation failed (exit ${res.code}): ${res.stderr || res.stdout}`);
    }

    const json = parseJsonLoose(res.stdout) as MandateRow | null;
    const railAuthId =
      (json && typeof json.id === 'string' && json.id) ||
      extract(res, /\b(mnd_[A-Za-z0-9_-]+)\b/) ||
      extract(res, /mandate[^\n]*?\bid[:=\s]+([A-Za-z0-9_-]{8,})/i);
    if (!railAuthId) {
      throw new Error(`could not find mandate id in rail CLI output:\n${res.stdout}`);
    }

    const approvalUrl = extract(res, /(https?:\/\/\S*(?:approve|link|passkey|mandate)\S*)/i)
      ?? extract(res, /(https?:\/\/pay\.[^\s"']+)/i)
      ?? undefined;

    return { railAuthId, approvalUrl, requiresUserAction: true };
  }

  async getAuthorization(railAuthId: string): Promise<AuthorizationStatus> {
    const res = await runPravaCli(['mandate', 'list', '--json']);
    if (res.code !== 0) {
      throw new Error(`rail mandate list failed (exit ${res.code}): ${res.stderr || res.stdout}`);
    }
    const parsed = parseJsonLoose(res.stdout);
    const rows: MandateRow[] = Array.isArray(parsed)
      ? (parsed as MandateRow[])
      : parsed && Array.isArray((parsed as { mandates?: MandateRow[] }).mandates)
        ? (parsed as { mandates: MandateRow[] }).mandates
        : [];
    const row = rows.find((r) => r.id === railAuthId);
    if (!row) {
      // absent from list — most likely still pending approval or already gone
      return { status: 'pending', spent: '0.00', chargeCount: 0, renewsAt: null };
    }
    return {
      status: mapMandateStatus(String(row.status ?? 'active')),
      spent: String(row.spent ?? '0.00'),
      chargeCount: Number(row.charge_count ?? row.chargeCount ?? 0),
      renewsAt: (row.renews_at ?? row.renewsAt ?? null) as string | null,
    };
  }

  async charge(params: { railAuthId: string; amount: string; reference: string }): Promise<ChargeResult> {
    // leg 1 — mint single-use credentials against the mandate
    const res = await runPravaCli([
      'mandate', 'charge',
      '--mandate-id', params.railAuthId,
      '--amount', params.amount,
      '--reference', params.reference,
      '-y',
      '--json',
    ], 120_000);

    if (res.code !== 0) {
      const errorCode = mapChargeError(res);
      return {
        ok: false,
        transactionId: null,
        chargedAmount: null,
        errorCode,
        errorMessage: (res.stderr || res.stdout).trim().slice(0, 500) || 'credential issuance failed',
        deduplicated: isDeduplicated(res),
      };
    }

    const creds = extractCredentials(res);
    if (!creds) {
      return {
        ok: false,
        transactionId: null,
        chargedAmount: null,
        errorCode: 'CREDENTIAL_UNAVAILABLE',
        errorMessage: 'rail returned success but no usable credentials were found in output',
        deduplicated: isDeduplicated(res),
      };
    }

    // leg 2 — the actual charge happens at the merchant checkout
    return this.submitToMerchant(creds, params);
  }

  private async submitToMerchant(
    creds: { token: string; cvv: string; expiryMonth: string; expiryYear: string },
    params: { amount: string; reference: string },
  ): Promise<ChargeResult> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.opts.checkoutTimeoutMs ?? 20_000);
    try {
      const resp = await fetch(this.opts.checkoutUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          cardNumber: creds.token,
          cvv: creds.cvv,
          expiryMonth: creds.expiryMonth,
          expiryYear: creds.expiryYear,
          amount: params.amount,
          currency: 'USD',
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
      // credentials were already minted and may have been consumed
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

  async cancelAuthorization(railAuthId: string): Promise<{ ok: boolean }> {
    const res = await runPravaCli(['mandate', 'cancel', '--mandate-id', railAuthId, '-y']);
    return { ok: res.code === 0 };
  }

  capabilities(): RailCapabilities {
    return {
      nativeRecurring: true,      // weekly/monthly/yearly mandates exist
      enforcesMaxTotal: false,    // no cumulative cap on this rail → layer ③
      enforcesMaxCharges: false,  // max_charges docs are contradictory → treat as advisory
      fundsReserved: false,       // mandate creation authorizes only, no hold
      minAmount: null,            // undocumented; to be measured
    };
  }
}

/** Map rail-native mandate status text onto the rail-agnostic enum. */
function mapMandateStatus(s: string): AuthorizationStatus['status'] {
  const v = s.toLowerCase();
  if (['pending', 'awaiting_approval', 'created'].includes(v)) return 'pending';
  if (['active', 'approved', 'linked'].includes(v)) return 'active';
  if (v === 'paused') return 'paused';
  if (['consumed', 'exhausted', 'completed'].includes(v)) return 'consumed';
  if (['cancelled', 'canceled', 'revoked'].includes(v)) return 'cancelled';
  if (v === 'expired') return 'expired';
  return 'pending';
}

/** Map rail-native error text to our enum. Native codes never leave this file. */
function mapChargeError(res: CliResult): RailErrorCode {
  const text = `${res.stdout}\n${res.stderr}`.toUpperCase();
  if (text.includes('THRESHOLD_EXCEEDED')) return 'AMOUNT_LIMIT_EXCEEDED';
  if (text.includes('MANDATE_FORBIDDEN') || text.includes('MERCHANT')) return 'MERCHANT_MISMATCH';
  if (text.includes('NO_TOKEN')) return 'CREDENTIAL_UNAVAILABLE';
  if (text.includes('CANCELLED') || text.includes('EXPIRED') || text.includes('NOT ACTIVE') || text.includes('INACTIVE')) {
    return 'AUTH_NOT_ACTIVE';
  }
  return 'RAIL_ERROR';
}

function isDeduplicated(res: CliResult): boolean {
  return /deduplicated["\s:]+true|already processed|duplicate reference/i.test(`${res.stdout}\n${res.stderr}`);
}

/**
 * Pull credentials out of charge output. Tries JSON first, then the
 * labeled-text format the CLI prints (Token / Cryptogram / Expiry).
 */
function extractCredentials(res: CliResult): { token: string; cvv: string; expiryMonth: string; expiryYear: string } | null {
  const json = parseJsonLoose(res.stdout) as Record<string, unknown> | null;
  if (json) {
    const token = firstString(json, ['token', 'card_number', 'cardNumber', 'pan']);
    const cvv = firstString(json, ['cryptogram', 'dynamic_cvv', 'dynamicCvv', 'cvv']);
    const expM = firstString(json, ['expiry_month', 'expiryMonth']);
    const expY = firstString(json, ['expiry_year', 'expiryYear']);
    const expiry = firstString(json, ['expiry', 'expires']);
    if (token && cvv) {
      const [m, y] = expiry?.includes('/') ? expiry.split('/') : [expM, expY];
      if (m && y) return { token, cvv, expiryMonth: m, expiryYear: y };
    }
  }
  const token = extract(res, /(?:token|card)[^\d]{0,20}(\d{16})/i);
  const cvv = extract(res, /(?:cryptogram|cvv)[^\d]{0,20}(\d{3,4})/i);
  const expiry = extract(res, /(?:expiry|expires)[^\d]{0,20}(\d{2}\s*\/\s*\d{4})/i);
  if (token && cvv && expiry) {
    const [m, y] = expiry.split('/').map((s) => s.trim());
    return { token, cvv, expiryMonth: m!, expiryYear: y! };
  }
  return null;
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | null {
  // also look one level deep — credential payloads are often nested
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const hit = firstString(v as Record<string, unknown>, keys);
      if (hit) return hit;
    }
  }
  return null;
}
