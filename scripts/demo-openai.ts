/**
 * Demo: the same vertical slice as `npm run demo`, but the renewal DECISION is
 * made by an OpenAI model instead of the deterministic policy.
 *
 *   hardcoded terms → mock rail authorization → OpenAI agent decides
 *   → Warden enforces the authorization boundaries → scheduler charges
 *   → ledger records authorized vs charged vs variance
 *
 * Only layer ① changes. The rail is pinned to `mock`, so the whole loop still
 * completes unattended with no external payment account: the only outbound call
 * is the model call itself.
 *
 * The model sees ONLY rail-agnostic `RenewalFacts` — amounts, counts,
 * subscription state, failure history. No card, token, CVV, passkey or API key
 * exists in that type, so none can be sent to the model. Whatever the model
 * answers is still checked by the Warden, and any decision outside our enum
 * falls back to `escalate`.
 *
 * Run: OPENAI_API_KEY=sk-... npm run demo:openai
 *      (without a key the script prints how to set one and exits 0)
 */
import { randomUUID } from 'node:crypto';
import { createRail } from '../src/rails/factory.ts';
import { OpenAiRenewalAgent } from '../src/agent/openai.ts';
import { Warden } from '../src/warden/warden.ts';
import { Store } from '../src/ledger/store.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';
import {
  DEFAULT_CHECKOUT_PORT,
  checkoutUrlFor,
  ensureActive,
  printDecisions,
  printLedger,
  runChargeCycle,
  spawnMockMerchant,
} from './flow.ts';

const RAIL_MODE = 'mock'; // pinned: this demo isolates the agent, not the rail
const STORE_FILE = new URL('../data/openai-store.json', import.meta.url).pathname;
const MERCHANT_NAME = 'StreamFlix Demo';
const AMOUNT = process.env.DEMO_AMOUNT ?? '1.00'; // .13 = declined, .99 = timeout (mock merchant)

async function main(): Promise<void> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    console.log('[openai-demo] OPENAI_API_KEY not set — this demo needs a real key to show the OpenAI-backed agent.');
    console.log('[openai-demo] Set OPENAI_API_KEY and re-run: OPENAI_API_KEY=sk-... npm run demo:openai');
    console.log('[openai-demo] (the offline default-agent demo needs no key: npm run demo)');
    process.exit(0); // no key → clean exit, no network call, not an error
  }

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
  console.log(`[openai-demo] subscription ${terms.subscriptionId} created (pending, rail mode: ${RAIL_MODE})`);
  console.log(`[openai-demo] terms: ${terms.amountPerPeriod} ${terms.currency}/${terms.periodType}, ` +
    `max ${terms.maxPeriods} periods, cumulative cap ${terms.maxTotalAmount}`);

  // 2. rail authorization — the mock rail activates synchronously
  const auth = await rail.createAuthorization(terms);
  if (auth.railAuthId) store.setRailAuthId(terms.subscriptionId, auth.railAuthId);
  if (auth.sessionId) store.setSessionId(terms.subscriptionId, auth.sessionId);
  await ensureActive(store, rail, terms.subscriptionId, (m) => console.log(`[openai-demo] ${m}`));

  // 3. renewal decision — made by the MODEL, enforced by the Warden
  const agent = new OpenAiRenewalAgent({ apiKey, model: process.env.OPENAI_MODEL });
  const warden = new Warden(store, agent);
  const quote = { amount: AMOUNT, currency: terms.currency, merchantName: terms.merchantName };
  console.log(`[warden] merchant quote for this period: ${quote.amount} ${quote.currency}`);
  console.log(`[agent:${agent.mode}] asking the model to decide (model: ${process.env.OPENAI_MODEL ?? 'gpt-4o-mini'})`);
  console.log(`[agent:${agent.mode}] the model receives ONLY rail-agnostic facts — RenewalFacts carries no ` +
    `card, token, CVV, passkey or API key, so no credential can reach the model`);

  const outcome = await warden.evaluateRenewal(terms.subscriptionId, quote);
  console.log(`[agent:${agent.mode}] decision: ${outcome.decision.toUpperCase()} — ${outcome.reason}`);
  console.log(`[agent:${agent.mode}] this decision came from the model, not from the deterministic policy`);
  console.log(`[warden] approved=${outcome.approved} hardConstraint=${outcome.hardConstraint ?? 'none'} ` +
    `(boundaries are enforced by the Warden regardless of what the model said)`);

  if (!outcome.approved) {
    console.log(`[warden] charge NOT approved (decision=${outcome.decision}); no job will be created`);
    printDecisions(store, terms.subscriptionId);
    process.exit(0);
  }
  console.log(`[warden] approved — handing off to the scheduler (the only charge initiator)`);

  // 4. the scheduler charges the approved period
  const merchant = await spawnMockMerchant(DEFAULT_CHECKOUT_PORT);
  const record = await runChargeCycle(store, rail, terms.subscriptionId, {
    tickMs: 2000,
    retryDelaysMs: [3_000, 5_000, 8_000],
    log: (m) => console.log(`[scheduler] ${m}`),
  });
  printDecisions(store, terms.subscriptionId);
  printLedger(store, terms.subscriptionId);
  merchant.kill();
  console.log(`[openai-demo] outcome: ${record?.status ?? 'timeout'}`);
  process.exit(record?.status === 'success' ? 0 : 1);
}

main().catch((err) => {
  console.error(`\n[openai-demo] ERROR: ${err.message}`);
  process.exit(1);
});
