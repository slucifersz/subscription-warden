/**
 * PaymentRail adapter backed by Prava mandates + a merchant checkout.
 *
 * ⚠️ Live-only: the CLI has no sandbox mode — collect.prava.space does not
 * accept sandbox test cards. Card failures here are NOT regional issues.
 *
 * Mandate creation is ASYNCHRONOUS — verified against the real CLI:
 *   1. `mandate create` returns an approval URL + session id, but NO mandate
 *      id yet → createAuthorization returns railAuthId: null (never throws
 *      just because the id is missing)
 *   2. the user approves via passkey in the browser
 *   3. `mandate poll --merchant <url> --amount <amt>` blocks until approved
 *   4. `mandate list --merchant <url> --json` → match status=active +
 *      merchant URL + approvedAmount + currency + recurringFrequency
 *      → that row's id is the mandate id (steps 3–4 = waitForActivation)
 *   5. only then can `mandate charge` run
 *
 * Charge flow on this rail is two-legged (unlike on-chain):
 *   1. `mandate charge` mints single-use credentials (network token +
 *      expiry + dynamic CVV) — no passkey needed, this does NOT move money
 *   2. we submit those to the merchant checkout, where the charge happens
 *
 * Known rail quirks handled here (see RAIL_COMPARISON.md):
 *   - `reference` is the idempotency key, BUT it is cleared after a failed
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
import { toCents } from '../../domain/money.ts';
import { submitToMerchantCheckout } from '../checkout.ts';
import { combinedOutput, extract, parseJsonLoose, runPravaCli, stripAnsi, type CliResult } from './cli.ts';

/** Approval collection host for this rail. */
const COLLECT_BASE = 'https://collect.prava.space';

const VALID_FREQUENCIES = new Set(['one_time', 'weekly', 'monthly', 'yearly']);

export interface PravaAdapterOptions {
  /** Merchant checkout endpoint credentials are submitted to. */
  checkoutUrl: string;
  /** merchantName → merchant site URL (required by listed-scope mandates). */
  merchantUrls?: Record<string, string>;
  merchantCountry?: string;
  /** How long to wait for the merchant checkout before declaring the outcome unknown. */
  checkoutTimeoutMs?: number;
  /** How long `mandate poll` may block waiting for the passkey approval. */
  approvalTimeoutMs?: number;
  /** Test seam: replaces the real CLI invocation. */
  cliRunner?: (args: string[], timeoutMs?: number) => Promise<CliResult>;
}

interface MandateRow {
  id?: unknown;
  status?: unknown;
  [k: string]: unknown;
}

export class PravaAdapter implements PaymentRail {
  private readonly run: (args: string[], timeoutMs?: number) => Promise<CliResult>;

  constructor(private readonly opts: PravaAdapterOptions) {
    this.run = opts.cliRunner ?? runPravaCli;
  }

