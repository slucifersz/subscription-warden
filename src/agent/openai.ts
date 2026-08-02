/**
 * Optional OpenAI-backed renewal agent.
 *
 * This is NEVER the default — the DeterministicPolicyAgent is. It is only
 * constructed when the operator opts in: RENEWAL_AGENT=openai (+ OPENAI_API_KEY)
 * or the dedicated `npm run demo:openai` path.
 *
 * Its parsing and fail-safe contract is covered offline by openai.test.ts,
 * which injects `fetchImpl` — no test ever makes a real model call.
 *
 * It still only ever sees rail-agnostic facts — no card/token/CVV/passkey/key
 * is present in RenewalFacts, so none can be sent to the model. The model's
 * answer is constrained to our decision enum; anything else falls back to
 * `escalate` (fail safe, never fabricate a charge decision).
 *
 * Rail-blind: imports nothing from ../rails.
 */
import type { RenewalAgent, RenewalDecision, RenewalDecisionResult, RenewalFacts } from './types.ts';

const VALID: ReadonlySet<RenewalDecision> = new Set([
  'renew', 'renegotiate', 'retry', 'pause', 'cancel', 'escalate',
]);

export interface OpenAiAgentOptions {
  apiKey: string;
  model?: string;
  /** test/offline seam — bypasses the network entirely. */
  fetchImpl?: typeof fetch;
}

export class OpenAiRenewalAgent implements RenewalAgent {
  readonly mode = 'openai';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly opts: OpenAiAgentOptions) {
    if (!opts.apiKey) throw new Error('OpenAiRenewalAgent requires an API key (OPENAI_API_KEY)');
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async decide(facts: RenewalFacts): Promise<RenewalDecisionResult> {
    const res = await this.fetchImpl('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.apiKey}` },
      body: JSON.stringify({
        model: this.opts.model ?? 'gpt-4o-mini',
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'You are a subscription renewal policy engine. Given rail-agnostic facts, ' +
              'reply with JSON {"decision","reason"} where decision is one of: ' +
              'renew, renegotiate, retry, pause, cancel, escalate. Never invent amounts. ' +
              'If unsure, choose escalate.',
          },
          { role: 'user', content: JSON.stringify(facts) },
        ],
      }),
    });
    if (!res.ok) {
      return { decision: 'escalate', reason: `model call failed (${res.status}); escalating for safety` };
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const raw = data.choices?.[0]?.message?.content ?? '';
    try {
      const parsed = JSON.parse(raw) as { decision?: string; reason?: string };
      const decision = (parsed.decision ?? '').toLowerCase() as RenewalDecision;
      if (!VALID.has(decision)) {
        return { decision: 'escalate', reason: 'model returned an unknown decision; escalating for safety' };
      }
      return { decision, reason: String(parsed.reason ?? 'no reason given').slice(0, 500) };
    } catch {
      return { decision: 'escalate', reason: 'model output was not valid JSON; escalating for safety' };
    }
  }
}
