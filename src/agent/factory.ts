/**
 * Selects the renewal agent. DEFAULT is the offline deterministic policy —
 * every test and every default demo uses it.
 *
 * OpenAI is opt-in: RENEWAL_AGENT=openai (+ OPENAI_API_KEY) here, or the
 * dedicated `npm run demo:openai` path, which constructs the agent directly.
 * Its parsing and fail-safe behaviour is covered offline by openai.test.ts
 * (injected fetch, no network) — no test ever makes a real model call.
 */
import type { RenewalAgent } from './types.ts';
import { DeterministicPolicyAgent } from './policy.ts';
import { OpenAiRenewalAgent } from './openai.ts';

export function createRenewalAgent(mode: string = process.env.RENEWAL_AGENT ?? 'policy'): RenewalAgent {
  switch (mode) {
    case 'policy':
      return new DeterministicPolicyAgent();
    case 'openai': {
      const apiKey = process.env.OPENAI_API_KEY ?? '';
      if (!apiKey) {
        throw new Error('RENEWAL_AGENT=openai requires OPENAI_API_KEY; falling back is not allowed for real charges');
      }
      return new OpenAiRenewalAgent({ apiKey, model: process.env.OPENAI_MODEL });
    }
    default:
      throw new Error(`unknown renewal agent mode "${mode}"`);
  }
}
