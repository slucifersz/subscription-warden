/**
 * Selects the renewal agent. DEFAULT is the offline deterministic policy;
 * OpenAI is opt-in via RENEWAL_AGENT=openai (+ OPENAI_API_KEY) and is never
 * used by tests or demos.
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
