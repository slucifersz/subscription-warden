/**
 * Resume a pending Prava Sandbox subscription after the user has approved it
 * in the browser (test card + OTP + passkey).
 *
 *   resolve the sandbox mandate id (GET /v1/mandates, match by terms)
 *   →  the scheduler charges the period (POST /v1/mandates/{id}/charge mints
 *      TEST credentials)  →  submit to the Mock Merchant (the acquirer)
 *   →  ledger records the outcome
 *
 * Real: agent, warden, scheduler, ledger, sandbox authorization + credential.
 * Mock: the merchant acquirer/processor. No real card, no real funds.
 *
 * Run: npm run demo:prava-sandbox:resume -- --subscription <sub_id>
 */
import readline from 'node:readline/promises';
import { createRail } from '../src/rails/factory.ts';
import { Store } from '../src/ledger/store.ts';
import {
  DEFAULT_CHECKOUT_PORT,
  checkoutUrlFor,
  ensureActive,
  printDecisions,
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
    console.error('usage: npm run demo:prava-sandbox:resume -- --subscription <sub_id>');
    process.exit(2);
  }
  return id;
}

async function main(): Promise<void> {
  const secretKey = process.env.RAIL_SANDBOX_SECRET_KEY;
  if (!secretKey) {
    console.log('[sandbox] BLOCKED: RAIL_SANDBOX_SECRET_KEY is not set — nothing is called. Set it and retry.');
    process.exit(0);
  }

  const subscriptionId = parseSubscriptionArg();
  const store = new Store(STORE_FILE);
  const sub = store.getSubscription(subscriptionId);
  console.log(`[resume] ${subscriptionId}: state=${sub.state}, rail mode=${sub.railMode}`);
  if (sub.state === 'pending' && sub.approvalUrl) {
    console.log(`[resume] approval link (if you still need it): ${sub.approvalUrl}`);
  }

  const rail = createRail('prava-sandbox', {
    checkoutUrl: checkoutUrlFor(DEFAULT_CHECKOUT_PORT),
    checkoutTimeoutMs: 20_000,
    sandboxSecretKey: secretKey,
  });

  // resolve the mandate id from the approved sandbox authorization
  await ensureActive(store, rail, subscriptionId, (m) => console.log(`[resume] ${m}`));

  // confirm before minting a sandbox credential and charging (test funds only)
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(
    `\n[resume] the scheduler will now mint a SANDBOX test credential and charge ` +
    `${sub.terms.amountPerPeriod} ${sub.terms.currency} (no real funds).\n[resume] type "yes" to proceed: `,
  );
  rl.close();
  if (answer.trim().toLowerCase() !== 'yes') {
    console.log('[resume] aborted by user, no charge executed');
    process.exit(0);
  }

  const merchant = await spawnMockMerchant(DEFAULT_CHECKOUT_PORT);
  const record = await runChargeCycle(store, rail, subscriptionId, {
    log: (m) => console.log(`[scheduler] ${m}`),
  });
  printDecisions(store, subscriptionId);
  printLedger(store, subscriptionId);
  merchant.kill();
  console.log(`[resume] outcome: ${record?.status ?? 'timeout'}`);
  process.exit(record?.status === 'success' ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n[resume] ERROR: ${err.message}`);
  process.exit(1);
});
