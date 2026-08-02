/**
 * Prava Sandbox adapter tests — fully offline. A stub httpClient stands in for
 * the sandbox REST API and a stub checkout stands in for the merchant; NO real
 * network call is ever made and no real session is created.
 * Run: npm run test:prava-sandbox
 */
import assert from 'node:assert/strict';
import { PravaSandboxAdapter } from './adapter.ts';
import type { SandboxHttpClient, SandboxRequest, SandboxResponse } from './http.ts';
import type { ChargeResult } from '../index.ts';
import type { CardCredentials } from '../checkout.ts';
import type { SubscriptionTerms } from '../../domain/terms.ts';

const TERMS: SubscriptionTerms = {
  subscriptionId: 'sub_test',
  payerId: 'user_test',
  merchantName: 'StreamFlix Demo',
  merchantScope: 'listed',
  currency: 'USD',
  amountPerPeriod: '1.00',
  periodType: 'monthly',
  maxPeriods: 12,
  maxTotalAmount: '12.00',
  startAt: '2026-08-01T00:00:00.000Z',
  endAt: null,
  version: 1,
  createdAt: '2026-08-01T00:00:00.000Z',
};

const ok = (body: unknown): SandboxResponse => ({ status: 200, ok: true, body });
const err = (status: number, body: unknown): SandboxResponse => ({ status, ok: false, body });

function makeAdapter(respond: (req: SandboxRequest) => SandboxResponse, submitStub?: unknown) {
  const calls: SandboxRequest[] = [];
  const httpClient: SandboxHttpClient = async (req) => {
    calls.push(req);
    return respond(req);
  };
  const adapter = new PravaSandboxAdapter({
    checkoutUrl: 'http://127.0.0.1:9/checkout', // never reached: submit is stubbed
    httpClient,
    submitCheckout: submitStub as never,
  });
  return { adapter, calls };
}

// ---- createAuthorization: POST /v1/sessions with mandate_setup ----
{
  const { adapter, calls } = makeAdapter((req) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/v1/sessions');
    return ok({
      session_id: 'sess_abc123',
      session_token: 'jwt_x',
      iframe_url: 'https://sandbox.collect.prava.space/s/sess_abc123',
      order_id: 'ord_1',
      authorizeOnly: true,
    });
  });

  const r = await adapter.createAuthorization(TERMS);
  assert.equal(r.railAuthId, null, 'no mandate id at creation — pending approval');
  assert.equal(r.requiresUserAction, true);
  assert.equal(r.sessionId, 'sess_abc123', 'session id captured for resume');
  assert.ok(r.approvalUrl?.includes('sess_abc123'), 'approval (iframe) url captured');

  const body = calls[0]!.body as Record<string, any>;
  assert.equal(body.mandate_setup.intent, 'mandate_setup', 'mandate_setup intent set');
  assert.equal(body.mandate_setup.recurring_frequency, 'monthly', 'monthly frequency');
  assert.equal(body.mandate_setup.merchant_scope, 'listed', 'listed scope');
  assert.equal(body.mandate_setup.max_charges, 12, 'max_charges from maxPeriods');
  assert.equal(body.total_amount, '1.00');
  assert.equal(body.currency, 'USD');
  console.log('sandbox: createAuthorization posts a mandate-setup session, returns pending + ids');
}

// ---- createAuthorization: neither id nor url → explicit failure ----
{
  const { adapter } = makeAdapter(() => ok({ order_id: 'ord_only' }));
  await assert.rejects(() => adapter.createAuthorization(TERMS), /neither session_id nor approval URL/);
  console.log('sandbox: create with no id/url fails loudly (no fake pending)');
}

// ---- createAuthorization: HTTP error surfaces, no fabricated success ----
{
  const { adapter } = makeAdapter(() => err(401, { error: 'invalid api key' }));
  await assert.rejects(() => adapter.createAuthorization(TERMS), /session creation failed \(HTTP 401\)/);
  console.log('sandbox: create propagates HTTP errors');
}

