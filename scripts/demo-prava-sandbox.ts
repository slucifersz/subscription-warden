/**
 * Demo: create a REAL Prava Sandbox authorization (test credentials, no real
 * funds), gated by the rail-blind agent + Warden.
 *
 *   Agent decides RENEW  →  Warden enforces authorization boundaries
 *   →  create sandbox mandate session (POST /v1/sessions)
 *   →  save pending_approval + session id  →  print the sandbox approval URL
 *   →  the USER approves in the browser (test card + OTP 456789 + passkey)
 *   →  continue with:  npm run demo:prava-sandbox:resume -- --subscription <id>
 *
 * SAFETY: makes NO network call unless RAIL_SANDBOX_SECRET_KEY is set. It never
 * touches Prava Live and never moves real money.
 *
 * Run: npm run demo:prava-sandbox
 */
import { randomUUID } from 'node:crypto';
import { createRail } from '../src/rails/factory.ts';
import { createRenewalAgent } from '../src/agent/index.ts';
import { Warden } from '../src/warden/warden.ts';
import { Store } from '../src/ledger/store.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';
import { DEFAULT_CHECKOUT_PORT, authorizeSubscription, checkoutUrlFor, printDecisions } from './flow.ts';

const STORE_FILE = new URL('../data/store.json', import.meta.url).pathname;
const MERCHANT_NAME = 'StreamFlix Demo';
const AMOUNT = process.env.DEMO_AMOUNT ?? '1.00';

async function main(): Promise<void> {
  const secretKey = process.env.RAIL_SANDBOX_SECRET_KEY;
  if (!secretKey) {
    console.log('[sandbox] BLOCKED: RAIL_SANDBOX_SECRET_KEY is not set.');
    console.log('[sandbox] This demo makes NO network call without a sandbox key.');
    console.log('[sandbox] To run it for real:');
    console.log('[sandbox]   1. create sandbox keys at the rail dashboard (sk_test_...)');
    console.log('[sandbox]   2. export RAIL_SANDBOX_SECRET_KEY=sk_test_...');
    console.log('[sandbox]   3. re-run: npm run demo:prava-sandbox');
    console.log('[sandbox] See docs/PRAVA_SANDBOX_IMPLEMENTATION.md for the full flow.');
    process.exit(0);
  }

  const store = new Store(STORE_FILE);
  const terms: SubscriptionTerms = {
    subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
    payerId: 'user_demo',
    merchantName: MERCHANT_NAME,
    merchantScope: 'listed',
    currency: 'USD',
    amountPerPeriod: AMOUNT,
    periodType: 'monthly',
    maxPeriods: 12,
    maxTotalAmount: '12.00',
    startAt: new Date().toISOString(),
    endAt: null,
    version: 1,
    createdAt: new Date().toISOString(),
  };
  store.createSubscription(terms, 'prava-sandbox');
  console.log(`[sandbox] subscription ${terms.subscriptionId} created (pending)`);

  // 1. agent decides, Warden enforces — BEFORE any authorization is created
  const agent = createRenewalAgent();
  const warden = new Warden(store, agent);
  const outcome = await warden.evaluateRenewal(terms.subscriptionId, {
    amount: AMOUNT, currency: terms.currency, merchantName: terms.merchantName,
  });
  console.log(`[agent:${agent.mode}] decision: ${outcome.decision.toUpperCase()} — ${outcome.reason}`);
  if (!outcome.approved) {
    console.log(`[warden] not approved (decision=${outcome.decision}); no authorization will be created`);
    printDecisions(store, terms.subscriptionId);
    process.exit(0);
  }

  // 2. create the REAL sandbox authorization (mandate-setup session).
  //    On failure the subscription is rolled back (cancelled), never left as a
  //    dangling pending that cannot be resumed.
  const rail = createRail('prava-sandbox', {
    checkoutUrl: checkoutUrlFor(DEFAULT_CHECKOUT_PORT),
    checkoutTimeoutMs: 20_000,
    sandboxSecretKey: secretKey,
  });
  let auth;
  try {
    auth = await authorizeSubscription(store, rail, terms.subscriptionId, (m) => console.log(`[sandbox] ${m}`));
  } catch (err) {
    console.error(`[sandbox] ERROR: could not create the sandbox authorization: ${(err as Error).message}`);
    console.log(`[sandbox] subscription ${terms.subscriptionId} was cancelled — no unrecoverable pending was left behind.`);
    process.exit(1);
  }

  console.log(`\n[sandbox] approval required. Open this in your browser and approve with a TEST card:`);
  console.log(`\n    ${auth.approvalUrl ?? '(no approval URL returned)'}\n`);
  console.log(`[sandbox] use a sandbox test card, OTP 456789, and the passkey (real WebAuthn).`);
  console.log(`[sandbox] subscription saved as pending. After approving, continue with:`);
  console.log(`\n    npm run demo:prava-sandbox:resume -- --subscription ${terms.subscriptionId}\n`);
  printDecisions(store, terms.subscriptionId);
  process.exit(0);
}

main().catch((err) => {
  console.error(`\n[sandbox] ERROR: ${err.message}`);
  process.exit(1);
});
