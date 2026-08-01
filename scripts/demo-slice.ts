/**
 * P0 vertical slice — one subscription, end to end:
 *
 *   hardcoded terms → pending subscription → rail authorization
 *   → scheduler picks up period 0 → credentials → merchant checkout
 *   → ledger records the charge (authorized vs charged vs variance)
 *
 * Modes (RAIL_MODE, default "mock"):
 *   mock — no external calls; the whole loop completes unattended against
 *          the mock merchant. Amount endings simulate outcomes:
 *          .13 declined, .99 timeout, anything else paid.
 *   live rail — the rail's approval is asynchronous: this script creates
 *          the authorization, prints the approval link, saves the
 *          subscription as pending and EXITS. After approving in the
 *          browser, continue with:
 *              npm run demo:resume -- --subscription <id>
 *
 * Run: npm run demo            (mock)
 *      RAIL_MODE=<rail> npm run demo   (live)
 */
import { randomUUID } from 'node:crypto';
import { createRail } from '../src/rails/factory.ts';
import { Store } from '../src/ledger/store.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';
import {
  DEFAULT_CHECKOUT_PORT,
  checkoutUrlFor,
  ensureActive,
  printLedger,
  runChargeCycle,
  spawnMockMerchant,
} from './flow.ts';

const RAIL_MODE = process.env.RAIL_MODE ?? 'mock';
const STORE_FILE = new URL('../data/store.json', import.meta.url).pathname;
const MERCHANT_NAME = 'StreamFlix Demo';
const AMOUNT = process.env.DEMO_AMOUNT ?? '1.00'; // .13 = declined, .99 = timeout (mock merchant)

async function main(): Promise<void> {
  const store = new Store(STORE_FILE);
  const rail = createRail(RAIL_MODE, {
    checkoutUrl: checkoutUrlFor(DEFAULT_CHECKOUT_PORT),
    merchantUrls: { [MERCHANT_NAME]: 'https://streamflix-demo.example.com' },
    checkoutTimeoutMs: 15_000,
  });

  // 1. hardcoded subscription terms (layer ② object, rail-agnostic)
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
  store.createSubscription(terms, RAIL_MODE);
  console.log(`[slice] subscription ${terms.subscriptionId} created (pending, rail mode: ${RAIL_MODE})`);
  console.log(`[slice] terms: ${terms.amountPerPeriod} ${terms.currency}/${terms.periodType}, ` +
    `max ${terms.maxPeriods} periods, cumulative cap ${terms.maxTotalAmount}`);

  // 2. rail authorization — may resolve now (mock) or need the user (live)
  const auth = await rail.createAuthorization(terms);
  if (auth.railAuthId) store.setRailAuthId(terms.subscriptionId, auth.railAuthId);
  if (auth.approvalUrl) store.setApprovalUrl(terms.subscriptionId, auth.approvalUrl);
  if (auth.sessionId) store.setSessionId(terms.subscriptionId, auth.sessionId);

  if (auth.requiresUserAction) {
    // asynchronous approval: no mandate id yet — that is NORMAL, not fatal.
    console.log(`\n[slice] authorization is awaiting your approval. Open this in your browser:`);
    console.log(`\n    ${auth.approvalUrl ?? '(no URL found — check the rail CLI output above)'}\n`);
    console.log(`[slice] subscription saved as pending. After approving, continue with:`);
    console.log(`\n    RAIL_MODE=${RAIL_MODE} npm run demo:resume -- --subscription ${terms.subscriptionId}\n`);
    return;
  }

  // 3. synchronous rail (mock): activate and run the full loop right away
  await ensureActive(store, rail, terms.subscriptionId, (m) => console.log(`[slice] ${m}`));

  const merchant = await spawnMockMerchant(DEFAULT_CHECKOUT_PORT);
  const record = await runChargeCycle(store, rail, terms.subscriptionId, {
    tickMs: 2000,
    retryDelaysMs: [3_000, 5_000, 8_000],
    log: (m) => console.log(`[scheduler] ${m}`),
  });
  printLedger(store, terms.subscriptionId);
  merchant.kill();
  console.log(`[slice] outcome: ${record?.status ?? 'timeout'}`);
  process.exit(record?.status === 'success' ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n[slice] ERROR: ${err.message}`);
  process.exit(1);
});
