/**
 * Thin wrapper around the official Prava CLI (`@prava-sdk/cli`).
 *
 * The mandate/recurring surface is only exposed through the CLI (no public
 * REST API), and auth is a local Ed25519 keypair linked via `prava setup`
 * — no API key involved.
 *
 * Everything here is Prava-specific and must not leak outside src/rails/prava/.
 */
import { execFile } from 'node:child_process';

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class PravaCliNotFoundError extends Error {
  constructor() {
    super(
      'payment rail CLI not found. Install it yourself (never with sudo):\n' +
        '  npm install -g @prava-sdk/cli\n' +
        'then link the agent:\n' +
        '  prava setup --name "subscription-warden" --platform other && prava setup poll',
    );
    this.name = 'PravaCliNotFoundError';
  }
}

export function runPravaCli(args: string[], timeoutMs = 60_000): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    execFile('prava', args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new PravaCliNotFoundError());
        return;
      }
      // non-zero exit is a result, not an exception — callers map codes
      const code = err && typeof (err as { code?: unknown }).code === 'number'
        ? ((err as { code: number }).code)
        : err ? 1 : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/**
 * Parse CLI output that may be pure JSON, or JSON embedded in log lines.
 * Returns null when nothing parseable is found (callers fall back to regex
 * extraction over the raw text).
 */
export function parseJsonLoose(text: string): unknown | null {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch { /* fall through */ }
  const start = trimmed.search(/[[{]/);
  if (start === -1) return null;
  for (let end = trimmed.length; end > start; end--) {
    const slice = trimmed.slice(start, end);
    if (!/[\]}]$/.test(slice.trimEnd())) continue;
    try {
      return JSON.parse(slice);
    } catch { /* keep shrinking */ }
  }
  return null;
}

/** First match of a pattern across stdout+stderr, or null. */
export function extract(result: CliResult, pattern: RegExp): string | null {
  const m = pattern.exec(`${result.stdout}\n${result.stderr}`);
  return m ? (m[1] ?? m[0]) : null;
}
