/**
 * Layer ① — the Renewal Agent.
 *
 * The agent is RAIL-BLIND: it reasons only over rail-agnostic facts (amounts,
 * counts, subscription state, failure history) and emits a DECISION. It never
 * imports a rail, never calls a rail, never touches the ledger. The Warden
 * (orchestration) turns a decision into deterministic, boundary-checked action.
 *
 * This file imports only from the domain layer — nothing from ../rails.
 */
import type { SubscriptionState } from '../domain/state.ts';

/** What the agent may recommend for an upcoming subscription period. */
export type RenewalDecision =
  | 'renew'        // charge this period as authorized
  | 'renegotiate'  // terms no longer fit (e.g. price changed) — needs a new authorization
  | 'retry'        // a recoverable failure — try the charge again
  | 'pause'        // hold charging for now, keep the subscription
  | 'cancel'       // end the subscription
  | 'escalate';    // hand off to a human — unsafe/ambiguous to decide automatically

/**
 * Rail-agnostic facts the agent decides over. Deliberately contains NO card,
 * token, CVV, passkey, key or other credential — only money amounts, counts
 * and lifecycle status. `lastErrorCode` is one of our own agnostic outcome
 * categories (never a vendor-native code).
 */
export interface RenewalFacts {
  subscriptionId: string;
  state: SubscriptionState;
  /** merchant's quoted price for the upcoming period. */
  quoteAmount: string;
  /** amount the user authorized per period. */
  authorizedAmount: string;
  currency: string;
  /** merchant named on the quote, if the quote carries one. */
  quotedMerchant: string | null;
  /** merchant the authorization is bound to. */
  authorizedMerchant: string;
  /** sum of successful charges so far. */
  cumulativeSpent: string;
  /** cumulative ceiling across the whole authorization (null = unbounded). */
  maxTotalAmount: string | null;
  /** periods already charged successfully. */
  periodsUsed: number;
  /** max number of periods (null = unbounded). */
  maxPeriods: number | null;
  /** consecutive failed attempts for the current period. */
  consecutiveFailures: number;
  /** agnostic outcome category of the last failure, or null. */
  lastErrorCode: string | null;
}

export interface RenewalDecisionResult {
  decision: RenewalDecision;
  /** human-readable rationale — MUST NOT contain any secret. */
  reason: string;
}

/** The one method the rest of the system depends on. */
export interface RenewalAgent {
  readonly mode: string;
  decide(facts: RenewalFacts): Promise<RenewalDecisionResult> | RenewalDecisionResult;
}
