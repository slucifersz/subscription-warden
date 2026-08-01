# Prava Sandbox Integration — Research & Implementation Notes

Status date: 2026-08-02. Branch: `feat/prava-sandbox`.

This document records what was **verified against official Prava sources** before any
code was written, the adapter design that follows from it, and the exact items that
**block a fully unattended closed loop**. Every endpoint below was confirmed by fetching
the official docs pages directly (URLs cited). Nothing here was guessed from memory.

> Scope rule reminder: the vendor name only appears under `src/rails/**`, in `scripts/`,
> and in root docs. The core (agent / warden / domain / ledger / scheduler) never sees it.

---

## 1. Is the sandbox real and open?

**Yes — self-serve, no waitlist.** "Sandbox is self-serve: start building immediately."
Production may need extra verification.
Source: https://docs.prava.space/authentication.md , https://docs.prava.space/api-reference/testing.md

## 2. Base URLs (verified)

| Environment | REST base URL |
|---|---|
| Sandbox | `https://sandbox.api.prava.space` |
| Live | `https://api.prava.space` |

Source: https://docs.prava.space/authentication.md

## 3. Authentication (verified)

- Server-side **secret key** as a Bearer token: `Authorization: Bearer sk_test_...` (sandbox)
  / `sk_live_...` (live).
- Client **publishable key** `pk_test_*` / `pk_live_*` for the browser SDK.
- Environment is selected by **key prefix**, not a flag. No OAuth on the REST path.

Source: https://docs.prava.space/authentication.md