  private merchantUrlFor(terms: SubscriptionTerms): string {
    return (
      this.opts.merchantUrls?.[terms.merchantName] ??
      `https://${terms.merchantName.toLowerCase().replace(/[^a-z0-9]+/g, '')}.com`
    );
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

    // frequency + scope go first — a mandate silently created as one_time
    // (7-day validity) instead of recurring breaks the whole subscription
    const args = [
      'mandate', 'create',
      '--frequency', terms.periodType,
      '--scope', 'listed',
      '--merchant-name', terms.merchantName,
      '--merchant-url', this.merchantUrlFor(terms),
      '--merchant-country', this.opts.merchantCountry ?? 'US',
      '--amount', terms.amountPerPeriod,
      '--currency', terms.currency,
      '-y',
    ];
    // NOTE: terms.maxPeriods / maxTotalAmount / endAt are deliberately NOT
    // sent — the rail either lacks the field or treats it as advisory.
    // Layer ③ enforces all three.

    const res = await this.run(args, 120_000);
    if (res.code !== 0) {
      throw new Error(`rail mandate creation failed (exit ${res.code}): ${res.stderr || res.stdout}`);
    }

    // The mandate id usually does NOT exist yet at this point — it is only
    // assigned after the user's passkey approval. Missing id is the normal
    // pending_approval case, never an error.
    //
    // Parse over stdout+stderr, ANSI-stripped — the CLI splits the approval
    // prompt across streams and colorizes it when attached to a TTY.
    const merged = combinedOutput(res);
    const json = parseJsonLoose(merged) as MandateRow | null;
    const railAuthId =
      (json && typeof json.id === 'string' && /^mnd_/.test(json.id) && json.id) ||
      extract(res, /\b(mnd_[A-Za-z0-9_-]+)\b/) ||
      null;

    const { approvalUrl, sessionId } = parseApprovalSession(merged, json);

    // A pending authorization is only resumable if we captured a way back to
    // it. If neither the URL nor the session id survived, do NOT report a
    // healthy-looking pending state — fail loudly with redacted output.
    if (!railAuthId && !approvalUrl && !sessionId) {
      throw new Error(
        'rail mandate created but no approval URL or session id could be parsed from its output.\n' +
        `--- CLI stdout (redacted) ---\n${redactCliOutput(res.stdout)}\n` +
        `--- CLI stderr (redacted) ---\n${redactCliOutput(res.stderr)}`,
      );
    }

    return {
      railAuthId,
      approvalUrl: approvalUrl ?? undefined,
      sessionId: sessionId ?? undefined,
      requiresUserAction: true,
    };
  }

  /**
   * Post-approval resolution: block on `mandate poll`, then find our mandate
   * in `mandate list --json` by matching the terms.
   */
  async waitForActivation(terms: SubscriptionTerms): Promise<{ railAuthId: string }> {
    const merchantUrl = this.merchantUrlFor(terms);

    const poll = await this.run(
      ['mandate', 'poll', '--merchant', merchantUrl, '--amount', terms.amountPerPeriod],
      this.opts.approvalTimeoutMs ?? 10 * 60_000,
    );
    if (poll.code !== 0) {
      throw new Error(`rail mandate poll failed (exit ${poll.code}): ${poll.stderr || poll.stdout}`);
    }

    const rows = await this.listMandates(['--merchant', merchantUrl]);
    const matches = rows.filter((row) => matchesTerms(row, terms, merchantUrl));
    const match = matches[matches.length - 1]; // newest wins if several match
    if (!match || typeof match.id !== 'string') {
      throw new Error(
        `no active mandate matching terms (${terms.amountPerPeriod} ${terms.currency} ${terms.periodType} @ ${merchantUrl}) ` +
        `in rail list output: ${JSON.stringify(rows).slice(0, 800)}`,
      );
    }
    return { railAuthId: match.id };
  }

  private async listMandates(filterArgs: string[] = []): Promise<MandateRow[]> {
    const res = await this.run(['mandate', 'list', ...filterArgs, '--json']);
    if (res.code !== 0) {
      throw new Error(`rail mandate list failed (exit ${res.code}): ${res.stderr || res.stdout}`);
    }
    const parsed = parseJsonLoose(res.stdout);
    if (Array.isArray(parsed)) return parsed as MandateRow[];
    if (parsed && Array.isArray((parsed as { mandates?: MandateRow[] }).mandates)) {
      return (parsed as { mandates: MandateRow[] }).mandates;
    }
    return [];
  }

