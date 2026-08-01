/**
 * Deterministic Policy Agent — the DEFAULT renewal agent.
 *
 * Fully offline, no network, no randomness: the same facts always yield the
 * same decision. This is what the demos and tests use. (An optional OpenAI
 * agent lives alongside it in openai.ts and is never the default.)
 *
 * Rail-blind: imports only domain money helpers and our own agent types.
 */
import { compareAmounts, addAmounts } from '../domain/money.ts';
import type { RenewalAgent, RenewalDecisionResult, RenewalFacts } from './types.ts';

/** Agnostic outcome categories that must never be retried automatically. */
const NON_RETRYABLE = new Set(['AMOUNT_LIMIT_EXCEEDED', 'MERCHANT_MISMATCH', 'AUTH_NOT_ACTIVE']);
const MAX_AUTO_RETRIES = 3;

export class DeterministicPolicyAgent implements RenewalAgent {
  readonly mode = 'policy';

  decide(facts: RenewalFacts): RenewalDecisionResult {
    // 1. terminal / non-renewable lifecycle states
    if (facts.state === 'cancelled' || facts.state === 'expired') {
      return { decision: 'cancel', reason: `subscription is ${facts.state}; nothing to renew` };
    }
    if (facts.state === 'paused') {
      return { decision: 'pause', reason: 'subscription is paused; not charging until resumed' };
    }

    // 2. recover from a failed period before considering a fresh renewal
    if (facts.state === 'past_due') {
      if (facts.lastErrorCode && NON_RETRYABLE.has(facts.lastErrorCode)) {
        return { decision: 'escalate', reason: `last failure ${facts.lastErrorCode} is not safely retryable` };
      }
      if (facts.consecutiveFailures >= MAX_AUTO_RETRIES) {
        return {
          decision: 'escalate',
          reason: `${facts.consecutiveFailures} consecutive failures reached the automatic retry limit`,
        };
      }
      return {
        decision: 'retry',
        reason: `recoverable failure (${facts.lastErrorCode ?? 'unknown'}), attempt ${facts.consecutiveFailures + 1} of ${MAX_AUTO_RETRIES}`,
      };
    }

    // 3. renewal path (state === active or pending)
    if (facts.maxPeriods !== null && facts.periodsUsed >= facts.maxPeriods) {
      return { decision: 'cancel', reason: `all ${facts.maxPeriods} authorized periods used` };
    }

    // merchant on the quote must match the authorized merchant
    if (facts.quotedMerchant !== null && facts.quotedMerchant !== facts.authorizedMerchant) {
      return {
        decision: 'renegotiate',
        reason: `quote merchant "${facts.quotedMerchant}" differs from authorized "${facts.authorizedMerchant}"`,
      };
    }

    // price change → the current authorization no longer covers the quote
    const priceDelta = compareAmounts(facts.quoteAmount, facts.authorizedAmount);
    if (priceDelta > 0) {
      return {
        decision: 'renegotiate',
        reason: `quote ${facts.quoteAmount} ${facts.currency} exceeds authorized ${facts.authorizedAmount} — needs re-authorization`,
      };
    }
    if (priceDelta < 0) {
      // cheaper than authorized: still within authority, renew at the lower quote
      return {
        decision: 'renew',
        reason: `quote ${facts.quoteAmount} ${facts.currency} is below authorized ${facts.authorizedAmount}; renewing within authority`,
      };
    }

    // cumulative cap: renewing this period must not breach maxTotalAmount
    if (facts.maxTotalAmount !== null) {
      const projected = addAmounts(facts.cumulativeSpent, facts.quoteAmount);
      if (compareAmounts(projected, facts.maxTotalAmount) > 0) {
        return {
          decision: 'renegotiate',
          reason: `renewing would bring cumulative ${projected} over cap ${facts.maxTotalAmount}`,
        };
      }
    }

    return {
      decision: 'renew',
      reason: `quote ${facts.quoteAmount} ${facts.currency} matches authority and stays within all caps`,
    };
  }
}
