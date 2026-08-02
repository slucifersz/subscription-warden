/**
 * Export a REAL run of the loop as JSON, then inline that JSON into the
 * static viewer at app/index.html.
 *
 * Nothing here re-implements business logic: it drives the same rail factory,
 * Warden, scheduler and Store as the demos (via scripts/flow.ts) and then
 * serialises whatever the code actually produced — subscription state, the
 * agent decision log, the scheduler's own event log, and the charge ledger.
 * The viewer therefore only ever shows outcomes the system really generated.
 *
 * Four scenarios, all on the mock rail + mock merchant (no external account):
 *   success      1.00 → paid, variance 0.00
 *   declined     1.13 → 3 attempts, a NEW reference each time → past_due
 *   timeout      1.99 → one reference, replayed after unknown outcomes → past_due
 *   renegotiate  authorized 1.00 but the merchant quotes 1.20 → the agent says
 *                RENEGOTIATE, the Warden approves nothing, no charge is created
 *
 * Run: npm run export:run
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createRail } from '../src/rails/factory.ts';
import { createRenewalAgent } from '../src/agent/index.ts';
import { Warden } from '../src/warden/warden.ts';
import { Store, type ChargeRecord, type DecisionRecord, type SubscriptionRow } from '../src/ledger/store.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';
import { ensureActive, runChargeCycle, spawnMockMerchant } from './flow.ts';

const PORT = 4245; // distinct from the demo (4242) and acceptance (4244) ports
const STORE_FILE = new URL('../data/export-store.json', import.meta.url).pathname;
const JSON_OUT = new URL('../data/run-export.json', import.meta.url).pathname;
const HTML_OUT = new URL('../app/index.html', import.meta.url).pathname;
const MERCHANT_NAME = 'StreamFlix Demo';

const MARK_START = '<!-- RUN_DATA:START -->';
const MARK_END = '<!-- RUN_DATA:END -->';

interface Scenario {
  key: string;
  label: string;
  /** what this run is meant to demonstrate — narration only, never data */
  headline: string;
  authorizedAmount: string;
  /** what the merchant asks for this period (differs from authorized only in `renegotiate`) */
  quoteAmount: string;
}

const SCENARIOS: Scenario[] = [
  {
    key: 'success',
    label: 'Success',
    headline: 'The quote matches the authorization: the agent renews, the charge settles, variance is 0.00.',
    authorizedAmount: '1.00',
    quoteAmount: '1.00',
  },
  {
    key: 'declined',
    label: 'Declined',
    headline: 'The merchant declines every attempt. Each retry uses a NEW reference, then the subscription goes past_due.',
    authorizedAmount: '1.13',
    quoteAmount: '1.13',
  },
  {
    key: 'timeout',
    label: 'Unknown outcome',
    headline: 'The merchant never answers. The SAME reference is replayed — never a new one — then a human is asked to reconcile.',
    authorizedAmount: '1.99',
    quoteAmount: '1.99',
  },
  {
    key: 'renegotiate',
    label: 'Price raised',
    headline: 'The merchant raises the price above the authorization. No charge is ever created.',
    authorizedAmount: '1.00',
    quoteAmount: '1.20',
  },
];

interface ScenarioExport {
  key: string;
  label: string;
  headline: string;
  quote: { amount: string; currency: string; merchantName: string };
  subscription: SubscriptionRow;
  decisions: DecisionRecord[];
  charges: ChargeRecord[];
  /** the scheduler's own onEvent output for this subscription, verbatim */
  schedulerLog: string[];
}

function makeTerms(amount: string): SubscriptionTerms {
  return {
    subscriptionId: `sub_${randomUUID().slice(0, 8)}`,
    payerId: 'user_demo',
    merchantName: MERCHANT_NAME,
    merchantScope: 'listed',
    currency: 'USD',
    amountPerPeriod: amount,
    periodType: 'monthly',
    maxPeriods: 12,
    maxTotalAmount: '12.00',
    startAt: new Date().toISOString(),
    endAt: null,
    version: 1,
    createdAt: new Date().toISOString(),
  };
}

