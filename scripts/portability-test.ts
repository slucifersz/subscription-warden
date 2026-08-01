/**
 * Portability guarantee: the core (agent + domain + ledger + scheduler +
 * warden) must not depend on the Prava adapter. If the Prava directory were
 * deleted post-hackathon, the system must still run against any other rail.
 *
 * Two checks:
 *   A. STATIC  — no file under agent/domain/ledger/warden references the
 *      vendor or imports the vendor adapter; the agent imports no rail at all.
 *   B. RUNTIME — build the whole core against a local stub rail (NOT Prava,
 *      no network) and drive a full charge to success.
 *
 * Run via: npm run test:agent
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/ledger/store.ts';
import { Scheduler } from '../src/ledger/scheduler.ts';
import { Warden } from '../src/warden/warden.ts';
import { createRenewalAgent } from '../src/agent/index.ts';
import type { PaymentRail, ChargeResult, AuthorizationStatus, RailCapabilities } from '../src/rails/index.ts';
import type { SubscriptionTerms } from '../src/domain/terms.ts';

const SRC = fileURLToPath(new URL('../src', import.meta.url));

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

// ---- A. static independence ----
{
  const CORE_DIRS = ['agent', 'domain', 'ledger', 'warden'];
  let checked = 0;
  for (const d of CORE_DIRS) {
    for (const file of walk(path.join(SRC, d))) {
      if (!file.endsWith('.ts')) continue;
      const text = fs.readFileSync(file, 'utf8');
      checked++;
      assert.ok(!/prava/i.test(text), `${path.relative(SRC, file)} must not mention the vendor`);
      assert.ok(!/rails\/prava/.test(text), `${path.relative(SRC, file)} must not import the vendor adapter`);
      if (d === 'agent') {
        assert.ok(!/from ['"][^'"]*rails/.test(text), `agent file ${path.relative(SRC, file)} must not import any rail`);
      }
    }
  }
  console.log(`portability: ${checked} core files are free of any vendor/adapter dependency`);
}

// ---- B. runtime independence: core + a stub rail, no Prava, no network ----
class StubRail implements PaymentRail {
  async createAuthorization(t: SubscriptionTerms) {
    return { railAuthId: `stub_${t.subscriptionId}`, requiresUserAction: false };
  }
  async waitForActivation(t: SubscriptionTerms) { return { railAuthId: `stub_${t.subscriptionId}` }; }
  async getAuthorization(): Promise<AuthorizationStatus> {
    return { status: 'active', spent: '0.00', chargeCount: 0, renewsAt: null };
  }
  async charge(p: { amount: string; reference: string }): Promise<ChargeResult> {
    return { ok: true, transactionId: `stub_tx_${p.reference}`, chargedAmount: p.amount, errorCode: null, errorMessage: null, deduplicated: false };
  }
  async cancelAuthorization() { return { ok: true }; }
  capabilities(): RailCapabilities {
    return { nativeRecurring: true, enforcesMaxTotal: false, enforcesMaxCharges: false, fundsReserved: false, minAmount: null };
  }
}

{
  const FILE = fileURLToPath(new URL('../data/portability-store.json', import.meta.url));
  fs.rmSync(FILE, { force: true });
  const store = new Store(FILE);
  const rail = new StubRail();

  const terms: SubscriptionTerms = {
    subscriptionId: 'sub_port',
    payerId: 'user_port',
    merchantName: 'AnyMerchant',
    merchantScope: 'listed',
    currency: 'USD',
    amountPerPeriod: '2.00',
    periodType: 'monthly',
    maxPeriods: 12,
    maxTotalAmount: '24.00',
    startAt: new Date(Date.now() - 60_000).toISOString(),
    endAt: null,
    version: 1,
    createdAt: new Date().toISOString(),
  };

  // authorize + activate through the interface (not the vendor adapter)
  store.createSubscription(terms, 'stub');
  const auth = await rail.createAuthorization(terms);
  store.setRailAuthId(terms.subscriptionId, auth.railAuthId!);
  store.applyEvent(terms.subscriptionId, 'approve');

  // agent decides, warden enforces — all rail-blind
  const warden = new Warden(store, createRenewalAgent('policy'));
  const outcome = await warden.evaluateRenewal(terms.subscriptionId, { amount: '2.00', currency: 'USD', merchantName: 'AnyMerchant' });
  assert.equal(outcome.decision, 'renew', 'agent renews within authority');
  assert.equal(outcome.approved, true, 'warden approves');

  // scheduler charges via the stub rail
  const scheduler = new Scheduler(store, rail, { retryDelaysMs: [1000] });
  for (let i = 0; i < 3; i++) {
    await scheduler.tick();
    if (store.chargesFor(terms.subscriptionId).some((c) => c.status === 'success')) break;
  }

  const rec = store.chargesFor(terms.subscriptionId).find((c) => c.periodIndex === 0);
  assert.equal(rec?.status, 'success', 'core charges successfully with a non-Prava rail');
  assert.equal(rec?.chargedAmount, '2.00', 'charged the authorized amount');
  console.log('portability: full core loop runs to success against a stub rail (no Prava)');
}

console.log('portability: all assertions passed');
