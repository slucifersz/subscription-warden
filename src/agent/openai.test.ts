/**
 * Contract test for the optional OpenAI-backed renewal agent.
 *
 * FULLY OFFLINE: every case injects a fake `fetchImpl`, so no real request is
 * ever made and no API key is needed. This covers the parsing contract and the
 * fail-safe behaviour — a model answer we cannot trust must become `escalate`,
 * never a fabricated charge decision.
 *
 * Run via: npm run test:agent
 */
import assert from 'node:assert/strict';
import { OpenAiRenewalAgent } from './openai.ts';
import type { RenewalFacts } from './types.ts';

function facts(overrides: Partial<RenewalFacts> = {}): RenewalFacts {
  return {
    subscriptionId: 'sub_test',
    state: 'active',
    quoteAmount: '1.00',
    authorizedAmount: '1.00',
    currency: 'USD',
    quotedMerchant: 'StreamFlix Demo',
    authorizedMerchant: 'StreamFlix Demo',
    cumulativeSpent: '0.00',
    maxTotalAmount: '12.00',
    periodsUsed: 0,
    maxPeriods: 12,
    consecutiveFailures: 0,
    lastErrorCode: null,
    ...overrides,
  };
}

/** A fake OpenAI chat-completions response carrying `content` verbatim. */
function respondingWith(content: string): typeof fetch {
  return (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  })) as unknown as typeof fetch;
}

/** A fake transport that fails with an HTTP status. */
function failingWith(status: number): typeof fetch {
  return (async () => ({
    ok: false,
    status,
    json: async () => ({}),
  })) as unknown as typeof fetch;
}

function agentWith(fetchImpl: typeof fetch): OpenAiRenewalAgent {
  return new OpenAiRenewalAgent({ apiKey: 'sk-test-not-a-real-key', fetchImpl });
}

// ---- 1. a well-formed model answer is parsed into our enum ----
{
  const agent = agentWith(respondingWith(JSON.stringify({
    decision: 'renew',
    reason: 'quote matches the authorized amount and both caps have headroom',
  })));
  const r = await agent.decide(facts());
  assert.equal(r.decision, 'renew', 'valid model JSON yields the model decision');
  assert.match(r.reason, /authorized amount/, 'the model rationale is preserved');
  assert.equal(agent.mode, 'openai', 'agent reports its mode for the decision log');
  console.log('openai-agent: valid model JSON parses into the decision enum');
}

// ---- 2. every enum member round-trips, case-insensitively ----
{
  for (const decision of ['renew', 'renegotiate', 'retry', 'pause', 'cancel', 'escalate']) {
    const upper = decision.toUpperCase();
    const r = await agentWith(respondingWith(`{"decision":"${upper}","reason":"x"}`)).decide(facts());
    assert.equal(r.decision, decision, `"${upper}" normalizes to ${decision}`);
  }
  console.log('openai-agent: all six decisions round-trip, case-insensitively');
}

// ---- 3. an unknown decision must NOT be trusted → escalate ----
{
  const r = await agentWith(respondingWith('{"decision":"frobnicate","reason":"trust me"}')).decide(facts());
  assert.equal(r.decision, 'escalate', 'an out-of-enum decision falls back to escalate');
  assert.ok(r.reason.length > 0, 'the fallback carries a rationale');
  console.log('openai-agent: unknown decision falls back to escalate (fail safe)');
}

// ---- 4. malformed / empty / missing model output → escalate ----
{
  for (const [label, content] of [
    ['non-JSON prose', 'Sure! I think you should renew this subscription.'],
    ['empty string', ''],
    ['JSON without a decision field', '{"reason":"no decision here"}'],
  ] as Array<[string, string]>) {
    const r = await agentWith(respondingWith(content)).decide(facts());
    assert.equal(r.decision, 'escalate', `${label} falls back to escalate`);
  }
  console.log('openai-agent: malformed, empty and decision-less output all fall back to escalate');
}

// ---- 5. a non-200 model call → escalate, never a charge ----
{
  for (const status of [401, 429, 500]) {
    const r = await agentWith(failingWith(status)).decide(facts());
    assert.equal(r.decision, 'escalate', `HTTP ${status} falls back to escalate`);
    assert.match(r.reason, new RegExp(String(status)), 'the status is reported in the reason');
  }
  console.log('openai-agent: HTTP failures fall back to escalate (never an implicit renew)');
}

// ---- 6. the request carries only rail-agnostic facts; the key stays in the header ----
{
  let seenUrl = '';
  let seenBody = '';
  let seenAuth = '';
  const spy = (async (url: string, init: { body: string; headers: Record<string, string> }) => {
    seenUrl = String(url);
    seenBody = init.body;
    seenAuth = init.headers.authorization ?? '';
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"decision":"renew","reason":"ok"}' } }] }) };
  }) as unknown as typeof fetch;

  await agentWith(spy).decide(facts());
  assert.match(seenUrl, /^https:\/\/api\.openai\.com\//, 'calls the OpenAI chat-completions endpoint');

  // the user message is exactly the rail-agnostic facts object, nothing more
  const payload = JSON.parse(seenBody) as { messages: Array<{ role: string; content: string }> };
  const userMessage = payload.messages.find((m) => m.role === 'user')!;
  assert.deepEqual(JSON.parse(userMessage.content), facts(), 'the model receives exactly the facts object');
  assert.ok(!seenBody.includes('sk-test-not-a-real-key'), 'the API key is NEVER in the request body');
  for (const forbidden of ['cardNumber', 'cvv', 'passkey', 'token', 'cryptogram']) {
    assert.ok(!seenBody.includes(forbidden), `no "${forbidden}" field can reach the model`);
  }
  assert.equal(seenAuth, 'Bearer sk-test-not-a-real-key', 'the key travels only in the auth header');
  console.log('openai-agent: only rail-agnostic facts are sent; no credential in the payload');
}

console.log('openai-agent: all assertions passed (offline — no network calls)');
