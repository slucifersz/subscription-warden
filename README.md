# Subscription Warden

> **Subscription Warden gives AI agents commercial authority without giving them unlimited access to money.**

A rail-agnostic **subscription authorization lifecycle agent**: it owns the *terms* of a recurring authorization (amount, cadence, caps) and drives every charge from a scheduler — so the same subscription can settle over a card rail today and an on-chain rail tomorrow, without rewriting the business logic.

> Built for the Agentic Commerce Hackathon (48h). The priority was an honest, reproducible end-to-end slice over feature breadth.

---

## The problem

Recurring payments bury the *authorization* — "you may charge me $10/month, up to 12 times, up to $120 total, only for this merchant" — inside each payment provider's proprietary model. That makes the rules:

- **unportable** — switching rails means re-encoding the terms,
- **unenforceable** — most rails don't enforce a cumulative cap or a max-charge count, and
- **unauditable** — nobody records *authorized vs actually charged* per period.

## The solution

Model the authorization as a first-class, rail-neutral object (`SubscriptionTerms`) and put a **scheduler + ledger** in front of any rail. The rail becomes a thin, swappable adapter. Whatever the rail can't guarantee, the layer above enforces itself. Every charge writes an auditable record of *authorized vs charged*.

The payment rail is deliberately quarantined behind an interface: swapping the card adapter for an on-chain one post-hackathon is meant to be *deleting one directory*, not a refactor.

---

## Architecture — four layers

```
┌─────────────────────────────────────────────────────────────┐
│ ① Agent (rail-blind)    Renewal Agent — decides renew /      │
│                         renegotiate / retry / pause /        │
│                         cancel / escalate over pure facts    │
├─────────────────────────────────────────────────────────────┤
│ ② Domain                SubscriptionTerms + state machine    │  ← the core asset
│                         (rail-agnostic, no vendor concepts)  │
├─────────────────────────────────────────────────────────────┤
│ ③ Ledger                scheduler (sole charge initiator),   │
│                         charge ledger, decision log,         │
│                         self-enforced caps                   │
├─────────────────────────────────────────────────────────────┤
│    Warden               orchestrates ①↔③: facts → agent →   │
│                         enforce authorization boundaries     │
├─────────────────────────────────────────────────────────────┤
│ ④ PaymentRail (adapter) Mock Rail  |  Prava CLI  |  Chain…   │  ← pluggable
└─────────────────────────────────────────────────────────────┘
   dependency: warden → agent + ledger → domain,  ledger → rail interface
   the agent NEVER imports a rail; the ledger NEVER imports a vendor adapter
```

- **The agent decides; the Warden enforces; the scheduler charges.** Three separated responsibilities — no single component both decides *and* moves money.
- **Charges are *always* initiated by the scheduler** (keeper model). Even a "charge now" button only enqueues a job the scheduler consumes.
- **State is an explicit enum**, never a boolean.
- **Every charge records `authorizedAmount` and `chargedAmount`** (plus their variance) — the seed of a reconciliation layer.
- The upper layers read the rail's `capabilities()` and enforce whatever it declares it *won't* (cumulative cap, max periods).

## Subscription lifecycle

Explicit state machine — every transition goes through the domain layer:

```
pending ──approve──▶ active ──┬── charge_failed (retries spent) ──▶ past_due
   │                   │  ▲    │
   │                   │  └──── retry_succeeded
   │              pause│  │resume
   │                   ▼  │
   │                 paused
   │
   └── (all non-terminal states) ──cancel──▶ cancelled
                        active ──expire──▶ expired   (maxPeriods reached / window closed)
```

- `pending` — created, authorization not yet approved on the rail
- `active` — approved; the scheduler charges each due period
- `paused` — temporarily halted, resumable
- `past_due` — a period exhausted its retries → needs human/renegotiation attention
- `cancelled` — terminated (reachable from any non-terminal state)
- `expired` — `maxPeriods` reached or the authorization window closed

---

## The renewal decision — agent decides, Warden enforces

This is what makes Subscription Warden an *agent*, not a cron job. When a period comes due (or a merchant sends a new quote), a **rail-blind Renewal Agent** looks at the facts and recommends one of six actions:

`renew` · `renegotiate` · `retry` · `pause` · `cancel` · `escalate`

The agent sees only rail-agnostic facts — **quote amount, authorized amount, cumulative spent, periods used / max periods, subscription state, and failure history**. It contains **no card, token, CVV, passkey or key**, and it **never calls a rail or touches the ledger** — it only returns a decision plus a reason.

