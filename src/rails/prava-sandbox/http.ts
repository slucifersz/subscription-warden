/**
 * Minimal REST transport for the Prava Sandbox API.
 *
 * Prava-specific and confined to src/rails/prava-sandbox/. Auth is a Bearer
 * secret key (sk_test_...). Nothing here logs the key, the request body or the
 * response body — those can contain card tokens / dynamic CVVs.
 *
 * All calls go through an injectable client so tests run fully offline.
 */

export interface SandboxRequest {
  method: 'GET' | 'POST';
  /** path beginning with /v1/... */
  path: string;
  body?: unknown;
  /** query string params (values are URL-encoded) */
  query?: Record<string, string>;
}

export interface SandboxResponse {
  status: number;
  ok: boolean;
  body: unknown;
}

export type SandboxHttpClient = (req: SandboxRequest) => Promise<SandboxResponse>;

export const SANDBOX_BASE_URL = 'https://sandbox.api.prava.space';

export interface RealClientOptions {
  secretKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/** Build a client that talks to the real sandbox host. Never used by tests. */
export function createSandboxHttpClient(opts: RealClientOptions): SandboxHttpClient {
  if (!opts.secretKey) throw new Error('sandbox secret key is required');
  const base = opts.baseUrl ?? SANDBOX_BASE_URL;
  const doFetch = opts.fetchImpl ?? fetch;

  return async (req) => {
    const qs = req.query
      ? '?' + new URLSearchParams(req.query).toString()
      : '';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
    try {
      const resp = await doFetch(`${base}${req.path}${qs}`, {
        method: req.method,
        headers: {
          authorization: `Bearer ${opts.secretKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        signal: controller.signal,
        body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
      });
      const body = await resp.json().catch(() => ({}));
      return { status: resp.status, ok: resp.ok, body };
    } finally {
      clearTimeout(timer);
    }
  };
}
