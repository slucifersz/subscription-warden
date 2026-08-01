# Subscription Warden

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
│ ① Agent (OpenAI)        rail-blind — placeholder this round  │
├─────────────────────────────────────────────────────────────┤
│ ② Domain                SubscriptionTerms + state machine    │  ← the core asset
│                         (rail-agnostic, no vendor concepts)  │
├─────────────────────────────────────────────────────────────┤
│ ③ Ledger                scheduler (sole charge initiator),   │
│                         charge ledger, self-enforced caps    │
├─────────────────────────────────────────────────────────────┤
│ ④ PaymentRail (adapter) Mock Rail  |  Prava CLI  |  Chain…   │  ← pluggable
└─────────────────────────────────────────────────────────────┘
   dependency direction:  app → ledger → domain,  ledger → rail interface
```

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

## The three adapters and their jobs

Because the rail is pluggable, the same scheduler → charge → ledger loop runs against any of these.

### Mock Rail — `src/rails/mock/`
No external calls. Authorizations activate instantly; charges mint fake credentials and submit them to the Mock Merchant. This makes the **entire loop run unattended and reproducibly** — it's the default for the demo.

### Prava Adapter — `src/rails/prava/`
Wraps the official **Prava CLI** (`@prava-sdk/cli`). The mandate/recurring surface is CLI-only (local Ed25519 keypair via `prava setup`, no API key). Responsibilities:
- create a **monthly mandate** (`--frequency monthly --scope listed`),
- parse the asynchronous **approval session** from CLI output (URL and/or `session` id, on stdout *or* stderr, ANSI-tolerant),
- **persist the pending authorization** (approval URL + session id) so approval can happen out-of-band,
- **resume** after passkey approval: poll → list → match the mandate by terms → charge → merchant checkout.

Prava issues *single-use card credentials*, not a settled charge — see the two-legged flow below.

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
npm run demo                 # RAIL_MODE defaults to "mock": full loop, fully reproducible
DEMO_AMOUNT=1.13 npm run demo  # force a declined period
DEMO_AMOUNT=1.99 npm run demo  # force a timeout (unknown-outcome) period

npm run test                 # state-machine + adapter + acceptance tests
npm run check:isolation      # asserts no vendor name leaks outside the rail adapter
```

`npm run demo` prints the created subscription, the scheduler picking up period 0, the merchant outcome, and the final ledger record.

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

## Prava integration — real status

**Implemented and working in the Prava CLI adapter:**
- Monthly mandate creation (`--frequency monthly --scope listed`).
- Asynchronous **approval-session parsing** — recovers the approval URL and/or `session` id from CLI output, whether it lands on stdout or stderr, with ANSI color codes, as JSON or plain text; rebuilds the collect URL from a session id when the URL is absent; fails loudly (with redacted output) rather than returning a resumeless "pending."
- **Pending persistence** — the approval URL and session id are saved so the passkey approval can happen out-of-band.
- **Resume support** — after approval: poll → list → match the mandate by its terms → mint credentials → merchant checkout → ledger.

**Why the demo defaults to Mock Rail:** the Prava CLI (mandate flow) is **Live-only** — it has no sandbox, and `collect.prava.space` requires a **real card**. To keep the hackathon demo stable and reproducible for judges, the default end-to-end run uses the Mock Rail. The Prava path is real code, exercised by adapter tests against a faked CLI runner, and runnable live with a real card + browser passkey.

**What we do _not_ claim:**
- We do **not** claim a completed **Prava Live charge**.
- We do **not** claim a **real merchant received funds**.

**On the test-card failure:** the Prava CLI is Live-only and sandbox test cards cannot be used against `collect.prava.space`. This is **not** a regional restriction — it's simply that there's no sandbox for the mandate flow, so test cards don't apply to a production collection endpoint.

---

## Current limitations

- The **AI/agent layer (①)** is a placeholder — terms are hardcoded in the demo, not yet generated from natural language.
- **No UI** yet — the flow runs from the CLI. (`app/` is reserved.)
- **Single user, single currency (USD)**, JSON-file persistence — deliberate 48h scoping, not production storage.
- A **real Prava Live charge** has not been executed end-to-end; it requires a real card and a browser passkey approval on an operator's machine.
- Retry cadence in the demo is compressed to seconds; the production 1/3/7-day schedule is defined but not exercised.

## Next steps

- Wire up the **agent layer**: turn a natural-language request into `SubscriptionTerms`, and add renegotiation when a subscription hits `past_due`.
- Execute and screen-record a **real Prava Live** mandate + charge with a real card.
- Add the **on-chain rail adapter** (the reason the rail is quarantined) and confirm the swap is a one-directory change.
- Build the **reconciliation layer** on top of the recorded variance, and a UI over the ledger.

---

## Project layout

```
src/
  agent/          ① placeholder (no rail imports allowed)
  domain/         ② SubscriptionTerms, money, state machine
  ledger/         ③ scheduler, charge ledger, self-enforced caps
  rails/
    index.ts        PaymentRail interface + rail-agnostic error codes
    factory.ts      createRail(RAIL_MODE)
    checkout.ts     shared merchant-checkout submission
    mock/           Mock Rail
    prava/          Prava CLI adapter (the only place the vendor name lives)
scripts/          demo, demo:resume, mock-merchant, acceptance tests
```

Design notes and the rail capability comparison live in [`SPEC.md`](SPEC.md) and [`RAIL_COMPARISON.md`](RAIL_COMPARISON.md).