The **Warden** then turns that recommendation into safe action. Regardless of what the agent said, the Warden independently enforces the deterministic **authorization boundaries**:

- **merchant scope** — the quote's merchant must match the authorized merchant,
- **single-period cap** — never charge more than the authorized per-period amount,
- **maxPeriods** — never exceed the authorized number of periods,
- **maxTotalAmount** — projected cumulative spend must stay under the cap,
- **idempotency** — enforced downstream by the scheduler's reference scheme.

A `renew` that would breach any boundary is **vetoed** by the Warden — the agent cannot authorize an over-limit charge. Only an approved `renew` lets the scheduler proceed to charge.

**Default agent is the offline `DeterministicPolicyAgent`** — same facts always produce the same decision, no network, fully reproducible. Every test and every default demo uses it.

An **OpenAI-backed agent is opt-in** (`RENEWAL_AGENT=openai` + `OPENAI_API_KEY`, or the dedicated `npm run demo:openai` path). It receives the same rail-agnostic facts, and its answer is constrained to the decision enum — anything outside it, malformed output, or a failed model call all fall back to **`escalate`**, never to an implicit charge. That parsing-and-fallback contract is covered by an **offline contract test** (`src/agent/openai.test.ts`, injected `fetch`, no network, no key needed). The Warden's boundary checks apply to the model's decision exactly as they do to the policy agent's, so the model cannot authorize an over-limit charge either.

### Agent decision log
Every decision is written to an auditable log with its **reason and the input facts** — so a human can see *why* the agent chose as it did. The log is scrubbed before persistence: any field that looks like a card / token / CVV / passkey / key is redacted, while the legitimate authorization facts (amounts, merchant, counts) are kept.

---

## The three adapters and their jobs

Because the rail is pluggable, the same scheduler → charge → ledger loop runs against any of these.

### Mock Rail — `src/rails/mock/`
No external calls. Authorizations activate instantly; charges mint fake credentials and submit them to the Mock Merchant. This makes the **entire loop run unattended and reproducibly** — it's the default for the demo.

### Prava CLI Adapter (Live) — `src/rails/prava/`
Wraps the official **Prava CLI** (`@prava-sdk/cli`). The mandate/recurring surface is CLI-only (local Ed25519 keypair via `prava setup`, no API key). Responsibilities:
- create a **monthly mandate** (`--frequency monthly --scope listed`),
- parse the asynchronous **approval session** from CLI output (URL and/or `session` id, on stdout *or* stderr, ANSI-tolerant),
- **persist the pending authorization** (approval URL + session id) so approval can happen out-of-band,
- **resume** after approval: poll → list → match the mandate by terms → charge → merchant checkout.

This path is **Live-only** (no sandbox for the CLI). It issues *single-use card credentials*, not a settled charge — see the two-legged flow below.

### Prava Sandbox Adapter (REST) — `src/rails/prava-sandbox/`
Talks to the **Sandbox REST API** (`https://sandbox.api.prava.space`) with an `sk_test_` bearer key — **test credentials, no real card, no real funds**. Every endpoint was verified against the official docs before coding (see [`docs/PRAVA_SANDBOX_IMPLEMENTATION.md`](docs/PRAVA_SANDBOX_IMPLEMENTATION.md)):
- `createAuthorization` → `POST /v1/sessions` with a `mandate_setup` block → returns the approval URL + session id (pending),
- `waitForActivation` → `GET /v1/mandates` → match the row by terms → mandate id,
- `charge` → `POST /v1/mandates/{id}/charge` → mint test credentials → submit to the Mock Merchant.

All network access is behind an injectable client, so its tests run **fully offline**. It only makes real calls when `RAIL_SANDBOX_SECRET_KEY` is set — otherwise the demo prints its blocker and exits without any call.

### Mock Merchant — `scripts/mock-merchant.ts`
A standalone HTTP checkout endpoint standing in for the merchant's own cashier (Prava's sandbox ships no test merchant). It's the **receiving end** that turns credentials into an outcome, and it simulates all three by the cent value:

| Amount ends in | Merchant behavior |
|---|---|
| `.13` | `402 declined` (insufficient funds) |
| `.99` | hangs 120s → client sees a **timeout / unknown outcome** |
| anything else | `200 paid` + order id |

Card charges here are **two-legged**: (1) the rail mints single-use credentials — *no money moves*; (2) those credentials are submitted to the merchant checkout, where the charge actually happens. The ledger records the *merchant-side* outcome as truth.

---

## Quick start

Requires Node 18+.

```bash
npm install
npm run demo         # end-to-end on the Mock Rail (default) — no external accounts needed
```

### Demo commands

