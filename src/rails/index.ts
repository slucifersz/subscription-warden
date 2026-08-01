/**
 * Layer ④ — pluggable payment rail contract.
 *
 * Everything above this file is rail-agnostic. A rail adapter lives in its
 * own subdirectory and is the ONLY place rail-specific names, error codes
 * and wire formats may appear. Post-hackathon the card adapter is swapped
 * for an on-chain adapter (Permit2 + SubscriptionManager) by deleting one
 * directory.
 */
import type { SubscriptionTerms } from '../domain/terms.ts';

/** Rail-agnostic error codes. Adapters MUST map native codes into these. */
export type RailErrorCode =
  | 'AMOUNT_LIMIT_EXCEEDED'    // network/contract refused: over authorized cap → never retry
  | 'MERCHANT_MISMATCH'        // charge attempted outside authorized merchant → never retry
  | 'AUTH_NOT_ACTIVE'          // authorization paused/cancelled/expired on rail side → never retry
  | 'CREDENTIAL_UNAVAILABLE'   // transient rail-side failure minting credentials → limited retries
  | 'MERCHANT_DECLINED'        // merchant checkout declined the payment → counts as attempt
  | 'MERCHANT_TIMEOUT'         // outcome unknown (network/timeout) → replay same reference
  | 'RAIL_ERROR';              // anything else

export interface AuthorizationStatus {
  status: 'pending' | 'active' | 'paused' | 'consumed' | 'cancelled' | 'expired';
  spent: string;
  chargeCount: number;
  renewsAt: string | null;
}

export interface ChargeResult {
  ok: boolean;
  transactionId: string | null;
  chargedAmount: string | null;
  errorCode: RailErrorCode | null;
  errorMessage: string | null;
  deduplicated: boolean;
}

export interface RailCapabilities {
  nativeRecurring: boolean;
  enforcesMaxTotal: boolean;
  enforcesMaxCharges: boolean;
  fundsReserved: boolean;
  minAmount: string | null;
}

export interface PaymentRail {
  /**
   * Create an authorization. Some rails do NOT assign the authorization ID
   * until the user approves (railAuthId comes back null) — callers persist
   * the approvalUrl, wait for the user, then call waitForActivation() to
   * resolve the real ID.
   */
  createAuthorization(terms: SubscriptionTerms): Promise<{
    railAuthId: string | null;
    approvalUrl?: string;      // present when the user must interact
    sessionId?: string;        // approval session id — persisted so a pending auth can resume
    requiresUserAction: boolean;
  }>;

  /**
   * Block until the authorization for these terms is approved and active on
   * the rail, then return the rail-side ID. Only meaningful after
   * createAuthorization returned requiresUserAction; rails that activate
   * synchronously return immediately.
   */
  waitForActivation(terms: SubscriptionTerms): Promise<{ railAuthId: string }>;

  /** Query authorization status. */
  getAuthorization(railAuthId: string): Promise<AuthorizationStatus>;

  /** Execute one charge. `reference` is the idempotency key. */
  charge(params: {
    railAuthId: string;
    amount: string;
    reference: string;
  }): Promise<ChargeResult>;

  /** Revoke the authorization. */
  cancelAuthorization(railAuthId: string): Promise<{ ok: boolean }>;

  /**
   * Capability declaration — the most important part of this interface.
   * Upper layers use it to decide which guarantees they must enforce
   * themselves (e.g. maxTotalAmount when enforcesMaxTotal is false).
   */
  capabilities(): RailCapabilities;
}
