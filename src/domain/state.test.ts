/**
 * State machine tests — the one place tests are worth it (SPEC §2.3).
 * Run: npm run test:state
 */
import assert from 'node:assert/strict';
import {
  transition,
  canTransition,
  IllegalTransitionError,
  TERMINAL_STATES,
  type SubscriptionState,
  type SubscriptionEvent,
} from './state.ts';

const ALL_STATES: SubscriptionState[] = ['pending', 'active', 'paused', 'past_due', 'cancelled', 'expired'];
const ALL_EVENTS: SubscriptionEvent[] = ['approve', 'charge_failed', 'retry_succeeded', 'pause', 'resume', 'expire', 'cancel'];

// every edge in SPEC §2.3
assert.equal(transition('pending', 'approve'), 'active');
assert.equal(transition('active', 'charge_failed'), 'past_due');
assert.equal(transition('active', 'pause'), 'paused');
assert.equal(transition('active', 'expire'), 'expired');
assert.equal(transition('past_due', 'retry_succeeded'), 'active');
assert.equal(transition('paused', 'resume'), 'active');

// cancel is allowed from every non-terminal state, nothing else from terminals
for (const s of ALL_STATES) {
  if (TERMINAL_STATES.has(s)) {
    for (const e of ALL_EVENTS) {
      assert.equal(canTransition(s, e), false, `${s} must accept no events, got ${e}`);
    }
  } else {
    assert.equal(transition(s, 'cancel'), 'cancelled');
  }
}

// a sample of illegal edges throws the typed error
for (const [s, e] of [
  ['pending', 'charge_failed'],
  ['pending', 'expire'],
  ['active', 'approve'],
  ['active', 'retry_succeeded'],
  ['past_due', 'pause'],
  ['past_due', 'expire'],
  ['paused', 'charge_failed'],
  ['cancelled', 'cancel'],
  ['expired', 'approve'],
] as const) {
  assert.throws(() => transition(s, e), IllegalTransitionError, `${s} --${e}--> must throw`);
}

// all six states are reachable from pending
const reachable = new Set<SubscriptionState>(['pending']);
let grew = true;
while (grew) {
  grew = false;
  for (const s of [...reachable]) {
    for (const e of ALL_EVENTS) {
      if (canTransition(s, e)) {
        const to = transition(s, e);
        if (!reachable.has(to)) { reachable.add(to); grew = true; }
      }
    }
  }
}
assert.deepEqual([...reachable].sort(), [...ALL_STATES].sort(), 'all states reachable');

console.log('state machine: all assertions passed');