```bash
npm run demo                 # RAIL_MODE defaults to "mock": agent RENEW → charge → paid → success
npm run demo:renegotiate     # merchant raises the price → agent RENEGOTIATE → no charge, 0 rail/merchant calls
DEMO_AMOUNT=1.13 npm run demo  # force a declined period
DEMO_AMOUNT=1.99 npm run demo  # force a timeout (unknown-outcome) period

OPENAI_API_KEY=sk-... npm run demo:openai   # same loop, but an OpenAI model makes the decision (mock rail)

npm run demo:prava-sandbox   # create a REAL sandbox authorization — only if RAIL_SANDBOX_SECRET_KEY is set
npm run demo:prava-sandbox:resume -- --subscription <id>   # after approval: charge + settle

npm run test                 # state + agent + portability + adapter + sandbox + acceptance
npm run test:agent           # policy decisions, OpenAI-agent contract, decision-log redaction, portability (no network)
npm run test:prava-sandbox   # sandbox adapter against a stub REST client (no network)
npm run check:isolation      # asserts no vendor name leaks outside the rail adapter
```

`npm run demo` prints the agent's renewal decision, the Warden approving it, the scheduler picking up period 0, the merchant outcome, the decision log, and the final ledger record.

### The agent demos

- **`npm run demo`** — a 1.00 USD quote matches the 1.00 USD authorization. The agent decides **RENEW**, the Warden approves, the scheduler charges, the Mock Merchant pays, the ledger records `success`.
- **`npm run demo:renegotiate`** — the merchant raises the price to 1.20 USD against a 1.00 USD authorization. The agent decides **RENEGOTIATE**, the Warden creates **no charge job**, and the rail/merchant are contacted **zero times** (asserted in the run).
- **`npm run demo:openai`** — the same loop as `npm run demo` on the Mock Rail, with layer ① swapped for the OpenAI-backed agent, so the decision comes from a model instead of the policy. Needs `OPENAI_API_KEY` (optionally `OPENAI_MODEL`); without a key it prints how to set one and exits cleanly without making any request. The model still sees only `RenewalFacts` — no card, token, CVV, passkey or key exists in that type — and the Warden's boundary checks still gate the charge.

### The three scenarios

| `DEMO_AMOUNT` | What you see |
|---|---|
| `1.00` (default) | one `success` record, `variance 0.00`, subscription stays `active` |
| `1.13` | 3 attempts, **each with a new reference**, all `MERCHANT_DECLINED` → `past_due` |
| `1.99` | one reference **replayed** (never a new attempt), settles `MERCHANT_TIMEOUT` → `past_due` |

---

## Retries, idempotency & failure handling

The reference (idempotency key) is `${subscriptionId}:${periodIndex}:${attempt}`.

- **Unknown outcome (timeout)** → replay the **same reference** (up to 3 times). A rail that already processed it de-duplicates; a rail that didn't gets a safe retry. We **never** mint a new reference here — that could double-charge if the original had actually gone through. If it's still unknown after the replays, we stop and move the subscription to `past_due` for manual reconciliation.
- **Explicit failure (declined)** → `attempt + 1`, a **new reference** (the rail clears the key on failure, so replaying the old one would create a brand-new charge). Production cadence is day 1 / 3 / 7; the demo uses seconds.
- **Non-retryable** (`AMOUNT_LIMIT_EXCEEDED`, `MERCHANT_MISMATCH`, `AUTH_NOT_ACTIVE`) → straight to `past_due`, no retry.
- After `MAX_ATTEMPTS` (3) → `past_due`.

### `past_due`
A period that exhausted its retries doesn't silently vanish and isn't blindly re-charged — the subscription lands in `past_due`, an explicit state signaling "needs attention / renegotiation." Nothing further is charged until it's resolved.

### Cumulative cap (self-enforced)
Card rails have no native cumulative-amount ceiling, so **layer ③ enforces `maxTotalAmount` itself**: before each charge it sums prior successful `chargedAmount`s and refuses (→ `past_due`) if this period would breach the cap. `maxPeriods` is enforced the same way. Which caps the layer must enforce is decided by the rail's `capabilities()` declaration — so an on-chain rail that *does* enforce them natively simply flips the flag.

### Ledger
Every attempt writes a record: `authorizedAmount`, `chargedAmount`, **`variance`**, `status`, `railTransactionId`, `railErrorCode`, and the `reference`. Amounts are decimal strings; arithmetic is done in integer cents (never floats). Even when variance is always `0.00` today, recording it is the foundation for the reconciliation layer.

---

## Prava integration — status

