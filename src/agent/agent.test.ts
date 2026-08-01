/**
 * Deterministic policy-agent decisions + decision-log redaction.
 * No network: the policy agent is fully offline.
 * Run via: npm run test:agent  (which also runs the portability test)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DeterministicPolicyAgent } from './policy.ts';
import type { RenewalFacts } from './types.ts';
import { Store } from '../ledger/store.ts';

const agent = new DeterministicPolicyAgent();

function facts(overrides: Partial<RenewalFacts> = {}): RenewalFacts {
  return {
    subscriptionId: 'sub_test',
    state: 'active',
    quoteAmount: '1.00',
    authorizedAmount: '1.00',
    currency: 'USD',
    quotedMerchant: 'StreamFlix Demo',
    authorizedMerchant: 'StreamFlix Demo',
    cumulativeSpent: '0.00',
    maxTotalAmount: '12.00',
    periodsUsed: 0,
    maxPeriods: 12,
    consecutiveFailures: 0,
    lastErrorCode: null,
    ...overrides,
  };
}

function decideSync(f: RenewalFacts) {
  const r = agent.decide(f);
  assert.ok(!(r instanceof Promise), 'policy agent is synchronous');
  return r;
}

// ---- every decision branch ----
{
  const cases: Array<[string, RenewalFacts, string]> = [
    ['renew when quote matches authority within caps', facts(), 'renew'],
    ['renew when quote is cheaper than authorized', facts({ quoteAmount: '0.50' }), 'renew'],
    ['renegotiate when merchant raises the price', facts({ quoteAmount: '1.20' }), 'renegotiate'],
    ['renegotiate when quote merchant differs', facts({ quotedMerchant: 'Someone Else' }), 'renegotiate'],
    ['renegotiate when renewal would breach the cumulative cap',
      facts({ cumulativeSpent: '11.50', quoteAmount: '1.00', maxTotalAmount: '12.00' }), 'renegotiate'],
    ['cancel when all periods are used', facts({ periodsUsed: 12, maxPeriods: 12 }), 'cancel'],
    ['cancel when the subscription is already cancelled', facts({ state: 'cancelled' }), 'cancel'],
    ['pause when the subscription is paused', facts({ state: 'paused' }), 'pause'],
    ['retry a recoverable past_due failure',
      facts({ state: 'past_due', lastErrorCode: 'MERCHANT_DECLINED', consecutiveFailures: 1 }), 'retry'],
    ['escalate a non-retryable past_due failure',
      facts({ state: 'past_due', lastErrorCode: 'AMOUNT_LIMIT_EXCEEDED', consecutiveFailures: 1 }), 'escalate'],
    ['escalate once the retry limit is reached',
      facts({ state: 'past_due', lastErrorCode: 'MERCHANT_DECLINED', consecutiveFailures: 3 }), 'escalate'],
  ];

  for (const [name, f, expected] of cases) {
    const r = decideSync(f);
    assert.equal(r.decision, expected, `${name} → ${expected} (got ${r.decision})`);
    assert.ok(r.reason.length > 0, `${name}: has a rationale`);
  }
  console.log(`agent: ${cases.length} deterministic policy branches correct`);
}

// ---- decisions are deterministic (same facts → same output) ----
{
  const f = facts({ quoteAmount: '1.20' });
  assert.deepEqual(decideSync(f), decideSync(f), 'same facts yield identical decisions');
  console.log('agent: decisions are deterministic');
}

// ---- decision log NEVER persists a secret ----
{
  const FILE = new URL('../../data/agent-test-store.json', import.meta.url).pathname;
  fs.rmSync(FILE, { force: true });
  const store = new Store(FILE);

  // a well-behaved facts object plus planted secrets that must be scrubbed
  const dirtyFacts = {
    ...facts(),
    token: '4111111111111111',
    cvv: '123',
    passkey: 'pk_live_should_never_persist',
    cardNumber: '4111111111111111',
    apiKey: 'sk-secret',
    cryptogram: 'ABC123',
  } as unknown as Record<string, unknown>;

  store.logDecision({
    subscriptionId: 'sub_test',
    decision: 'renew',
    reason: 'test',
    approved: true,
    hardConstraint: null,
    agentMode: 'policy',
    facts: dirtyFacts,
    createdAt: new Date().toISOString(),
  });

  const raw = fs.readFileSync(FILE, 'utf8');
  for (const secret of ['4111111111111111', 'pk_live_should_never_persist', 'sk-secret', 'ABC123']) {
    assert.ok(!raw.includes(secret), `secret value "${secret}" must NOT be in the decision log`);
  }
  const logged = store.decisionsFor('sub_test')[0]!;
  // legitimate authorization facts are preserved
  assert.equal(logged.facts.authorizedAmount, '1.00', 'authorizedAmount survives redaction');
  assert.equal(logged.facts.authorizedMerchant, 'StreamFlix Demo', 'authorizedMerchant survives redaction');
  fs.rmSync(FILE, { force: true });
  console.log('agent: decision log redacts card/token/cvv/passkey/key, keeps authorization facts');
}

console.log('agent: all assertions passed');