In this project the sandbox secret key is read from the env var **`RAIL_SANDBOX_SECRET_KEY`**
(vendor-neutral name, per the repo's isolation rule). It is only ever read inside the rail
adapter/factory and is never logged or committed.

## 4. Authorization object model (verified)

The core object is a **Session** (`POST /v1/sessions`). A recurring authorization is set up by
adding a `mandate_setup` block to the session; there is **no standalone mandate-create endpoint**
and **no separate Payment Intent** object. Mandates are created through the Session API, then
charged via the mandate endpoint.

- Create session (with mandate setup): `POST /v1/sessions`
- List mandates (to resolve the id after approval): `GET /v1/mandates`
- Charge a mandate: `POST /v1/mandates/{id}/charge`

Sources: https://docs.prava.space/api-reference/create-session ,
https://docs.prava.space/concepts/mandates.md ,
https://docs.prava.space/api-reference/mandate-list ,
https://docs.prava.space/api-reference/mandate-charge.md

### 4.1 Create-session request (mandate setup) — verified shape

```json
{
  "user_id": "user_123",
  "user_email": "jane@example.com",
  "total_amount": "40.00",
  "currency": "USD",
  "purchase_context": [{
    "merchant_details": { "name": "Acme Store", "url": "https://acme.example.com", "country_code_iso2": "US" },
    "product_details": [{ "description": "Monthly plan", "unit_price": "40.00" }]
  }],
  "mandate_setup": {
    "intent": "mandate_setup",
    "recurring_frequency": "monthly",
    "merchant_scope": "listed",
    "max_charges": 12
  }
}
```

Response (verified): `session_id`, `session_token`, `iframe_url` (the approval surface),
`order_id`, `expires_at`, `authorizeOnly: true`.

### 4.2 List mandates row — verified shape

```json
{
  "id": "mdt_123", "status": "active", "recurringFrequency": "monthly",
  "merchantScope": "listed", "merchantName": "Acme Store",
  "approvedAmount": "40.00", "currency": "USD", "validUntil": "..."
}
```
Filter params: `customer_id`, `standing_only=true`. Source: mandate-list URL above.

### 4.3 Mandate charge — verified shape

Request: `{ "amount": "40.00", "reference": "invoice_2026_07" }`
Response:
```json
{
  "mandateId": "mdt_123", "transactionId": "txn_9", "status": "awaiting_result",
  "fetchStatus": "SUCCESS", "deduplicated": false,
  "credentials": { "token": "…", "dynamicCvv": "…", "expiryMonth": "12", "expiryYear": "2030" }
}
```
Source: https://docs.prava.space/api-reference/mandate-charge.md

## 5. Test cards / OTP / passkey (verified — with one caveat)

- Docs **Test Cards** page publishes concrete Visa sandbox numbers (pattern `4622 9431 2313 XXXX`,
  expiry `12/27`, per-card CVVs) and **test OTP `456789`**.
  Source: https://docs.prava.space/api-reference/test-cards
- **Caveat:** the `prava-skills` repo `test-data.md` says sandbox cards are "provided by the Prava
  team … during onboarding." If the published numbers do not work, cards must be requested. This is
  the one gating ambiguity for a card that actually authorizes.
- **Passkey is REAL WebAuthn even in sandbox** — a human Touch ID / Face ID / security-key approval
  is required; it cannot be bypassed programmatically.
  Source: https://docs.prava.space/api-reference/testing.md

## 6. Query authorization / payment status (verified)

`GET /v1/sessions/{sessionId}/payment-result` — statuses: `pending`, `awaiting_result`,
`completed`, `failed`. For the one-time checkout flow, the single-use credential appears on
`transactions[].line_items[]` (`token`, `dynamic_cvv`, `expiry_month`, `expiry_year`, `txn_ref_id`)
only while status is `awaiting_result`.
Source: https://docs.prava.space/api-reference/get-payment-result.md

For the **recurring** flow we use, the credential comes from the **mandate charge** response (4.3),
and the mandate id is resolved from **List Mandates** (4.2).

## 7. Reporting APPROVED / DECLINED (verified)

Session checkout flow: `POST /v1/sessions/{sessionId}/report-status` with
`{ "txn_ref_id", "txn_status": "APPROVED" | "DECLINED", "authorization_code", "response_code" }`
→ `{ "status": "confirmed", "visa_confirmation": "SUCCESS" }`.
Source: https://docs.prava.space/api-reference/report-status.md

**Outcome delivery is polling-based; no webhook was found in official docs.**
A REST "report status" for a **mandate** charge (as opposed to a session) is **NOT documented**
(the CLI has `prava mandate report`, but no REST path was confirmed). We therefore treat reporting
back to Prava on the mandate path as **best-effort / out of scope for closing our ledger** — our
Mock Merchant is the acquirer of record for the demo.

## 8. Recurring support (verified)

Yes: `recurring_frequency` ∈ `one_time | weekly | monthly | yearly`; recurring is merchant-locked
(`merchant_scope: "listed"`), one charge per period. **Scheduled auto-charging is "coming next" —
the integrator still initiates each charge.** This is exactly our model: the **Scheduler** is the
sole charge initiator. Source: https://docs.prava.space/concepts/mandates.md

## 9. Prerequisites

- Sign up at `dashboard.prava.space`, generate `pk_test_` / `sk_test_` keys. No acquirer/processor
  onboarding for the sandbox REST path. A merchant account is implied by the secret key.
- Real authorizing **test cards may require contacting Prava** (see §5 caveat).
Source: https://docs.prava.space/api-reference/testing.md

## 10. Official SDKs

- Browser/merchant: `@prava-sdk/core` (`collectPAN`, `PravaSDK`) — env inferred from `pk_` prefix.
- Agent CLI: `@prava-sdk/cli` — host via `PRAVA_SERVER_URL`.
We integrate the **REST API directly** (Node `fetch`), so no SDK dependency is added.
Source: `Prava-Payments/prava-skills` (`sdk-api-reference.md`, `prava-pay/SKILL.md`).

---

## Adapter design (what we built this round)

New adapter: `src/rails/prava-sandbox/` implementing the existing rail-agnostic `PaymentRail`
interface. It maps 1:1 onto the verified endpoints:

| PaymentRail method | Sandbox REST call |
|---|---|
| `createAuthorization(terms)` | `POST /v1/sessions` with `mandate_setup` → returns `{ railAuthId: null, approvalUrl: iframe_url, sessionId, requiresUserAction: true }` |
| `waitForActivation(terms)` | `GET /v1/mandates?customer_id=…&standing_only=true` → match `status=active` + merchant + amount + currency + `recurringFrequency` → mandate id |
| `getAuthorization(id)` | `GET /v1/mandates` → find row → map status to agnostic enum |
| `charge({id, amount, reference})` | `POST /v1/mandates/{id}/charge` → extract `credentials` → submit to the **Mock Merchant** checkout (leg 2) |
| `cancelAuthorization(id)` | **not wired** — no REST cancel path verified; returns `{ ok: false }` rather than call an unverified endpoint |
| `capabilities()` | `nativeRecurring: true`, `enforcesMaxTotal: false`, `enforcesMaxCharges: false`, `fundsReserved: false` |

- **All network access is behind an injectable `httpClient` seam.** Automated tests inject a stub
  and never touch the network. The real client sets `Authorization: Bearer <RAIL_SANDBOX_SECRET_KEY>`
  against `https://sandbox.api.prava.space`.
- **Vendor types never leak.** The adapter returns only `PaymentRail`/`RailErrorCode` types. The
  agent/warden/domain/ledger/scheduler are unchanged and unaware of it (guarded by the portability
  test and `check:isolation`).
- **Secrets are never logged.** API key, card token, dynamic CVV, cryptogram and passkey are never
  written to logs or the decision log.

### Real vs Mock boundary

| Real (when the user runs it with a key) | Mock |
|---|---|
| Agent decision, Warden enforcement, Scheduler, Ledger | Merchant **acquirer / processor** (`scripts/mock-merchant.ts`) |
| Prava **sandbox** authorization (`POST /v1/sessions`) | — |
| Prava **sandbox** mandate charge / credential (`POST /v1/mandates/{id}/charge`) | — |

No real bank card, no real funds movement: the sandbox mints test credentials which are submitted
to our Mock Merchant, which decides paid/declined.

### Rail modes

| `RAIL_MODE` | Meaning |
|---|---|
| `mock` (default) | fully offline loop; unchanged |
| `prava` | CLI **Live** path; unchanged |
| `prava-sandbox` | **new** REST **Sandbox** path (this document) |

### Commands added

- `npm run test:prava-sandbox` — offline stub tests (no network).
- `npm run demo:prava-sandbox` — creates a **real** sandbox session *only if* `RAIL_SANDBOX_SECRET_KEY`
  is set; otherwise prints the blocker and exits without any network call.
- `npm run demo:prava-sandbox:resume -- --subscription <id>` — after the human passkey approval,
  resolves the mandate, charges, settles at the Mock Merchant, updates the ledger.

---

## BLOCKED BY (a fully unattended sandbox run is not possible from CI)

The sandbox is **documented and closed-loop-capable**, and the adapter is fully implemented and
unit-tested offline. Actually executing a **real** sandbox charge requires manual, human, and
account steps that this environment cannot perform and that must not be faked:

1. **BLOCKED BY: sandbox secret key.** No `sk_test_` key is provisioned. A user must sign up at
   `dashboard.prava.space`, create sandbox keys, and export `RAIL_SANDBOX_SECRET_KEY`. Until then
   `demo:prava-sandbox` refuses to make any call.
2. **BLOCKED BY: real passkey (WebAuthn).** Sandbox approval requires a genuine biometric/security-key
   gesture in the browser. It cannot be automated or bypassed — this is the manual step in the demo.
3. **BLOCKED BY: authorizing test card (possibly).** The docs publish card numbers, but the skills
   repo says cards may be issued by Prava at onboarding. If the published numbers do not authorize,
   the user must request sandbox cards.
4. **No mandate-level REST report-status** was found; reporting the acquiring outcome back to Prava
   on the mandate path is left as best-effort (our Mock Merchant is the acquirer of record).

**We did NOT:** call Prava Live, create any `collect.prava.space` / sandbox session, fabricate any
endpoint or success result, or hardcode any credential. All automated tests run against a stub.
