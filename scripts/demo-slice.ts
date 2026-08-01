/**
 * P0 vertical slice — one subscription, end to end:
 *
 *   hardcoded terms → pending subscription → rail authorization (passkey)
 *   → scheduler picks up period 0 → credentials → merchant checkout
 *   → ledger records the charge (authorized vs charged vs variance)
 *
 * Prerequisites (user, once):
 *   npm install -g @prava-sdk/cli        ← never with sudo
 *   <cli> setup --name "subscription-warden" --platform other
 *   (approve the link in the browser, then `setup poll`)
 *
 * Run: npm run demo
 * The mock merchant is spawned automatically; charges hit it, not a real store.
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline/promises';
import { randomUUID } from 'node:crypto';
import { PravaAdapter } from '../src/rails/prava/adapter.ts';
import { Scheduler } from '../src/ledger/scheduler.ts';
import { Store } from '../src/ledger/store.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';

const CHECKOUT_URL = process.env.MERCHANT_CHECKOUT_URL ?? 'http://127.0.0.1:4242/checkout';
const STORE_FILE = new URL('../data/store.json', import.meta.url).pathname;

const MERCHANT_NAME = 'StreamFlix Demo';
const AMOUNT = process.env.DEMO_AMOUNT ?? '1.00'; // .13 = simulated decline, .99 = simulated timeout

async function main(): Promise<void> {
  // 0. mock merchant as the receiving end of the charge
  const merchant = spawn('npx', ['tsx', new URL('./mock-merchant.ts', import.meta.url).pathname], {
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  process.on('exit', () => merchant.kill());
  await new Promise((r) => setTimeout(r, 1500));

  const store = new Store(STORE_FILE);
  const rail = new PravaAdapter({
    checkoutUrl: CHECKOUT_URL,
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
  store.createSubscription(terms);
  console.log(`\n[slice] subscription ${terms.subscriptionId} created (pending)`);
  console.log(`[slice] terms: ${terms.amountPerPeriod} ${terms.currency}/${terms.periodType}, ` +
    `max ${terms.maxPeriods} periods, cumulative cap ${terms.maxTotalAmount}`);

  // 2. rail authorization — requires the user's passkey in the browser
  const auth = await rail.createAuthorization(terms);
  store.setRailAuthId(terms.subscriptionId, auth.railAuthId);
  console.log(`\n[slice] rail authorization created: ${auth.railAuthId}`);
  if (auth.requiresUserAction) {
    console.log(`[slice] ➜ approve it in your browser now:\n\n    ${auth.approvalUrl ?? '(no URL returned — check the rail CLI output above)'}\n`);
    process.stdout.write('[slice] waiting for approval ');
    const deadline = Date.now() + 10 * 60_000;
    for (;;) {
      const status = await rail.getAuthorization(auth.railAuthId);
      if (status.status === 'active') break;
      if (['cancelled', 'expired'].includes(status.status)) {
        throw new Error(`authorization ended up ${status.status} before activation`);
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for approval (10 min)');
      process.stdout.write('.');
      await new Promise((r) => setTimeout(r, 5000));
    }
    console.log(' approved!');
  }
  store.applyEvent(terms.subscriptionId, 'approve');
  console.log(`[slice] state: pending → active`);

  // 3. hard stop before real money moves (red line: humans confirm charges)
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `\n[slice] the scheduler will now execute a REAL charge of ${AMOUNT} USD against ${MERCHANT_NAME}.\n` +
    `[slice] type "yes" to proceed: `,
  );
  rl.close();
  if (answer.trim().toLowerCase() !== 'yes') {
    console.log('[slice] aborted by user, no charge executed');
    process.exit(0);
  }

  // 4. the scheduler — the only thing allowed to initiate charges
  const scheduler = new Scheduler(store, rail, {
    tickMs: 3000,
    retryDelaysMs: [5_000, 10_000, 15_000], // demo cadence; production is 1/3/7 days
    onEvent: (m) => console.log(`[scheduler] ${m}`),
  });
  scheduler.start();

  // 5. wait for period 0 to settle, then show the ledger row
  const outcome = await new Promise<'success' | 'failed' | 'timeout'>((resolve) => {
    const poll = setInterval(() => {
      const rec = store
        .chargesFor(terms.subscriptionId)
        .find((c) => c.periodIndex === 0 && c.status !== 'pending');
      if (rec) { clearInterval(poll); resolve(rec.status as 'success' | 'failed'); }
    }, 1000);
    setTimeout(() => { clearInterval(poll); resolve('timeout'); }, 120_000);
  });
  scheduler.stop();

  console.log(`\n[slice] ---- ledger for ${terms.subscriptionId} ----`);
  for (const rec of store.chargesFor(terms.subscriptionId)) {
    console.log(JSON.stringify(rec, null, 2));
  }
  console.log(`[slice] subscription state: ${store.getSubscription(terms.subscriptionId).state}`);
  console.log(`[slice] outcome: ${outcome}`);
  merchant.kill();
  process.exit(outcome === 'success' ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n[slice] FATAL: ${err.message}`);
  process.exit(1);
});
