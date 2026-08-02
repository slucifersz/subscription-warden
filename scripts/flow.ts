/**
 * Shared orchestration used by demo-slice, demo-resume and the acceptance
 * tests: activation of a pending subscription and one scheduled charge cycle.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import type { PaymentRail } from '../src/rails/index.ts';
import { Scheduler } from '../src/ledger/scheduler.ts';
import type { ChargeRecord, Store } from '../src/ledger/store.ts';

export const DEFAULT_CHECKOUT_PORT = 4242;

export function checkoutUrlFor(port: number): string {
  return process.env.MERCHANT_CHECKOUT_URL ?? `http://127.0.0.1:${port}/checkout`;
}

/**
 * Create the rail authorization for a pending subscription and persist its
 * ids. If the rail fails to create the authorization, the subscription is
 * moved to `cancelled` instead of being left as a dangling, unrecoverable
 * pending (no session id, no approval URL → impossible to resume). The
 * original error is re-thrown so the caller can report it.
 */
export async function authorizeSubscription(
  store: Store,
  rail: PaymentRail,
  subscriptionId: string,
  log: (m: string) => void = () => {},
): Promise<{ railAuthId: string | null; approvalUrl?: string; sessionId?: string; requiresUserAction: boolean }> {
  const sub = store.getSubscription(subscriptionId);
  let auth: Awaited<ReturnType<PaymentRail['createAuthorization']>>;
  try {
    auth = await rail.createAuthorization(sub.terms);
  } catch (err) {
    // roll the pending subscription back to a clean terminal state so it is
    // never mistaken for something the user can resume.
    store.applyEvent(subscriptionId, 'cancel');
    log(`authorization creation failed → subscription cancelled (no dangling pending): ${(err as Error).message}`);
    throw err;
  }
  if (auth.railAuthId) store.setRailAuthId(subscriptionId, auth.railAuthId);
  if (auth.approvalUrl) store.setApprovalUrl(subscriptionId, auth.approvalUrl);
  if (auth.sessionId) store.setSessionId(subscriptionId, auth.sessionId);
  return auth;
}

/**
 * Bring a subscription from pending to active. For rails that require user
 * action this blocks on the rail's approval polling (the user has already
 * been shown the approval URL).
 */
export async function ensureActive(
  store: Store,
  rail: PaymentRail,
  subscriptionId: string,
  log: (m: string) => void = () => {},
): Promise<void> {
  const sub = store.getSubscription(subscriptionId);
  if (sub.state === 'active') return;
  if (sub.state !== 'pending') {
    throw new Error(`subscription ${subscriptionId} is ${sub.state}, cannot activate`);
  }
  if (!sub.railAuthId) {
    log(`waiting for rail-side approval of ${subscriptionId} ...`);
    const { railAuthId } = await rail.waitForActivation(sub.terms);
    store.setRailAuthId(subscriptionId, railAuthId);
    log(`rail authorization resolved: ${railAuthId}`);
  }
  store.applyEvent(subscriptionId, 'approve');
  log(`state: pending → active`);
}

/**
 * Run the scheduler until period 0 of the subscription is fully settled.
 * A single failed attempt is NOT the end — the scheduler may have queued a
 * retry — so we keep ticking until either the period succeeds, or the whole
 * retry chain is spent and the subscription has left `active` (→ past_due /
 * expired). Returns the final period-0 record, or null on overall timeout.
 */
export async function runChargeCycle(
  store: Store,
  rail: PaymentRail,
  subscriptionId: string,
  opts: { tickMs?: number; retryDelaysMs?: number[]; timeoutMs?: number; log?: (m: string) => void } = {},
): Promise<ChargeRecord | null> {
  const scheduler = new Scheduler(store, rail, {
    tickMs: opts.tickMs ?? 2000,
    retryDelaysMs: opts.retryDelaysMs ?? [5_000, 10_000, 15_000], // demo cadence; production is 1/3/7 days
    onEvent: opts.log,
  });
  scheduler.start();
  try {
    const deadline = Date.now() + (opts.timeoutMs ?? 120_000);
    while (Date.now() < deadline) {
      const period0 = store.chargesFor(subscriptionId).filter((c) => c.periodIndex === 0);
      const success = period0.find((c) => c.status === 'success');
      if (success) return success;
      // subscription off `active` (past_due/expired/cancelled) → no further
      // attempts will run for this period; return the last settled record
      if (store.getSubscription(subscriptionId).state !== 'active') {
        const settled = period0.filter((c) => c.status !== 'pending');
        return settled.length ? settled[settled.length - 1]! : null;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  } finally {
    scheduler.stop();
  }
}

/** Spawn the mock merchant and wait until it answers. */
export async function spawnMockMerchant(port: number, quiet = false): Promise<ChildProcess> {
  const child = spawn('npx', ['tsx', new URL('./mock-merchant.ts', import.meta.url).pathname], {
    stdio: quiet ? 'ignore' : ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, MOCK_MERCHANT_PORT: String(port) },
  });
  process.on('exit', () => child.kill());
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);
      return child;
    } catch {
      if (Date.now() > deadline) throw new Error('mock merchant did not start in time');
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

export function printLedger(store: Store, subscriptionId: string): void {
  console.log(`\n---- ledger for ${subscriptionId} ----`);
  for (const rec of store.chargesFor(subscriptionId)) {
    console.log(JSON.stringify(rec, null, 2));
  }
  console.log(`subscription state: ${store.getSubscription(subscriptionId).state}`);
}

export function printDecisions(store: Store, subscriptionId: string): void {
  console.log(`\n---- agent decision log for ${subscriptionId} ----`);
  for (const d of store.decisionsFor(subscriptionId)) {
    console.log(JSON.stringify(d, null, 2));
  }
}
