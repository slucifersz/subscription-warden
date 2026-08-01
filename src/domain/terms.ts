/**
 * Layer ② — rail-agnostic authorization model.
 *
 * Designed after the on-chain SubscriptionTerms shape, NOT after any card
 * rail's API. Fields the card rail cannot enforce (e.g. maxTotalAmount) are
 * kept here and enforced in layer ③.
 *
 * Field mapping (kept in code on purpose — this table is research output):
 *
 * | ours              | card-rail mandate      | on-chain terms     | notes                                   |
 * |-------------------|------------------------|--------------------|-----------------------------------------|
 * | payerId           | externalUserId         | payer              |                                         |
 * | merchantName      | merchantName           | merchant           |                                         |
 * | currency          | currency               | token              |                                         |
 * | amountPerPeriod   | approvedAmount         | amountPerPeriod    |                                         |
 * | periodType        | recurringFrequency     | periodSeconds      | enum vs seconds; adapter converts       |
 * | maxPeriods        | max_charges            | maxPeriods         | card side may be advisory only          |
 * | endAt             | validUntil             | endAt              | card side: one_time capped at 7 days    |
 * | maxTotalAmount    | (none)                 | maxTotalAmount     | card rail lacks it → layer ③ enforces   |
 */

export type PeriodType = 'one_time' | 'weekly' | 'monthly' | 'yearly';

export interface SubscriptionTerms {
  // identity
  subscriptionId: string;        // our ID, not the rail's
  payerId: string;               // our user ID
  merchantName: string;
  merchantScope: 'listed';       // subscriptions are always merchant-locked

  // amount — strings only, never floats
  currency: string;              // 'USD'
  amountPerPeriod: string;       // per-period authorization cap

  // cadence
  periodType: PeriodType;
  maxPeriods: number | null;

  // time window
  startAt: string;               // ISO 8601
  endAt: string | null;          // ISO 8601

  // NOT enforced by the card rail — layer ③ validates before every charge
  maxTotalAmount: string | null; // cumulative cap

  // idempotency & versioning
  version: number;               // +1 on every renegotiation
  createdAt: string;
}

export const PERIOD_SECONDS: Record<Exclude<PeriodType, 'one_time'>, number> = {
  weekly: 7 * 24 * 3600,
  monthly: 30 * 24 * 3600,
  yearly: 365 * 24 * 3600,
};

/** ISO timestamp when a given period index becomes chargeable. */
export function periodDueAt(terms: SubscriptionTerms, periodIndex: number): Date {
  const start = new Date(terms.startAt).getTime();
  if (terms.periodType === 'one_time') return new Date(start);
  return new Date(start + periodIndex * PERIOD_SECONDS[terms.periodType] * 1000);
}