Subscription Warden integrates Prava behind the rail-agnostic interface via two adapters: the CLI (Live) adapter and the Sandbox REST adapter.

**Verified against the real Prava Sandbox:**
- Real Prava Sandbox authentication was verified.
- Real recurring authorization session creation was verified.
- The hosted authorization flow was successfully launched.

**Implemented in this codebase:**
- Pending-state persistence and asynchronous resume orchestration are implemented.
- Mandate resolution and credential flows are contract-tested.
- The deterministic rail validates the full subscription lifecycle reproducibly.

**Three rail modes** (`RAIL_MODE`):

| Mode | Meaning | Real calls? |
|---|---|---|
| `mock` (default) | fully offline loop against the Mock Merchant | none |
| `prava` | Prava **CLI Live** path | Live |
| `prava-sandbox` | Prava **Sandbox REST** path (test credentials, no funds) | Sandbox only, and only when `RAIL_SANDBOX_SECRET_KEY` is set |

**Why the demo defaults to Mock Rail:** the sandbox path requires operator credentials (`sk_test_`) and a manual authorization step, so the default, reproducible run for judges uses the deterministic Mock Rail, which validates the full lifecycle end to end. Both Prava adapters are real code, exercised by contract tests against injected stubs (no network), and runnable by an operator with the right credentials. The verified endpoint mapping is in [`docs/PRAVA_SANDBOX_IMPLEMENTATION.md`](docs/PRAVA_SANDBOX_IMPLEMENTATION.md).

**What we do _not_ claim:**
- We do **not** claim a mandate was activated.
- We do **not** claim a credential was issued.
- We do **not** claim a completed Prava charge, that a real merchant received funds, or that any real money moved.

**Real vs Mock boundary (sandbox path):** the real side is the agent, Warden, scheduler, ledger, and the Prava **sandbox** authentication + session creation; the merchant acquirer/processor is always **mocked** (`scripts/mock-merchant.ts`). No real card, no real funds.

---

## Current limitations

- The **agent (①)** makes renewal *decisions*, but the **terms themselves are still hardcoded** in the demo — turning a natural-language request into `SubscriptionTerms` is future work. The default agent is a deterministic policy; the OpenAI agent is opt-in, has a runnable demo path (`npm run demo:openai`) and offline contract tests, but was **not** run against the live OpenAI API in this submission.
- **Renegotiation stops at the decision.** The agent flags `renegotiate`; actually minting a new authorization version is not yet wired end-to-end.
- **No UI** yet — the flow runs from the CLI. (`app/` is reserved.)
- **Single user, single currency (USD)**, JSON-file persistence — deliberate 48h scoping, not production storage.
- The Prava paths (Live and Sandbox) require operator credentials and a manual authorization step to run against the real service. Sandbox authentication and recurring-session creation were verified; mandate activation, credential issuance and a completed charge are contract-tested only and are **not** claimed as completed here.
- Retry cadence in the demo is compressed to seconds; the production 1/3/7-day schedule is defined but not exercised.

## Next steps

- **Terms generation**: turn a natural-language request into `SubscriptionTerms` (the input side of the agent layer).
- **Close the renegotiation loop**: on a `renegotiate` decision, create a new authorization version and cancel the old one.
- Complete a **real Prava Sandbox** authorization end to end with operator credentials, then settle it through the Warden loop.
- Add the **on-chain rail adapter** (the reason the rail is quarantined) and confirm the swap is a one-directory change — the portability test already guards this.
- Build the **reconciliation layer** on top of the recorded variance, and a UI over the ledger and decision log.

---

## Project layout

```
src/
  agent/          ① rail-blind Renewal Agent (policy default, OpenAI optional)
  domain/         ② SubscriptionTerms, money, state machine
  ledger/         ③ scheduler, charge ledger, decision log, self-enforced caps
  warden/         orchestrator: facts → agent → enforce authorization boundaries
  rails/
    index.ts        PaymentRail interface + rail-agnostic error codes
    factory.ts      createRail(RAIL_MODE)
    checkout.ts     shared merchant-checkout submission
    mock/           Mock Rail
    prava/          Prava CLI adapter — Live (vendor name allowed here)
    prava-sandbox/  Prava Sandbox REST adapter (vendor name allowed here)
scripts/          demo, demo:renegotiate, demo:openai, demo:resume, demo:prava-sandbox(+:resume),
                  mock-merchant, acceptance + portability tests
docs/             PRAVA_SANDBOX_IMPLEMENTATION.md (verified endpoints + BLOCKED BY)
```

Design notes live in [`SPEC.md`](SPEC.md).
