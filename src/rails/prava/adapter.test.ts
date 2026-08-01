/**
 * Adapter tests against a fake CLI runner — no network, no real CLI.
 * Covers acceptance items:
 *   #4 create output without a mandate id must NOT throw (pending approval)
 *   #5 create command must include --frequency monthly --scope listed
 *   plus the poll → list → match resolution of waitForActivation.
 * Run: npm run test:adapter
 */
import assert from 'node:assert/strict';
import { PravaAdapter } from './adapter.ts';
import type { CliResult } from './cli.ts';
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

const MERCHANT_URL = 'https://streamflix-demo.example.com';

function makeAdapter(respond: (args: string[]) => CliResult) {
  const calls: string[][] = [];
  const adapter = new PravaAdapter({
    checkoutUrl: 'http://127.0.0.1:9/checkout', // never reached in these tests
    merchantUrls: { [TERMS.merchantName]: MERCHANT_URL },
    cliRunner: async (args) => {
      calls.push(args);
      return respond(args);
    },
  });
  return { adapter, calls };
}

const ok = (stdout: string): CliResult => ({ code: 0, stdout, stderr: '' });
const okErr = (stdout: string, stderr: string): CliResult => ({ code: 0, stdout, stderr });

// ---- #4 + #5: create with NO mandate id in output → pending, not fatal ----
{
  const CREATE_OUTPUT = [
    'Mandate request created.',
    'Session: ses_9f3k2m1x',
    'Ask the user to approve here:',
    'https://pay.example-rail.space/approve?sid=ses_9f3k2m1x',
    'Then run `mandate poll` to wait for approval.',
  ].join('\n');

  const { adapter, calls } = makeAdapter(() => ok(CREATE_OUTPUT));
  const result = await adapter.createAuthorization(TERMS);

  assert.equal(result.railAuthId, null, '#4: missing mandate id resolves to null, no throw');
  assert.equal(result.requiresUserAction, true, '#4: flagged as requiring user action');
  assert.ok(result.approvalUrl?.includes('approve'), '#4: approval URL parsed');

  const createArgs = calls[0]!;
  assert.equal(createArgs[0], 'mandate');
  assert.equal(createArgs[1], 'create');
  assert.equal(createArgs[createArgs.indexOf('--frequency') + 1], 'monthly', '#5: --frequency monthly');
  assert.equal(createArgs[createArgs.indexOf('--scope') + 1], 'listed', '#5: --scope listed');
  assert.ok(createArgs.includes('-y'), 'create is confirmed with -y');
  console.log('adapter: create without mandate id → pending_approval, args correct');
}

// ---- approval-session parsing: every shape the real CLI has produced ----
{
  // (a) collect URL on stdout, NO trailing slash before the query
  {
    const { adapter } = makeAdapter(() =>
      ok('Mandate created. Approve here:\nhttps://collect.prava.space?session=ses_stdoutNoSlash'),
    );
    const r = await adapter.createAuthorization(TERMS);
    assert.equal(r.approvalUrl, 'https://collect.prava.space?session=ses_stdoutNoSlash', 'URL in stdout, no slash');
    assert.equal(r.sessionId, 'ses_stdoutNoSlash', 'session id recovered from stdout URL');
    assert.equal(r.railAuthId, null);
  }

  // (b) collect URL on STDERR (CLI prints the prompt to stderr)
  {
    const { adapter } = makeAdapter(() =>
      okErr('', 'Awaiting approval:\nhttps://collect.prava.space?session=ses_fromStderr\n'),
    );
    const r = await adapter.createAuthorization(TERMS);
    assert.equal(r.approvalUrl, 'https://collect.prava.space?session=ses_fromStderr', 'URL parsed from stderr');
    assert.equal(r.sessionId, 'ses_fromStderr', 'session id parsed from stderr URL');
  }

  // (c) collect URL WITH a trailing slash before the query
  {
    const { adapter } = makeAdapter(() =>
      ok('https://collect.prava.space/?session=ses_withSlash'),
    );
    const r = await adapter.createAuthorization(TERMS);
    assert.equal(r.approvalUrl, 'https://collect.prava.space/?session=ses_withSlash', 'URL with slash preserved');
    assert.equal(r.sessionId, 'ses_withSlash', 'session id from slashed URL');
  }

  // (d) output wrapped in ANSI color codes → stripped before parsing
  {
    const { adapter } = makeAdapter(() =>
      okErr('', '\x1B[36mApprove:\x1B[0m \x1B[4mhttps://collect.prava.space?session=ses_ansi123\x1B[0m\n'),
    );
    const r = await adapter.createAuthorization(TERMS);
    assert.equal(r.approvalUrl, 'https://collect.prava.space?session=ses_ansi123', 'ANSI stripped from URL');
    assert.ok(!/\x1B/.test(r.approvalUrl ?? ''), 'no escape chars leak into the URL');
    assert.equal(r.sessionId, 'ses_ansi123');
  }

  // (e) only a session id in the output, no URL → rebuild the collect URL
  {
    const { adapter } = makeAdapter(() =>
      ok('Mandate request created.\nSession: ses_onlyId789\nRun `mandate poll` next.'),
    );
    const r = await adapter.createAuthorization(TERMS);
    assert.equal(r.sessionId, 'ses_onlyId789', 'session id parsed from bare text');
    assert.equal(r.approvalUrl, 'https://collect.prava.space?session=ses_onlyId789', 'URL rebuilt from session id');
  }

  // (f) neither URL nor session id → explicit failure, not a fake pending
  {
    const { adapter } = makeAdapter(() => ok('Mandate request created. Await approval.'));
    await assert.rejects(
      () => adapter.createAuthorization(TERMS),
      /no approval URL or session id/,
      'must throw, not return a resumeless pending state',
    );
  }

  console.log('adapter: approval-session parsing covers stdout/stderr/slash/ansi/session-only/none');
}

