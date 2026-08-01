/**
 * Layer ③ — persistence. One JSON file, atomic writes (tmp + rename).
 * Deliberately not a database: single user, single process, 48h budget.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SubscriptionTerms } from '../domain/terms.ts';
import { transition, type SubscriptionEvent, type SubscriptionState } from '../domain/state.ts';

export interface SubscriptionRow {
  terms: SubscriptionTerms;
  state: SubscriptionState;
  railAuthId: string | null;      // null while awaiting user approval on the rail
  approvalUrl: string | null;     // persisted so a pending approval can be resumed
  sessionId: string | null;       // approval session id — resume needs it if the URL is lost
  railMode: string;               // which rail created it — resume must use the same one
  stateChangedAt: string;
}

export interface ChargeRecord {
  subscriptionId: string;
  periodIndex: number;
  attempt: number;
  authorizedAmount: string;      // what we authorized
  chargedAmount: string | null;  // what was actually charged
  variance: string | null;       // difference — seed of the reconciliation layer
  status: 'pending' | 'success' | 'failed';
  railTransactionId: string | null;
  railErrorCode: string | null;
  reference: string;
  createdAt: string;
  settledAt: string | null;
}

export interface ChargeJob {
  subscriptionId: string;
  periodIndex: number;
  scheduledAt: string;
  attempt: number;
  /** replays of the SAME reference after an unknown outcome (not new attempts) */
  unknownReplays?: number;
}

interface StoreShape {
  subscriptions: Record<string, SubscriptionRow>;
  charges: ChargeRecord[];
  jobs: ChargeJob[];
}

const EMPTY: StoreShape = { subscriptions: {}, charges: [], jobs: [] };

export class Store {
  private data: StoreShape;

  constructor(private readonly file: string) {
    this.data = fs.existsSync(file)
      ? { ...EMPTY, ...JSON.parse(fs.readFileSync(file, 'utf8')) }
      : structuredClone(EMPTY);
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  // ---- subscriptions ----

  createSubscription(terms: SubscriptionTerms, railMode: string): SubscriptionRow {
    if (this.data.subscriptions[terms.subscriptionId]) {
      throw new Error(`subscription ${terms.subscriptionId} already exists`);
    }
    const row: SubscriptionRow = {
      terms,
      state: 'pending',
      railAuthId: null,
      approvalUrl: null,
      sessionId: null,
      railMode,
      stateChangedAt: new Date().toISOString(),
    };
    this.data.subscriptions[terms.subscriptionId] = row;
    this.persist();
    return row;
  }

  getSubscription(id: string): SubscriptionRow {
    const row = this.data.subscriptions[id];
    if (!row) throw new Error(`unknown subscription ${id}`);
    return row;
  }

  listSubscriptions(): SubscriptionRow[] {
    return Object.values(this.data.subscriptions);
  }

  setRailAuthId(id: string, railAuthId: string): void {
    this.getSubscription(id).railAuthId = railAuthId;
    this.persist();
  }

  setApprovalUrl(id: string, approvalUrl: string): void {
    this.getSubscription(id).approvalUrl = approvalUrl;
    this.persist();
  }

  setSessionId(id: string, sessionId: string): void {
    this.getSubscription(id).sessionId = sessionId;
    this.persist();
  }

  /** All state changes go through the domain state machine — no exceptions. */
  applyEvent(id: string, event: SubscriptionEvent): SubscriptionState {
    const row = this.getSubscription(id);
    row.state = transition(row.state, event);
    row.stateChangedAt = new Date().toISOString();
    this.persist();
    return row.state;
  }

  // ---- charges ----

  insertCharge(record: ChargeRecord): void {
    this.data.charges.push(record);
    this.persist();
  }

  updateCharge(reference: string, patch: Partial<ChargeRecord>): ChargeRecord {
    const rec = this.data.charges.find((c) => c.reference === reference);
    if (!rec) throw new Error(`unknown charge reference ${reference}`);
    Object.assign(rec, patch);
    this.persist();
    return rec;
  }

  findCharge(reference: string): ChargeRecord | undefined {
    return this.data.charges.find((c) => c.reference === reference);
  }

  chargesFor(subscriptionId: string): ChargeRecord[] {
    return this.data.charges.filter((c) => c.subscriptionId === subscriptionId);
  }

  /** Period indexes with a successful charge (each period charges once). */
  succeededPeriods(subscriptionId: string): Set<number> {
    return new Set(
      this.chargesFor(subscriptionId)
        .filter((c) => c.status === 'success')
        .map((c) => c.periodIndex),
    );
  }

  // ---- job queue ----

  enqueueJob(job: ChargeJob): void {
    this.data.jobs.push(job);
    this.persist();
  }

  hasJob(subscriptionId: string, periodIndex: number): boolean {
    return this.data.jobs.some((j) => j.subscriptionId === subscriptionId && j.periodIndex === periodIndex);
  }

  /** Remove and return jobs whose scheduledAt has passed. */
  takeDueJobs(now = new Date()): ChargeJob[] {
    const due = this.data.jobs.filter((j) => new Date(j.scheduledAt) <= now);
    this.data.jobs = this.data.jobs.filter((j) => new Date(j.scheduledAt) > now);
    if (due.length > 0) this.persist();
    return due;
  }
}