  async getAuthorization(railAuthId: string): Promise<AuthorizationStatus> {
    const rows = await this.listMandates();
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
    // leg 1 — mint single-use credentials against the mandate (no passkey)
    const res = await this.run([
      'mandate', 'charge',
      '--mandate-id', params.railAuthId,
      '--amount', params.amount,
      '--reference', params.reference,
      '-y',
      '--json',
    ], 120_000);

    if (res.code !== 0) {
      return {
        ok: false,
        transactionId: null,
        chargedAmount: null,
        errorCode: mapChargeError(res),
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
    return submitToMerchantCheckout(
      this.opts.checkoutUrl,
      creds,
      { amount: params.amount, currency: 'USD', reference: params.reference },
      this.opts.checkoutTimeoutMs ?? 20_000,
    );
  }

  async cancelAuthorization(railAuthId: string): Promise<{ ok: boolean }> {
    const res = await this.run(['mandate', 'cancel', '--mandate-id', railAuthId, '-y']);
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

/**
 * Does a `mandate list` row correspond to these terms? Strict on every field
 * the row actually carries; a field the CLI omits cannot disqualify a row.
 */
function matchesTerms(row: MandateRow, terms: SubscriptionTerms, merchantUrl: string): boolean {
  if (mapMandateStatus(String(row.status ?? '')) !== 'active') return false;

  const rowMerchant = firstString(row as Record<string, unknown>, ['merchant_url', 'merchantUrl', 'merchant']);
  if (rowMerchant && normalizeUrl(rowMerchant) !== normalizeUrl(merchantUrl)) return false;

  const rowAmount = firstString(row as Record<string, unknown>, ['approved_amount', 'approvedAmount', 'amount']);
  if (rowAmount) {
    try {
      if (toCents(rowAmount) !== toCents(terms.amountPerPeriod)) return false;
    } catch {
      return false;
    }
  }

  const rowCurrency = firstString(row as Record<string, unknown>, ['currency']);
  if (rowCurrency && rowCurrency.toUpperCase() !== terms.currency.toUpperCase()) return false;

  const rowFrequency = firstString(row as Record<string, unknown>, ['recurring_frequency', 'recurringFrequency', 'frequency']);
  if (rowFrequency && rowFrequency.toLowerCase() !== terms.periodType) return false;

  return true;
}

function normalizeUrl(url: string): string {
  return url.toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

/**
 * Recover the approval URL and session id from `mandate create` output.
 * Tolerant of every shape the real CLI has produced:
 *   - URL on stdout OR stderr, colorized (ANSI already stripped by caller)
 *   - `collect.prava.space?session=…` and `collect.prava.space/?session=…`
 *   - JSON output as well as human log lines
 *   - only a session id present → rebuild the collect URL
 *   - only a URL present → recover the session id from its query string
 */
function parseApprovalSession(
  merged: string,
  json: MandateRow | null,
): { approvalUrl: string | null; sessionId: string | null } {
  const jsonGet = (keys: string[]): string | null =>
    json ? firstString(json as Record<string, unknown>, keys) : null;

  let approvalUrl =
    jsonGet(['approval_url', 'approvalUrl', 'checkout_url', 'checkoutUrl', 'collect_url', 'collectUrl', 'url']) ||
    matchUrl(merged, /https?:\/\/collect\.prava\.space[^\s"'<>)\]]*/i) ||
    matchUrl(merged, /https?:\/\/[^\s"'<>)\]]+/i) ||
    null;

  let sessionId =
    jsonGet(['session_id', 'sessionId', 'session']) ||
    (approvalUrl ? sessionFromUrl(approvalUrl) : null) ||
    (/\b(ses_[A-Za-z0-9]+)/.exec(merged)?.[1] ?? null);

  // URL missing but we know the session → rebuild a resumable link
  if (!approvalUrl && sessionId) {
    approvalUrl = `${COLLECT_BASE}?session=${sessionId}`;
  }
  return { approvalUrl, sessionId };
}

function matchUrl(text: string, re: RegExp): string | null {
  const m = re.exec(text);
  return m ? m[0].replace(/[.,;:]+$/, '') : null; // drop sentence punctuation
}

function sessionFromUrl(url: string): string | null {
  return /[?&]session(?:_id)?=([^&\s"']+)/i.exec(url)?.[1] ?? null;
}

/** Mask anything secret-looking before printing CLI output in an error. */
function redactCliOutput(text: string): string {
  return stripAnsi(text)
    .replace(/ses_[A-Za-z0-9]+/g, 'ses_[REDACTED]')
    .replace(/mnd_[A-Za-z0-9_-]+/g, 'mnd_[REDACTED]')
    .replace(/\b\d{12,19}\b/g, '[REDACTED_NUMBER]')
    .trim()
    .slice(0, 2000) || '(empty)';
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
      if (m && y) return { token, cvv, expiryMonth: m.trim(), expiryYear: y.trim() };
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
