/**
 * Resume a subscription whose rail authorization was pending user approval:
 * poll the rail until approved, resolve the mandate id, then run the normal
 * scheduled charge cycle (credentials → merchant checkout → ledger).
 *
 * Run: npm run demo:resume -- --subscription <sub_id>
 * The rail mode is taken from the stored subscription (override: RAIL_MODE).
 */
import readline from 'node:readline/promises';
import { createRail } from '../src/rails/factory.ts';
import { Store } from '../src/ledger/store.ts';
import {
  DEFAULT_CHECKOUT_PORT,
  checkoutUrlFor,
  ensureActive,
  printLedger,
  runChargeCycle,
  spawnMockMerchant,
} from './flow.ts';

const STORE_FILE = new URL('../data/store.json', import.meta.url).pathname;

function parseSubscriptionArg(): string {
  const argv = process.argv.slice(2);
  const flagIdx = argv.indexOf('--subscription');
  const id = flagIdx !== -1 ? argv[flagIdx + 1] : argv.find((a) => a.startsWith('sub_'));
  if (!id) {
    console.error('usage: npm run demo:resume -- --subscription <sub_id>');
    process.exit(2);
  }
  return id;
}

async function main(): Promise<void> {
  const subscriptionId = parseSubscriptionArg();
  const store = new Store(STORE_FILE);
  const sub = store.getSubscription(subscriptionId);

  const railMode = process.env.RAIL_MODE ?? sub.railMode;
  const rail = createRail(railMode, {
    checkoutUrl: checkoutUrlFor(DEFAULT_CHECKOUT_PORT),
    merchantUrls: { [sub.terms.merchantName]: 'https://streamflix-demo.example.com' },
    checkoutTimeoutMs: 15_000,
  });

  console.log(`[resume] ${subscriptionId}: state=${sub.state}, rail mode=${railMode}`);
  if (sub.state === 'pending' && sub.approvalUrl && !sub.railAuthId) {
    console.log(`[resume] approval link (in case you still need it): ${sub.approvalUrl}`);
  }

  // poll rail → resolve mandate id → pending → active
  await ensureActive(store, rail, subscriptionId, (m) => console.log(`[resume] ${m}`));

  // hard stop before real money moves (red line: humans confirm real charges)
  if (railMode !== 'mock') {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(
      `\n[resume] the scheduler will now execute a REAL charge of ` +
      `${sub.terms.amountPerPeriod} ${sub.terms.currency} against ${sub.terms.merchantName}.\n` +
      `[resume] type "yes" to proceed: `,
    );
    rl.close();
    if (answer.trim().toLowerCase() !== 'yes') {
      console.log('[resume] aborted by user, no charge executed');
      process.exit(0);
    }
  }

  const merchant = await spawnMockMerchant(DEFAULT_CHECKOUT_PORT);
  const record = await runChargeCycle(store, rail, subscriptionId, {
    log: (m) => console.log(`[scheduler] ${m}`),
  });
  printLedger(store, subscriptionId);
  merchant.kill();
  console.log(`[resume] outcome: ${record?.status ?? 'timeout'}`);
  process.exit(record?.status === 'success' ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n[resume] ERROR: ${err.message}`);
  process.exit(1);
});