// ---- create WITH a mandate id (some CLI versions may return it) ----
{
  const { adapter } = makeAdapter(() =>
    ok(JSON.stringify({ id: 'mnd_sync123', approval_url: 'https://pay.example-rail.space/a?x=1' })),
  );
  const result = await adapter.createAuthorization(TERMS);
  assert.equal(result.railAuthId, 'mnd_sync123', 'mandate id used when present');
  console.log('adapter: create with mandate id still works');
}

// ---- waitForActivation: poll, then match the right row in list ----
{
  const LIST = JSON.stringify([
    { id: 'mnd_cancelled', status: 'cancelled', merchant_url: MERCHANT_URL, approved_amount: '1.00', currency: 'USD', recurring_frequency: 'monthly' },
    { id: 'mnd_wrong_amt', status: 'active', merchant_url: MERCHANT_URL, approved_amount: '9.99', currency: 'USD', recurring_frequency: 'monthly' },
    { id: 'mnd_one_time', status: 'active', merchant_url: MERCHANT_URL, approved_amount: '1.00', currency: 'USD', recurring_frequency: 'one_time' },
    { id: 'mnd_other_shop', status: 'active', merchant_url: 'https://elsewhere.example.com', approved_amount: '1.00', currency: 'USD', recurring_frequency: 'monthly' },
    { id: 'mnd_correct', status: 'active', merchant_url: MERCHANT_URL, approved_amount: '1.00', currency: 'USD', recurring_frequency: 'monthly' },
  ]);

  const { adapter, calls } = makeAdapter((args) => {
    if (args[1] === 'poll') return ok('Mandate approved.');
    if (args[1] === 'list') return ok(LIST);
    throw new Error(`unexpected CLI call: ${args.join(' ')}`);
  });

  const { railAuthId } = await adapter.waitForActivation(TERMS);
  assert.equal(railAuthId, 'mnd_correct', 'matches on status+merchant+amount+currency+frequency');

  const pollArgs = calls.find((c) => c[1] === 'poll')!;
  assert.equal(pollArgs[pollArgs.indexOf('--merchant') + 1], MERCHANT_URL, 'poll filtered by merchant');
  assert.equal(pollArgs[pollArgs.indexOf('--amount') + 1], '1.00', 'poll filtered by amount');
  const listArgs = calls.find((c) => c[1] === 'list')!;
  assert.ok(listArgs.includes('--json'), 'list requests JSON');
  console.log('adapter: waitForActivation resolves the correct mandate id');
}

// ---- waitForActivation: nothing matches → clear error, not a wrong id ----
{
  const { adapter } = makeAdapter((args) => {
    if (args[1] === 'poll') return ok('Mandate approved.');
    return ok(JSON.stringify([
      { id: 'mnd_one_time', status: 'active', merchant_url: MERCHANT_URL, approved_amount: '1.00', currency: 'USD', recurring_frequency: 'one_time' },
    ]));
  });
  await assert.rejects(() => adapter.waitForActivation(TERMS), /no active mandate matching/);
  console.log('adapter: no matching mandate → explicit error');
}

console.log('adapter: all assertions passed');
