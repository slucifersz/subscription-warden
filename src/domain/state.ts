/**
 * Layer ② — subscription state machine.
 *
 * Explicit enum, never a boolean. `past_due` is OUR state — the card rail
 * has no equivalent; layer ③ moves subscriptions into it on charge failure.
 *
 *                 pending ──approve──► active
 *                 active ──charge_failed──► past_due
 *                 active ──pause──► paused
 *                 active ──expire──► expired          (endAt reached / periods used up)
 *                 past_due ──retry_succeeded──► active
 *                 paused ──resume──► active
 *                 any non-terminal ──cancel──► cancelled
 *
 * Terms changes never mutate a subscription: renegotiation creates a new
 * version and cancels the old one (handled above this module).
 */

export type SubscriptionState =
  | 'pending'
  | 'active'
  | 'paused'
  | 'past_due'
  | 'cancelled'
  | 'expired';

export type SubscriptionEvent =
  | 'approve'          // user approved (passkey / signature)
  | 'charge_failed'    // a period charge failed (after retry policy decided so)
  | 'retry_succeeded'  // past_due recovered
  | 'pause'
  | 'resume'
  | 'expire'           // endAt reached or maxPeriods exhausted
  | 'cancel';          // user cancelled — allowed from any non-terminal state

export const TERMINAL_STATES: ReadonlySet<SubscriptionState> = new Set(['cancelled', 'expired']);

const TRANSITIONS: Record<SubscriptionState, Partial<Record<SubscriptionEvent, SubscriptionState>>> = {
  pending: { approve: 'active', cancel: 'cancelled' },
  active: {
    charge_failed: 'past_due',
    pause: 'paused',
    expire: 'expired',
    cancel: 'cancelled',
  },
  past_due: { retry_succeeded: 'active', cancel: 'cancelled' },
  paused: { resume: 'active', cancel: 'cancelled' },
  cancelled: {},
  expired: {},
};

export class IllegalTransitionError extends Error {
  constructor(
    public readonly from: SubscriptionState,
    public readonly event: SubscriptionEvent,
  ) {
    super(`illegal transition: ${from} --${event}-->`);
    this.name = 'IllegalTransitionError';
  }
}

export function transition(from: SubscriptionState, event: SubscriptionEvent): SubscriptionState {
  const to = TRANSITIONS[from][event];
  if (!to) throw new IllegalTransitionError(from, event);
  return to;
}

export function canTransition(from: SubscriptionState, event: SubscriptionEvent): boolean {
  return TRANSITIONS[from][event] !== undefined;
}