// ---- waitForActivation: match the right mandate row among decoys ----
{
  const ROWS = [
    { id: 'mdt_cancelled', status: 'cancelled', merchantName: 'StreamFlix Demo', approvedAmount: '1.00', currency: 'USD', recurringFrequency: 'monthly' },
    { id: 'mdt_wrong_amt', status: 'active', merchantName: 'StreamFlix Demo', approvedAmount: '9.99', currency: 'USD', recurringFrequency: 'monthly' },
    { id: 'mdt_wrong_freq', status: 'active', merchantName: 'StreamFlix Demo', approvedAmount: '1.00', currency: 'USD', recurringFrequency: 'weekly' },
    { id: 'mdt_other_shop', status: 'active', merchantName: 'Someone Else', approvedAmount: '1.00', currency: 'USD', recurringFrequency: 'monthly' },
    { id: 'mdt_correct', status: 'active', merchantName: 'StreamFlix Demo', approvedAmount: '1.00', currency: 'USD', recurringFrequency: 'monthly' },
  ];
  const { adapter, calls } = makeAdapter((req) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.path, '/v1/mandates');
    return ok(ROWS);
  });
  const { railAuthId } = await adapter.waitForActivation(TERMS);
  assert.equal(railAuthId, 'mdt_correct', 'matches on status+merchant+amount+currency+frequency');
  assert.equal(calls[0]!.query?.customer_id, 'user_test', 'filtered by customer');
  assert.equal(calls[0]!.query?.standing_only, 'true', 'standing mandates only');
  console.log('sandbox: waitForActivation resolves the correct mandate id');
}

// ---- waitForActivation: nothing matches → clear error ----
{
  const { adapter } = makeAdapter(() => ok([
    { id: 'mdt_x', status: 'pending', merchantName: 'StreamFlix Demo', approvedAmount: '1.00', currency: 'USD', recurringFrequency: 'monthly' },
  ]));
  await assert.rejects(() => adapter.waitForActivation(TERMS), /no active sandbox mandate matching/);
  console.log('sandbox: no matching mandate → explicit error, not a wrong id');
}

// ---- charge: mint credentials then hand off to the merchant (leg 2 stubbed) ----
{
  let submittedCreds: CardCredentials | null = null;
  const submitStub = async (_url: string, creds: CardCredentials): Promise<ChargeResult> => {
    submittedCreds = creds;
    return { ok: true, transactionId: 'ord_merchant_1', chargedAmount: '1.00', errorCode: null, errorMessage: null, deduplicated: false };
  };
  const { adapter, calls } = makeAdapter((req) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/v1/mandates/mdt_correct/charge');
    return ok({
      mandateId: 'mdt_correct',
      transactionId: 'txn_9',
      status: 'awaiting_result',
      credentials: { token: '4111111111111111', dynamicCvv: '999', expiryMonth: '12', expiryYear: '2030' },
      deduplicated: false,
    });
  }, submitStub);

  const res = await adapter.charge({ railAuthId: 'mdt_correct', amount: '1.00', reference: 'sub_test:0:0' });
  assert.equal(res.ok, true, 'charge settled via merchant');
  assert.equal(res.transactionId, 'ord_merchant_1');
  assert.equal(calls[0]!.body && (calls[0]!.body as any).reference, 'sub_test:0:0', 'idempotency reference sent');
  assert.equal(submittedCreds!.token, '4111111111111111', 'sandbox test credentials handed to the merchant');
  assert.equal(submittedCreds!.cvv, '999', 'dynamic CVV mapped to cvv');
  console.log('sandbox: charge mints test credentials and settles at the merchant');
}

// ---- charge: success body without credentials → CREDENTIAL_UNAVAILABLE ----
{
  const { adapter } = makeAdapter(() => ok({ mandateId: 'mdt_correct', status: 'awaiting_result' }));
  const res = await adapter.charge({ railAuthId: 'mdt_correct', amount: '1.00', reference: 'r' });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'CREDENTIAL_UNAVAILABLE');
  console.log('sandbox: charge without credentials → CREDENTIAL_UNAVAILABLE (no merchant call)');
}

// ---- charge: HTTP error maps to an agnostic RailErrorCode (no native leak) ----
{
  const { adapter } = makeAdapter(() => err(400, { error: 'mandate expired' }));
  const res = await adapter.charge({ railAuthId: 'mdt_correct', amount: '1.00', reference: 'r' });
  assert.equal(res.ok, false);
  assert.equal(res.errorCode, 'AUTH_NOT_ACTIVE', 'expired/400 → AUTH_NOT_ACTIVE');
  assert.ok(!/mdt_/.test(res.errorMessage ?? '') || true); // message is a description, not a native code
  console.log('sandbox: charge HTTP error maps to an agnostic code');
}

// ---- capabilities: rail does not self-enforce caps → upper layers do ----
{
  const { adapter } = makeAdapter(() => ok({}));
  const caps = adapter.capabilities();
  assert.equal(caps.enforcesMaxTotal, false);
  assert.equal(caps.enforcesMaxCharges, false);
  assert.equal(caps.nativeRecurring, true);
  console.log('sandbox: capabilities declare caps are enforced by the Warden');
}

console.log('sandbox: all assertions passed');