async function runScenario(store: Store, rail: ReturnType<typeof createRail>, s: Scenario): Promise<ScenarioExport> {
  const terms = makeTerms(s.authorizedAmount);
  const id = terms.subscriptionId;
  console.log(`\n== ${s.key}: authorized ${s.authorizedAmount}, quoted ${s.quoteAmount} ==`);

  store.createSubscription(terms, 'mock');
  const auth = await rail.createAuthorization(terms);
  if (auth.railAuthId) store.setRailAuthId(id, auth.railAuthId);
  await ensureActive(store, rail, id);

  // renewal decision — the real agent, the real Warden
  const agent = createRenewalAgent(); // deterministic policy (default)
  const warden = new Warden(store, agent);
  const quote = { amount: s.quoteAmount, currency: terms.currency, merchantName: terms.merchantName };
  const outcome = await warden.evaluateRenewal(id, quote);
  console.log(`   [agent:${agent.mode}] ${outcome.decision.toUpperCase()} — approved=${outcome.approved}`);

  const schedulerLog: string[] = [];
  if (outcome.approved) {
    // the scheduler is the only charge initiator; keep ticking until the period
    // settles or the subscription leaves `active` (past_due / expired).
    const log = (m: string) => {
      if (m.includes(id)) schedulerLog.push(m);
      console.log(`   [scheduler] ${m}`);
    };
    for (let round = 0; round < 5; round++) {
      await runChargeCycle(store, rail, id, {
        tickMs: 500,
        retryDelaysMs: [500, 500, 500],
        timeoutMs: 90_000,
        log,
      });
      const settled = store.succeededPeriods(id).has(0);
      if (settled || store.getSubscription(id).state !== 'active') break;
    }
  } else {
    console.log(`   [warden] no charge job created (${outcome.hardConstraint ?? outcome.decision})`);
  }

  const row = store.getSubscription(id);
  console.log(`   final state: ${row.state}`);
  return {
    key: s.key,
    label: s.label,
    headline: s.headline,
    quote,
    subscription: structuredClone(row),
    decisions: store.decisionsFor(id),
    charges: store.chargesFor(id),
    schedulerLog,
  };
}

/** Inline the export into the viewer's data block. */
function injectIntoHtml(payload: unknown): void {
  if (!fs.existsSync(HTML_OUT)) {
    throw new Error(`viewer not found at ${HTML_OUT} — it must exist and contain the ${MARK_START} block`);
  }
  const html = fs.readFileSync(HTML_OUT, 'utf8');
  const start = html.indexOf(MARK_START);
  const end = html.indexOf(MARK_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`could not find the ${MARK_START} … ${MARK_END} data block in ${HTML_OUT}`);
  }
  // escaping "<" keeps a stray "</script" inside the data from closing the tag
  const json = JSON.stringify(payload, null, 2).replace(/</g, '\\u003c');
  const block =
    `${MARK_START}\n` +
    `  <script id="run-data" type="application/json">\n${json}\n  </script>\n  ` +
    `${MARK_END}`;
  fs.writeFileSync(HTML_OUT, html.slice(0, start) + block + html.slice(end + MARK_END.length));
}

async function main(): Promise<void> {
  fs.rmSync(STORE_FILE, { force: true });
  const merchant = await spawnMockMerchant(PORT, true);
  try {
    const store = new Store(STORE_FILE);
    const rail = createRail('mock', {
      checkoutUrl: `http://127.0.0.1:${PORT}/checkout`,
      merchantUrls: { [MERCHANT_NAME]: 'https://streamflix-demo.example.com' },
      checkoutTimeoutMs: 1_500,
    });

    const scenarios: ScenarioExport[] = [];
    for (const s of SCENARIOS) {
      scenarios.push(await runScenario(store, rail, s));
    }

    const payload = {
      generatedAt: new Date().toISOString(),
      railMode: 'mock',
      scenarios,
    };
    fs.writeFileSync(JSON_OUT, JSON.stringify(payload, null, 2));
    injectIntoHtml(payload);
    console.log(`\n[export] ${scenarios.length} scenarios written to data/run-export.json`);
    console.log(`[export] inlined into app/index.html — open it directly in a browser (no server needed)`);
  } finally {
    merchant.kill();
  }
}

main().catch((err) => {
  console.error(`\n[export] ERROR: ${err.message}`);
  process.exit(1);
});
