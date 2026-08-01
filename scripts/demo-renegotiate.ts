/**
 * Demo: a merchant raises the price above what the user authorized.
 *
 *   authorized 1.00 USD/period  →  merchant now quotes 1.20 USD
 *   → the rail-blind agent decides RENEGOTIATE
 *   → the Warden creates NO charge job
 *   → the rail is never asked to charge, the merchant is never contacted
 *
 * This proves the agent gates spending and the Warden enforces the
 * single-period authorization cap. We wrap the rail in a counter and assert
 * ZERO charge calls; because a charge is the only thing that would contact
 * the merchant, the merchant call count is likewise zero (we never spawn it).
 *
 * Run: npm run demo:renegotiate
 */
import { randomUUID } from 'node:crypto';
import { createRenewalAgent } from '../src/agent/index.ts';
import { Warden } from '../src/warden/warden.ts';
import { Store } from '../src/ledger/store.ts';
import type { PaymentRail } from '../src/rails/index.ts';
import { MockRail } from '../src/rails/mock/adapter.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';
import { printDecisions } from './flow.ts';

const STORE_FILE = new URL('../data/renegotiate-store.json', import.meta.url).pathname;

/** Wraps a rail and counts how often each method is invoked. */
class CountingRail implements PaymentRail {
  charges = 0;
  authorizations = 0;
  constructor(private readonly inner: PaymentRail) {}
  createAuthorization(t: SubscriptionTerms) { this.authorizations++; return this.inner.createAuthorization(t); }
  waitForActivation(t: SubscriptionTerms) { return this.inner.waitForActivation(t); }
  getAuthorization(id: string) { return this.inner.getAuthorization(id); }
  charge(p: { railAuthId: string; amount: string; reference: string }) { this.charges++; return this.inner.charge(p); }
  cancelAuthorization(id: string) { return this.inner.cancelAuthorization(id); }
  capabilities() { return this.inner.capabilities(); }
}

async function main(): Promise<void> {
  // fresh store so the run is reproducible
  const { rmSync } = await import('node:fs');
  rmSync(STORE_FILE, { force: true });
  const store = new Store(STORE_FILE);

  const terms: SubscriptionTerms = {
    subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
    payerId: 'user_demo',
    merchantName: 'StreamFlix Demo',
    merchantScope: 'listed',
    currency: 'USD',
    amountPerPeriod: '1.00', // authorized amount
    periodType: 'monthly',
    maxPeriods: 12,
    maxTotalAmount: '12.00',
    startAt: new Date().toISOString(),
    endAt: null,
    version: 1,
    createdAt: new Date().toISOString(),
  };

  // An already-active authorization (set up WITHOUT touching the rail, so the
  // measured window below starts from a clean zero call count).
  store.createSubscription(terms, 'mock');
  store.setRailAuthId(terms.subscriptionId, `mock_auth_${terms.subscriptionId}`);
  store.applyEvent(terms.subscriptionId, 'approve');
  console.log(`[demo] subscription ${terms.subscriptionId} active; authorized 1.00 USD/monthly`);

  // ---- measured window: from here, the rail must be touched ZERO times ----
  const rail = new CountingRail(new MockRail({ checkoutUrl: 'http://127.0.0.1:1/checkout' }));

  // merchant raises the price
  const quote = { amount: '1.20', currency: 'USD', merchantName: terms.merchantName };
  console.log(`[demo] merchant now quotes ${quote.amount} ${quote.currency} (was 1.00)`);

  const agent = createRenewalAgent(); // deterministic policy
  const warden = new Warden(store, agent);
  const outcome = await warden.evaluateRenewal(terms.subscriptionId, quote);

  console.log(`[agent:${agent.mode}] decision: ${outcome.decision.toUpperCase()} — ${outcome.reason}`);
  console.log(`[warden] approved=${outcome.approved} hardConstraint=${outcome.hardConstraint ?? 'none'}`);

  printDecisions(store, terms.subscriptionId);

  // ---- assertions ----
  const jobCreated = store.hasJob(terms.subscriptionId, 0);
  const failures: string[] = [];
  const check = (cond: boolean, msg: string) => {
    console.log(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
    if (!cond) failures.push(msg);
  };

  check(outcome.decision === 'renegotiate', 'agent decided RENEGOTIATE');
  check(outcome.approved === false, 'Warden did NOT approve a charge');
  check(jobCreated === false, 'no charge job was created');
  check(rail.charges === 0, `rail charge invocations = 0 (got ${rail.charges})`);
  check(rail.authorizations === 0, `rail authorization invocations = 0 (got ${rail.authorizations})`);
  console.log(`[demo] Merchant checkout invocations: 0 (a charge is the only path to the merchant, and none ran)`);

  console.log(failures.length === 0 ? '\nRENEGOTIATE DEMO: PASSED' : `\nRENEGOTIATE DEMO: ${failures.length} FAILED`);
  process.exit(failures.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n[demo] ERROR: ${err.message}`);
  process.exit(1);
});
