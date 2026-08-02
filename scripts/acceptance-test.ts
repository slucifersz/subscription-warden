/**
 * End-to-end acceptance tests on the mock rail + mock merchant.
 *   #1  1.00 USD → paid, ledger success with variance 0.00
 *   #2  1.13 USD → declined → 3 attempts, new reference each → past_due
 *   #3  1.99 USD → timeout → same-reference replays only → past_due
 *   #6  a pending (awaiting-approval) subscription persists to disk and can
 *       be resumed by a fresh process: activation → charge → success
 * (#4/#5 are CLI-level and live in src/rails/prava/adapter.test.ts)
 * Run: npm run test:acceptance
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRail } from '../src/rails/factory.ts';
import { Store } from '../src/ledger/store.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';
import type { PaymentRail } from '../src/rails/index.ts';
import { authorizeSubscription, ensureActive, runChargeCycle, spawnMockMerchant } from './flow.ts';

const PORT = 4244;
const STORE_FILE = new URL('../data/acceptance-store.json', import.meta.url).pathname;

function makeTerms(amount: string): SubscriptionTerms {
  return {
    subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
    payerId: 'user_test',
    merchantName: 'StreamFlix Demo',
    merchantScope: 'listed',
    currency: 'USD',
    amountPerPeriod: amount,
    periodType: 'monthly',
    maxPeriods: 12,
    maxTotalAmount: '50.00',
    startAt: new Date().toISOString(),
    endAt: null,
    version: 1,
    createdAt: new Date().toISOString(),
  };
}

const CYCLE_OPTS = { tickMs: 500, retryDelaysMs: [500, 500, 500], timeoutMs: 60_000 };

fs.rmSync(STORE_FILE, { force: true });
const merchant = await spawnMockMerchant(PORT, true);
const store = new Store(STORE_FILE);
const rail = createRail('mock', {
  checkoutUrl: `http://127.0.0.1:${PORT}/checkout`,
  checkoutTimeoutMs: 1_500,
});

let failures = 0;
const check = (cond: boolean, msg: string) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}: ${msg}`);
  if (!cond) failures++;
};

async function createAndActivate(amount: string): Promise<string> {
  const terms = makeTerms(amount);
  store.createSubscription(terms, 'mock');
  const auth = await rail.createAuthorization(terms);
  if (auth.railAuthId) store.setRailAuthId(terms.subscriptionId, auth.railAuthId);
  await ensureActive(store, rail, terms.subscriptionId);
  return terms.subscriptionId;
}

// ---- #1: 1.00 → paid ----
console.log('\n== #1 paid ==');
{
  const id = await createAndActivate('1.00');
  const rec = await runChargeCycle(store, rail, id, CYCLE_OPTS);
  check(rec?.status === 'success', 'charge settled as success');
  check(rec?.chargedAmount === '1.00' && rec?.variance === '0.00', 'chargedAmount 1.00, variance 0.00');
  check(rec?.railTransactionId?.startsWith('ord_') ?? false, 'merchant order id in ledger');
  check(store.getSubscription(id).state === 'active', 'subscription stays active');
}

// ---- #2: 1.13 → declined ----
console.log('\n== #2 declined ==');
{
  const id = await createAndActivate('1.13');
  await runChargeCycle(store, rail, id, CYCLE_OPTS);
  // let the retry chain finish (record settles per attempt; wait for past_due)
  const deadline = Date.now() + 30_000;
  while (store.getSubscription(id).state !== 'past_due' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
  }
  const recs = store.chargesFor(id);
  check(recs.length === 3, `three attempts (got ${recs.length})`);
  check(new Set(recs.map((r) => r.reference)).size === 3, 'each attempt used a NEW reference');
  check(recs.every((r) => r.status === 'failed' && r.railErrorCode === 'MERCHANT_DECLINED'), 'all attempts failed as MERCHANT_DECLINED');
  check(store.getSubscription(id).state === 'past_due', 'subscription → past_due');
}

// ---- #3: 1.99 → timeout ----
console.log('\n== #3 timeout ==');
{
  const id = await createAndActivate('1.99');
  await runChargeCycle(store, rail, id, { ...CYCLE_OPTS, timeoutMs: 90_000 });
  const recs = store.chargesFor(id);
  check(recs.length === 1, 'exactly one reference ever used (replays, never a new attempt)');
  check(recs[0]?.status === 'failed' && recs[0]?.railErrorCode === 'MERCHANT_TIMEOUT', 'settled as failed/MERCHANT_TIMEOUT after replays');
  check(store.getSubscription(id).state === 'past_due', 'subscription → past_due for manual reconciliation');
}

// ---- #6: pending persists and resumes in a fresh process ----
console.log('\n== #6 pending persistence + resume ==');
{
  const terms = makeTerms('2.00');
  const id = terms.subscriptionId;
  // simulate a live-rail create: approval URL saved, NO rail auth id yet
  store.createSubscription(terms, 'mock');
  store.setApprovalUrl(id, 'https://pay.example-rail.space/approve?sid=ses_test');

  // fresh Store instance = new process reading the same file
  const store2 = new Store(STORE_FILE);
  const reloaded = store2.getSubscription(id);
  check(reloaded.state === 'pending', 'pending state survived reload');
  check(reloaded.approvalUrl === 'https://pay.example-rail.space/approve?sid=ses_test', 'approval URL survived reload');
  check(reloaded.railAuthId === null, 'no rail auth id yet (awaiting approval)');
  check(reloaded.railMode === 'mock', 'rail mode recorded for resume');

  // resume: activation resolves the rail-side id, then the cycle completes
  await ensureActive(store2, rail, id);
  check(store2.getSubscription(id).state === 'active', 'resume: pending → active');
  check(store2.getSubscription(id).railAuthId !== null, 'resume: rail auth id resolved');
  const rec = await runChargeCycle(store2, rail, id, CYCLE_OPTS);
  check(rec?.status === 'success', 'resume: charge settled as success');
}

// ---- #7: a failed authorization must NOT leave a dangling pending ----
console.log('\n== #7 authorization-failure rollback ==');
{
  const terms = makeTerms('3.00');
  const id = terms.subscriptionId;
  store.createSubscription(terms, 'mock');

  // a rail whose authorization creation always fails (e.g. session HTTP 500)
  const failingRail: PaymentRail = {
    async createAuthorization() { throw new Error('session creation failed (HTTP 500)'); },
    async waitForActivation() { throw new Error('unused'); },
    async getAuthorization() { return { status: 'pending', spent: '0.00', chargeCount: 0, renewsAt: null }; },
    async charge() { throw new Error('unused'); },
    async cancelAuthorization() { return { ok: false }; },
    capabilities() { return { nativeRecurring: true, enforcesMaxTotal: false, enforcesMaxCharges: false, fundsReserved: false, minAmount: null }; },
  };

  let threw = false;
  try {
    await authorizeSubscription(store, failingRail, id);
  } catch {
    threw = true;
  }
  check(threw, 'authorization creation error propagates to the caller');
  check(store.getSubscription(id).state === 'cancelled', 'failed authorization → subscription cancelled (not a dangling pending)');
  check(store.getSubscription(id).railAuthId === null, 'no rail auth id persisted on failure');
  check(store.getSubscription(id).sessionId === null, 'no session id persisted on failure');
}

merchant.kill();
console.log(failures === 0 ? '\nACCEPTANCE: ALL PASSED' : `\nACCEPTANCE: ${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
