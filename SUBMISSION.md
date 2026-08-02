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

---

# Devfolio submission (copy-paste)

**1. Project Name**

Subscription Warden

**2. One-line Pitch**

Subscription Warden is a policy-controlled subscription agent that turns recurring payments into bounded, auditable authorizations.

**3. Problem**

Recurring payments bury the *authorization* — "$X/month, up to N times, up to $Y total, only for this merchant" — inside each provider's proprietary model, which makes the rules unportable, unenforceable, and unauditable. Worse, handing an AI agent a payment method today means handing it unbounded access to money: there is no standard object that says how much authority the agent actually has, and no audit trail of authorized-vs-charged.

**4. Solution**

Subscription Warden makes the authorization a first-class, rail-neutral object (`SubscriptionTerms`) and puts a policy agent, an enforcing Warden, a scheduler, and an auditable ledger in front of any payment rail. The agent decides what to do each period; the Warden enforces the authorization boundaries; the scheduler is the only thing that charges; the ledger records authorized vs charged. The rail itself is a thin, swappable adapter — the agent gets commercial authority without getting an open wallet.

**5. Why It Is Agentic**

A rail-blind Renewal Agent autonomously decides one of `renew / renegotiate / retry / pause / cancel / escalate` from pure facts (quote, authorized amount, cumulative spent, periods used, state, failure history) — it reasons about renewals rather than firing a fixed cron. Every decision is written to an auditable log with its reason. Crucially, the agent is *bounded*: the deterministic Warden independently enforces merchant scope, single-period cap, maxPeriods, maxTotalAmount, and idempotency, and **vetoes** any decision that would breach them.

**6. How Prava Is Used**

Prava is the payment rail. We integrated the **Prava Sandbox** for real authentication, real recurring authorization **session creation** (`POST /v1/sessions` with `mandate_setup`), and orchestration of the **hosted authorization** flow. The adapter maps 1:1 onto the official REST endpoints (verified against the docs before coding), and the mandate-resolution and credential paths are contract-tested offline. We do **not** claim mandate activation, credential issuance, a completed charge, or any real money movement.

**7. Technical Architecture**

Four layers plus an orchestrator: ① rail-blind Agent → ② Domain (`SubscriptionTerms` + explicit state machine) → ③ Ledger (scheduler = sole charge initiator, charge ledger, decision log, self-enforced caps); the **Warden** composes agent + ledger and enforces the authorization boundaries; ④ pluggable PaymentRail adapters (Mock, Prava CLI, Prava Sandbox REST). Dependency direction: `warden → agent + ledger → domain`, `ledger → rail interface`. The agent never imports a rail; the core never imports a vendor adapter (guarded by an automated portability test and an isolation check). TypeScript + tsx, JSON-file persistence, all network access behind injectable seams.

**8. What Works Today**

The full Mock-rail loop runs end to end, unattended and reproducibly: agent decision → Warden enforcement → scheduler charge → mock merchant → ledger. Renegotiation-on-price-increase is blocked with zero rail/merchant calls. Retries/idempotency, cumulative + per-period caps, `past_due` handling, and decision-log redaction all work and are tested. Prava Sandbox authentication and recurring-session creation were verified; adapter contract tests and a portability test pass with no network.

**9. Real vs Deterministic Validation**

Real: the agent, Warden, scheduler, and ledger; plus Prava **sandbox** authentication and session creation. Deterministic: the Mock rail validates the complete subscription lifecycle and the exception paths (declined, unknown-outcome timeout, retries, authorization-failure rollback) reproducibly. The merchant acquirer/processor is always mocked — no real card, no real funds.

**10. Limitations**

Terms are hardcoded in the demo (natural-language → `SubscriptionTerms` is future work). Renegotiation stops at the decision (minting a new authorization version is not yet wired). No UI; single user; USD only; JSON-file storage. Mandate activation, credential issuance, and a completed Prava charge are contract-tested only and are not claimed as completed. Demo retry cadence is compressed to seconds.

**11. Repository Setup Commands**

```bash
git clone https://github.com/slucifersz/subscription-warden.git
cd subscription-warden
npm install
npm run demo              # agent RENEW → Warden approves → scheduler charges → mock merchant pays → ledger success
npm run demo:renegotiate  # price increase → agent RENEGOTIATE → Warden blocks → 0 rail/merchant calls
npm test                  # state + agent + portability + adapters + sandbox contract + acceptance
```
