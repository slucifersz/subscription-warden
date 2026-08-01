/**
 * Layer ③ — the scheduler is the ONLY thing that initiates charges.
 * UI buttons and agents may only enqueue jobs; this loop consumes them.
 * (Mirrors the keeper model of the on-chain rail.)
 *
 * Idempotency contract (reference = subscriptionId:periodIndex:attempt):
 *   - outcome UNKNOWN (timeout)  → replay the SAME reference (safe: a rail
 *     that already processed it returns the original result, deduplicated)
 *   - explicit failure           → attempt + 1, NEW reference (the rail
 *     clears the idempotency key on failure — replaying a failed reference
 *     would create a brand-new charge)
 *   - AMOUNT_LIMIT_EXCEEDED / MERCHANT_MISMATCH / AUTH_NOT_ACTIVE
 *                                → never retry, subscription → past_due
 *   - CREDENTIAL_UNAVAILABLE     → transient, retry up to 3 attempts
 */
import type { PaymentRail } from '../rails/index.ts';
import { periodDueAt } from '../domain/terms.ts';
import { addAmounts, compareAmounts, subtractAmounts } from '../domain/money.ts';
import type { ChargeJob, Store } from './store.ts';

// production cadence: retry on day 1 / 3 / 7 after a failure (SPEC §3.3);
// demos override with seconds via `retryDelaysMs`
export const DEFAULT_RETRY_DELAYS_MS = [1, 3, 7].map((d) => d * 24 * 3600 * 1000);
const MAX_ATTEMPTS = 3;
const MAX_UNKNOWN_REPLAYS = 3;

export interface SchedulerOptions {
  tickMs?: number;
  retryDelaysMs?: number[];
  /** demo hook: observe what the scheduler does */
  onEvent?: (message: string) => void;
}

