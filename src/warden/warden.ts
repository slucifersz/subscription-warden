/**
 * The Warden — orchestration between the rail-blind agent and the ledger.
 *
 * Responsibilities:
 *   1. gather rail-agnostic FACTS about a subscription from the ledger,
 *   2. ask the agent for a DECISION (agent never sees a rail or the ledger),
 *   3. enforce the deterministic AUTHORIZATION BOUNDARIES itself, regardless
 *      of what the agent said — merchant scope, single-period cap, maxPeriods,
 *      maxTotalAmount, (idempotency is enforced downstream by the scheduler),
 *   4. write an auditable decision record,
 *   5. return whether a charge may proceed. It is the SCHEDULER — not the
 *      Warden and not the agent — that actually initiates the charge.
 *
 * The Warden imports the agent and the ledger, but NOTHING from ../rails.
 * A charge only ever happens later, when the scheduler consumes a due period.
 */
import { addAmounts, compareAmounts } from '../domain/money.ts';
import type { RenewalAgent, RenewalDecision, RenewalFacts } from '../agent/index.ts';
import type { Store } from '../ledger/store.ts';

export interface RenewalQuote {
  amount: string;
  currency: string;
  /** merchant named on the quote; omit if the quote carries no merchant. */
  merchantName?: string;
}

export interface RenewalOutcome {
  decision: RenewalDecision;
  reason: string;
  /** true only when the decision is `renew` AND every hard boundary passed. */
  approved: boolean;
  /** the first authorization boundary that blocked a charge, or null. */
  hardConstraint: string | null;
  facts: RenewalFacts;
}

export class Warden {
  constructor(
    private readonly store: Store,
    private readonly agent: RenewalAgent,
  ) {}

  /**
   * Evaluate whether the upcoming period should be charged. Records the
   * decision and returns the outcome. Never calls a rail or the scheduler.
   */
  async evaluateRenewal(subscriptionId: string, quote: RenewalQuote): Promise<RenewalOutcome> {
    const facts = this.buildFacts(subscriptionId, quote);
    const { decision, reason } = await this.agent.decide(facts);

    // Deterministic authorization boundaries — enforced no matter what the
    // agent recommended. A `renew` that breaches any of these is vetoed.
    const hardConstraint = this.firstBoundaryViolation(facts);
    const approved = decision === 'renew' && hardConstraint === null;

    const finalReason = hardConstraint && decision === 'renew'
      ? `${reason} — VETOED by Warden: ${hardConstraint}`
      : reason;

    this.store.logDecision({
      subscriptionId,
      decision,
      reason: finalReason,
      approved,
      hardConstraint,
      agentMode: this.agent.mode,
      facts: facts as unknown as Record<string, unknown>,
      createdAt: new Date().toISOString(),
    });

    return { decision, reason: finalReason, approved, hardConstraint, facts };
  }

  private buildFacts(subscriptionId: string, quote: RenewalQuote): RenewalFacts {
    const sub = this.store.getSubscription(subscriptionId);
    const { terms } = sub;

    const successes = this.store.chargesFor(subscriptionId).filter((c) => c.status === 'success');
    const cumulativeSpent = successes.reduce((sum, c) => addAmounts(sum, c.chargedAmount ?? '0.00'), '0.00');

    // consecutive failures / last error for the *next* (unsettled) period
    const periodsUsed = this.store.succeededPeriods(subscriptionId).size;
    const currentPeriod = periodsUsed; // next period to charge
    const currentAttempts = this.store
      .chargesFor(subscriptionId)
      .filter((c) => c.periodIndex === currentPeriod);
    const failures = currentAttempts.filter((c) => c.status === 'failed');
    const lastFailure = failures[failures.length - 1] ?? null;

    return {
      subscriptionId,
      state: sub.state,
      quoteAmount: quote.amount,
      authorizedAmount: terms.amountPerPeriod,
      currency: terms.currency,
      quotedMerchant: quote.merchantName ?? null,
      authorizedMerchant: terms.merchantName,
      cumulativeSpent,
      maxTotalAmount: terms.maxTotalAmount,
      periodsUsed,
      maxPeriods: terms.maxPeriods,
      consecutiveFailures: failures.length,
      lastErrorCode: lastFailure?.railErrorCode ?? null,
    };
  }

  /** Returns the first violated authorization boundary, or null if all pass. */
  private firstBoundaryViolation(f: RenewalFacts): string | null {
    if (f.state !== 'active' && f.state !== 'pending') {
      return `subscription state ${f.state} is not chargeable`;
    }
    if (f.quotedMerchant !== null && f.quotedMerchant !== f.authorizedMerchant) {
      return `merchant scope: "${f.quotedMerchant}" is outside authorized merchant "${f.authorizedMerchant}"`;
    }
    // single-period cap: never charge more than the authorized per-period amount
    if (compareAmounts(f.quoteAmount, f.authorizedAmount) > 0) {
      return `single-period cap: quote ${f.quoteAmount} exceeds authorized ${f.authorizedAmount}`;
    }
    if (f.maxPeriods !== null && f.periodsUsed >= f.maxPeriods) {
      return `maxPeriods: all ${f.maxPeriods} periods already charged`;
    }
    if (f.maxTotalAmount !== null) {
      const projected = addAmounts(f.cumulativeSpent, f.quoteAmount);
      if (compareAmounts(projected, f.maxTotalAmount) > 0) {
        return `maxTotalAmount: projected ${projected} exceeds cap ${f.maxTotalAmount}`;
      }
    }
    return null;
  }
}
