# Subscription Warden — Submission

> **Subscription Warden gives AI agents commercial authority without giving them unlimited access to money.**

## What it is

Subscription Warden is a rail-agnostic **subscription authorization lifecycle agent**. It lets an AI
agent hold a real, bounded commercial mandate — "you may charge me $1.00/month, up to 12 times, up to
$12.00 total, only for this merchant" — and then makes and enforces renewal decisions within those
bounds. The agent gets authority; it never gets an open wallet.

Three responsibilities are deliberately separated so that no single component both decides *and* moves
money:

- **The agent decides.** A rail-blind Renewal Agent recommends one of `renew / renegotiate / retry /
  pause / cancel / escalate` from pure facts (quote, authorized amount, cumulative spent, periods
  used, state, failure history). It never calls a rail and never touches the ledger.
- **The Warden enforces.** It independently applies the deterministic authorization boundaries —
  merchant scope, single-period cap, `maxPeriods`, `maxTotalAmount`, idempotency — and **vetoes** any
  decision that would breach them.
- **The scheduler charges.** Charging is only ever initiated by the scheduler (keeper model), so the
  same design maps onto an on-chain keeper later.

## Why it matters

Recurring payments bury the *authorization* inside each provider's proprietary model, which makes the
rules unportable, unenforceable, and unauditable. Subscription Warden makes the authorization a
first-class, rail-neutral object and puts a scheduler + ledger in front of any rail. The payment rail
is quarantined behind one interface, so swapping a card rail for an on-chain rail is meant to be
*deleting one directory*, not a refactor — a guarantee enforced by an automated portability test.

## What is real vs mock

| Real | Mock |
|---|---|
| Agent, Warden, Scheduler, Ledger (deterministic, reproducible) | Merchant **acquirer / processor** (`scripts/mock-merchant.ts`) |
| Prava **Sandbox** authentication + recurring session creation | — |

No real card, no real funds move in any run.

## Prava integration — status

**Verified against the real Prava Sandbox:**
- Real Prava Sandbox authentication was verified.
- Real recurring authorization session creation was verified.
- The hosted authorization flow was successfully launched.

**Implemented in this codebase:**
- Pending-state persistence and asynchronous resume orchestration are implemented.
- Mandate resolution and credential flows are contract-tested.
- The deterministic rail validates the full subscription lifecycle reproducibly.

**We do _not_ claim:** a mandate was activated, a credential was issued, a Prava charge was completed,
a real merchant received funds, or that any real money moved.

The verified endpoint mapping and the exact prerequisites are in
[`docs/PRAVA_SANDBOX_IMPLEMENTATION.md`](docs/PRAVA_SANDBOX_IMPLEMENTATION.md).

## Run it (all offline, no accounts)

```bash
npm install
npm run demo              # agent RENEW → Warden approves → scheduler charges → Mock Merchant pays → ledger success
npm run demo:renegotiate  # merchant raises the price → agent RENEGOTIATE → Warden blocks → 0 rail/merchant calls
npm test                  # state machine + agent + portability + adapters + sandbox contract + acceptance
```

## Verification

```
npx tsc --noEmit
npm run test:agent            # policy decisions, decision-log redaction, portability (no network)
npm run test:prava-sandbox    # sandbox adapter contract tests against a stub REST client (no network)
npm run test:adapter          # CLI adapter contract tests (no network)
npm run test:acceptance       # paid / declined / timeout / pending-resume / auth-failure rollback
npm run demo
npm run demo:renegotiate
npm run check:isolation       # no vendor name leaks outside the rail adapter
```

## Safety posture

- API keys are read only from the environment (`RAIL_SANDBOX_SECRET_KEY`) and are never logged or committed.
- Card token, dynamic CVV, cryptogram and session credentials are never written to logs or the decision log.
- The agent decision log is scrubbed of any secret-looking field before persistence.
- Runtime data lives in `data/` and is git-ignored.

See [`README.md`](README.md) for the architecture, lifecycle state machine, retry/idempotency model,
and the self-enforced caps.