export class Scheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;

  constructor(
    private readonly store: Store,
    private readonly rail: PaymentRail,
    private readonly opts: SchedulerOptions = {},
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs ?? 30_000);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass: enqueue due periods, then consume due jobs. Exposed for demos. */
  async tick(now = new Date()): Promise<void> {
    if (this.ticking) return; // charges are slow; never overlap passes
    this.ticking = true;
    try {
      this.enqueueDuePeriods(now);
      for (const job of this.store.takeDueJobs(now)) {
        await this.execute(job);
      }
    } finally {
      this.ticking = false;
    }
  }

  private log(msg: string): void {
    this.opts.onEvent?.(msg);
  }

  private enqueueDuePeriods(now: Date): void {
    for (const sub of this.store.listSubscriptions()) {
      if (sub.state !== 'active') continue;
      const { terms } = sub;
      const done = this.store.succeededPeriods(terms.subscriptionId);

      // lifecycle: periods used up or window closed → expired
      const exhausted = terms.maxPeriods !== null && done.size >= terms.maxPeriods;
      const windowClosed = terms.endAt !== null && new Date(terms.endAt) <= now;
      if (exhausted || windowClosed) {
        this.store.applyEvent(terms.subscriptionId, 'expire');
        this.log(`${terms.subscriptionId}: ${exhausted ? 'periods exhausted' : 'window closed'} → expired`);
        continue;
      }

      const nextPeriod = done.size === 0 ? 0 : Math.max(...done) + 1;
      if (terms.periodType === 'one_time' && nextPeriod > 0) continue;
      if (periodDueAt(terms, nextPeriod) > now) continue;
      if (this.store.hasJob(terms.subscriptionId, nextPeriod)) continue;
      // an attempt already in flight (pending record, unresolved) also blocks
      const inFlight = this.store
        .chargesFor(terms.subscriptionId)
        .some((c) => c.periodIndex === nextPeriod && c.status === 'pending');
      if (inFlight) continue;
      // a failed period that exhausted retries has moved the sub to past_due,
      // so reaching here with only failed records means retries are scheduled
      const attempts = this.store
        .chargesFor(terms.subscriptionId)
        .filter((c) => c.periodIndex === nextPeriod).length;
      if (attempts > 0) continue; // retries are enqueued by the failure path

      this.store.enqueueJob({
        subscriptionId: terms.subscriptionId,
        periodIndex: nextPeriod,
        scheduledAt: now.toISOString(),
        attempt: 0,
      });
      this.log(`${terms.subscriptionId}: period ${nextPeriod} due → job queued`);
    }
  }

  private async execute(job: ChargeJob): Promise<void> {
    const sub = this.store.getSubscription(job.subscriptionId);
    if (sub.state !== 'active') {
      this.log(`${job.subscriptionId}: skipping job, subscription is ${sub.state}`);
      return;
    }
    const { terms } = sub;
    if (!sub.railAuthId) throw new Error(`${job.subscriptionId} has no rail authorization`);

    // ---- guards the rail does not enforce (capabilities() says so) ----
    const caps = this.rail.capabilities();
    const done = this.store.succeededPeriods(terms.subscriptionId);

    if (!caps.enforcesMaxCharges && terms.maxPeriods !== null && done.size >= terms.maxPeriods) {
      this.log(`${terms.subscriptionId}: refusing charge — maxPeriods reached`);
      return; // next tick will expire it
    }
    if (!caps.enforcesMaxTotal && terms.maxTotalAmount !== null) {
      const spent = this.store
        .chargesFor(terms.subscriptionId)
        .filter((c) => c.status === 'success')
        .reduce((sum, c) => addAmounts(sum, c.chargedAmount ?? '0.00'), '0.00');
      if (compareAmounts(addAmounts(spent, terms.amountPerPeriod), terms.maxTotalAmount) > 0) {
        this.store.applyEvent(terms.subscriptionId, 'charge_failed');
        this.log(
          `${terms.subscriptionId}: refusing charge — cumulative cap ${terms.maxTotalAmount} would be exceeded ` +
          `(spent ${spent}) → past_due, renegotiation needed`,
        );
        return;
      }
    }

    // ---- execute one attempt ----
    const reference = `${terms.subscriptionId}:${job.periodIndex}:${job.attempt}`;
    const isReplay = this.store.findCharge(reference) !== undefined;
    if (!isReplay) {
      this.store.insertCharge({
        subscriptionId: terms.subscriptionId,
        periodIndex: job.periodIndex,
        attempt: job.attempt,
        authorizedAmount: terms.amountPerPeriod,
        chargedAmount: null,
        variance: null,
        status: 'pending',
        railTransactionId: null,
        railErrorCode: null,
        reference,
        createdAt: new Date().toISOString(),
        settledAt: null,
      });
    }
    this.log(`${reference}: charging ${terms.amountPerPeriod} ${terms.currency}${isReplay ? ' (replay, outcome was unknown)' : ''}`);

    const result = await this.rail.charge({
      railAuthId: sub.railAuthId,
      amount: terms.amountPerPeriod,
      reference,
    });

    if (result.ok) {
      const charged = result.chargedAmount ?? terms.amountPerPeriod;
      this.store.updateCharge(reference, {
        status: 'success',
        chargedAmount: charged,
        variance: subtractAmounts(terms.amountPerPeriod, charged),
        railTransactionId: result.transactionId,
        settledAt: new Date().toISOString(),
      });
      this.log(`${reference}: SUCCESS tx=${result.transactionId} charged=${charged}${result.deduplicated ? ' (deduplicated)' : ''}`);
      return;
    }

    // ---- failure routing ----
    const code = result.errorCode ?? 'RAIL_ERROR';

    if (code === 'MERCHANT_TIMEOUT') {
      // outcome unknown → replay SAME reference; record stays pending
      const replays = (job.unknownReplays ?? 0) + 1;
      if (replays <= MAX_UNKNOWN_REPLAYS) {
        this.store.enqueueJob({
          ...job,
          unknownReplays: replays,
          scheduledAt: new Date(Date.now() + this.retryDelay(0)).toISOString(),
        });
        this.log(`${reference}: outcome unknown, will replay same reference (${replays}/${MAX_UNKNOWN_REPLAYS})`);
        return;
      }
      // still unknown after all replays. A NEW reference here could double
      // charge if the original actually went through — stop and let a human
      // reconcile instead.
      this.store.updateCharge(reference, {
        status: 'failed',
        railErrorCode: code,
        settledAt: new Date().toISOString(),
      });
      this.store.applyEvent(terms.subscriptionId, 'charge_failed');
      this.log(`${reference}: outcome still unknown after ${MAX_UNKNOWN_REPLAYS} replays → past_due, needs manual reconciliation`);
      return;
    }

    this.store.updateCharge(reference, {
      status: 'failed',
      railErrorCode: code,
      settledAt: new Date().toISOString(),
    });

    const fatal = code === 'AMOUNT_LIMIT_EXCEEDED' || code === 'MERCHANT_MISMATCH' || code === 'AUTH_NOT_ACTIVE';
    const nextAttempt = job.attempt + 1;
    if (fatal || nextAttempt >= MAX_ATTEMPTS) {
      this.store.applyEvent(terms.subscriptionId, 'charge_failed');
      this.log(`${reference}: FAILED (${code}) ${fatal ? 'no retry' : 'retries exhausted'} → past_due`);
      return;
    }

    this.store.enqueueJob({
      subscriptionId: terms.subscriptionId,
      periodIndex: job.periodIndex,
      attempt: nextAttempt, // NEW reference — the rail cleared the old key on failure
      scheduledAt: new Date(Date.now() + this.retryDelay(job.attempt)).toISOString(),
    });
    this.log(`${reference}: FAILED (${code}: ${result.errorMessage}) → retry as attempt ${nextAttempt}`);
  }

  private retryDelay(attemptIndex: number): number {
    const delays = this.opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    return delays[Math.min(attemptIndex, delays.length - 1)] ?? delays[delays.length - 1] ?? 60_000;
  }
}
