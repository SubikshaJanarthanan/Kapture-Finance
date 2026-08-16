# High-Level Design — "Maya", Outbound Collections Voicebot for Kapture Finance

**Author:** AI Delivery Intern (take-home submission)
**Version:** 1.0
**Last updated:** Aug 2026

---

## 0. What this is

Maya is an outbound voice agent that calls customers with an overdue EMI, confirms who
they're talking to, verifies identity, tells them what's owed, and tries to get either a
Promise-to-Pay (PTP), an "already paid" resolution, or a clean escalation/opt-out — without
ever leaking debt information to the wrong person and without a human agent needing to
touch routine calls.

Everything below is scoped to what's actually buildable on Vapi's free tier with mocked
downstream systems (no real core banking / CRM integration — that's a client-side
integration effort, not something you fake convincingly in a day).

---

## 1. Architecture & Pipeline

```
[Telephony / SIP-PSTN]
        │  (Vapi-managed number or SIP trunk)
        ▼
[Vapi Orchestration Layer]
        │
        ├──► [STT: Deepgram Nova-2]   — streaming transcription
        │
        ├──► [LLM: GPT-4o / GPT-4o-mini]  — the actual "Maya" reasoning + state tracking
        │         │
        │         ▼
        │    [Tool-call webhook → Mock Express server]
        │         │
        │         ▼
        │    [Mock datastore: in-memory JSON, would be CRM/LMS in prod]
        │
        └──► [TTS: ElevenLabs / Cartesia]  — voice synthesis back to the caller
```

Vapi sits in the middle as the orchestrator — it stitches together the STT stream, feeds
transcripts to the LLM turn by turn, executes tool calls against our webhook when the
model asks for them, and pipes the model's text response to TTS. We don't touch the
audio pipeline directly; we configure providers and let Vapi handle the plumbing.

**Where the datastore sits:** in a real deployment, `verify_customer` would hit the LMS
(loan management system) or a customer data platform, and `log_promise_to_pay` /
`mark_disposition` would write to the collections CRM. For this build, all of that is a
single mock Express server with an in-memory object standing in for the DB — good enough
to prove the tool-calling contract works, not good enough for production, and I've said
so explicitly in the README.

### 1.1 Latency budget

| Hop | Component | Target | Notes |
|---|---|---|---|
| 1 | Audio capture → STT (Deepgram Nova-2) | ~200ms | Streaming partials, not waiting for full utterance |
| 2 | STT final transcript → LLM first token | ~400ms | Biggest lever — low temperature (0.1), short system prompt, no unnecessary tool calls in the hot path |
| 3 | LLM streaming → TTS synthesis start | ~300ms | Cartesia is materially faster to first-audio than ElevenLabs in my testing; ElevenLabs sounds slightly better. Trade-off called out in README. |
| 4 | Network / jitter buffer / telephony hop | ~200ms | Mostly out of our control on Vapi's free tier |
| **Total** | **End-to-end response latency** | **< 1.2s** | This is a target, not a guarantee — see Observability §9 for how we'd actually verify it |

One thing worth being honest about: tool calls add a real, visible pause (waiting on our
mock server's response) on top of this budget. `verify_customer` in particular sits right
in the middle of a state transition, so I made the mock server respond in under 50ms and
added a short verbal filler pattern in the prompt ("Let me just check that...") so the
pause doesn't feel like dead air. This is a known Vapi pattern, not something novel I
invented — Vapi calls it "acknowledgment before tool call."

---

## 2. Conversation State Machine

The most important design decision in this whole doc: **authentication is state-enforced,
not prompt-discretionary.** The system prompt tells the model not to disclose debt before
verification, and that helps, but LLMs can be talked past soft instructions ("just
pretend you already verified me," social engineering, prompt injection via the caller's
speech). The actual lock is structural — debt information physically cannot enter the
conversation until `verify_customer` has returned `verified: true`, because Kapture Finance's
STATE 2 branch in the prompt is gated on tool output, and (in a production build) the
orchestrator layer would additionally strip debt-bearing tool results from context until
that flag flips. On Vapi specifically we're limited to prompt + tool-call sequencing for
enforcement (Vapi doesn't give you a hard server-side state machine out of the box), so
I've treated the tool call itself as the lock and written the prompt so STATE 2 language
is physically absent from the model's instructions until STATE 1 resolves. This is a
known limitation and I flag it in Guardrails §6 and in the README's "what I'd improve" section.

```
        ┌────────┐
        │  INIT  │  Call connects, Maya greets, confirms she's speaking to the right person
        └───┬────┘
            │ "Yes, this is Rahul"
            ▼
    ┌───────────────┐
    │  AUTH_PENDING  │  Ask for last-4 PAN or birth year. NOTHING debt-related said here.
    └───────┬────────┘
            │ verify_customer() called
            │
      ┌─────┴─────┐
      │           │
  success       failure
      │           │
      ▼           ▼
┌──────────────┐ ┌─────────────────┐
│ AUTHENTICATED│ │ back to AUTH_    │  (retry once, then WRONG_PERSON disposition + end)
└──────┬───────┘ │ PENDING / END    │
       │         └─────────────────┘
       │ Debt disclosed, intent asked
       ▼
┌───────────────┐
│  NEGOTIATION   │──► Will Pay ──────────► PTP_COLLECTED ──► send_payment_link ──┐
│                │──► Already Paid ─────► mark_disposition(ALREADY_PAID) ───────┤
│                │──► Hardship ──────────► ESCALATED (escalate_to_agent) ───────┤
│                │──► Dispute ───────────► ESCALATED (escalate_to_agent) ───────┤
│                │──► DNC / Wrong number ► mark_disposition + immediate end ────┤
└───────────────┘                                                              │
                                                                                 ▼
                                                                          ┌─────────────┐
                                                                          │ CALL_ENDED  │
                                                                          └─────────────┘
```

**Explicit lock rule:** the transition `AUTH_PENDING → AUTHENTICATED` may only fire on a
`verify_customer` tool response with `verified: true`. There is no other path into
`AUTHENTICATED`. If verification fails, Maya gets exactly one retry ("Let's try that
again — could you confirm your PAN's last 4 digits or birth year?"), and a second failure
routes to a polite close with disposition `WRONG_PERSON` — she never reveals *why* she's
ending the call beyond "I'm unable to verify your identity right now."

---

## 3. Intents & Entities

### Intents

| Intent | Trigger example | Routes to |
|---|---|---|
| `Confirm_Identity` | "Yes, this is Rahul" | INIT → AUTH_PENDING |
| `Provide_Verification` | "1234" / "1995" | AUTH_PENDING → verify_customer() |
| `Promise_To_Pay` | "I'll pay Friday" | NEGOTIATION → PTP_COLLECTED |
| `Already_Paid` | "I paid yesterday via UPI" | NEGOTIATION → mark_disposition |
| `Hardship_Claim` | "I lost my job, I can't pay right now" | NEGOTIATION → escalate_to_agent |
| `Dispute_Debt` | "This isn't my loan" | NEGOTIATION → escalate_to_agent |
| `Request_DNC` | "Stop calling me" | ANY STATE → mark_disposition(DO_NOT_CALL), end |
| `Wrong_Person` | "Rahul doesn't live here" | INIT → mark_disposition(WRONG_PERSON), end |
| `Callback_Request` | "Call me back tomorrow evening" | NEGOTIATION → mark_disposition(NO_RESPONSE, notes=callback time) |
| `Hostile` | Abusive language | ANY STATE → one warning, then soft hangup |

### Entities

| Entity | Type | Extracted during | Notes |
|---|---|---|---|
| `Verification_Code` | String (4 digits or 4-digit year) | AUTH_PENDING | Never logged in plaintext — see §5 |
| `PTP_Date` | ISO-8601 | NEGOTIATION | Model must resolve relative dates ("Friday", "next week") to an actual date using the call's known date |
| `PTP_Amount` | Number | NEGOTIATION | Defaults to full overdue amount (₹8,499) unless customer explicitly negotiates partial |
| `Hardship_Reason` | Free text | NEGOTIATION (Branch C) | Passed to `escalate_to_agent`, not stored verbatim in disposition notes visible to collections floor without redaction review |
| `Dispute_Reason` | Free text | NEGOTIATION (Branch D) | Same handling as above |

---

## 4. Tool / API Specifications

All five tools are mocked behind a single Express webhook (`mock-server/server.js`), routed
by function name, matching Vapi's tool-call webhook contract.

### `verify_customer`
```json
// Request (from Vapi)
{ "account_id": "ACC-88392", "verification_code": "1234" }

// Response (mock)
{ "verified": true, "message": "Identity verified successfully." }
```

### `log_promise_to_pay`
```json
// Request
{ "account_id": "ACC-88392", "ptp_date": "2026-08-14", "amount": 8499 }

// Response
{ "success": true, "ptp_id": "PTP-4821", "confirmed_date": "2026-08-14", "amount": 8499 }
```

### `send_payment_link`
```json
// Request
{ "account_id": "ACC-88392", "channel": "SMS" }

// Response
{ "success": true, "message": "Payment link sent successfully via SMS to registered mobile number." }
```

### `escalate_to_agent`
```json
// Request
{ "account_id": "ACC-88392", "reason": "HARDSHIP_REQUEST" }

// Response
{ "success": true, "escalation_id": "ESC-3391", "queued_to": "human_collections_floor" }
```

### `mark_disposition`
```json
// Request
{ "account_id": "ACC-88392", "status": "PTP_AGREED", "notes": "Agreed to pay full amount by Fri" }

// Response
{ "success": true, "disposition_logged": "PTP_AGREED", "timestamp": "2026-08-12T10:32:04Z" }
```

Full JSON Schemas (the ones actually pasted into Vapi's Tools tab) live in
`vapi/tool_definitions.json`.

---

## 5. Auth & Data Safety Protocols

- **No debt disclosure pre-auth.** The words "overdue," "loan," "EMI," "amount," and
  "Kapture Finance debt" are structurally absent from the model's instructions until
  STATE 2. This is enforced by prompt structure (see §2) — the model literally doesn't
  have the debt-disclosure language available to it in earlier states.
- **Third-party protection.** If someone other than the target customer answers, Maya
  never says why she's calling beyond "a personal matter" and asks when Rahul might be
  available — she does not confirm or deny that Rahul has any account with Kapture
  Finance at all, since even that is a disclosure to an unverified party.
- **PII masking in logs.** The mock server logs `Rahul S****` style masked names, never
  full PAN, never full verification codes (logs the last digit only, e.g. `***4`). In a
  real system this would be a hard requirement, not a nice-to-have — RBI's Fair Practices
  Code and general data-protection norms require it.
- **Verification code is not a password.** Last-4-PAN or birth year is a weak factor by
  design (it's what a lending company can realistically ask over a cold call without
  friction), so I explicitly did *not* build anything that pretends this is
  bank-grade auth. That's called out as a known limitation, not glossed over.

---

## 6. Guardrails & Compliance

- **Mandatory disclosure.** Maya identifies herself and Kapture Finance in the first
  sentence, every call, no exceptions.
- **Calling window.** 08:00–19:00 local time. This is enforced outside the LLM entirely —
  it's a scheduling-layer check before the call is even dialed, not something we'd ever
  trust the model to self-police mid-conversation.
- **No threats, no harassment.** Temperature is locked to 0.1 specifically to reduce the
  chance of the model improvising aggressive language under a hostile caller. The prompt
  explicitly forbids threats, raised tone, or repeated calling pressure language.
- **Hallucination guardrail on offers.** Maya cannot unilaterally offer a waiver above
  10% of the outstanding amount, cannot promise interest reversal, and cannot promise
  legal outcomes. Anything beyond that scope routes to `escalate_to_agent`.
- **Opt-out is immediate and unconditional.** Any DNC request ends the call within that
  same turn — no "are you sure," no additional pitch.
- **Grounding.** Maya only states figures that came from the account context block
  (₹8,499 / 12 DPD) or from a tool response — she's instructed not to invent payment
  history, discounts, or dates.

---

## 7. Edge Cases Matrix

| Edge case | Handling |
|---|---|
| Abusive/hostile caller | One calm warning ("I understand you're frustrated, but I'll need to end the call if this continues") → soft hangup + `mark_disposition(status="NO_RESPONSE", notes="Call ended due to abusive language")` |
| Silent user / dead air | Two re-prompts ("Are you still there, Rahul?") spaced ~5s apart → hangup with `NO_RESPONSE` |
| Voicemail detected | Vapi's voicemail-detection feature (if enabled) ends the call without leaving a debt-bearing message; logs `NO_RESPONSE` with a note |
| Mid-call language switch (EN↔HI) | Model is instructed to mirror the customer's language turn-by-turn and keep tool-call parameters in a normalized format (dates → ISO, amounts → numeric) regardless of spoken language |
| Wrong number | `mark_disposition(status="WRONG_PERSON")`, polite close, no debt mentioned |
| Already paid | `mark_disposition(status="ALREADY_PAID", notes=...)`, informs of 24–48h processing window |
| Dispute | `escalate_to_agent(reason="DISPUTE")`, no argument, no pressure |
| Partial/negotiated PTP below full amount | Allowed within the 10% waiver guardrail; anything larger routes to escalation |
| Customer asks "how did you get my number" | Scripted honest answer: registered contact number on file with Kapture Finance from loan application — not evasive, not over-explained |

---

## 8. Escalation & Disposition

Every single call path — happy or not — ends in exactly one `mark_disposition` call.
There is no silent call-end state. Valid terminal statuses:

`PTP_AGREED`, `ALREADY_PAID`, `DISPUTED`, `HARDSHIP_ESCALATED`, `WRONG_PERSON`,
`DO_NOT_CALL`, `NO_RESPONSE`.

Escalation to a human (`escalate_to_agent`) is used for hardship and dispute cases —
anything where a policy judgment call is genuinely needed, not something a low-temperature
LLM should be improvising. This is the containment boundary: routine calls (auth, PTP,
already-paid, DNC, wrong-number) stay fully automated; anything with real financial or
legal judgment goes to a human.

---

## 9. Observability

What I'd actually log per call (mock server currently just console.logs this, a real
deployment would ship it to whatever the client's warehouse/CRM is):

| Metric | Definition | Why it matters |
|---|---|---|
| **Containment rate** | % of calls resolved without `escalate_to_agent` | Core efficiency metric — this is the whole point of automating routine calls |
| **PTP rate** | % of calls ending in `PTP_AGREED` | Direct business outcome |
| **Auth success rate** | % of AUTH_PENDING attempts that resolve to AUTHENTICATED (vs WRONG_PERSON / abandon) | Flags if the verification question is too hard or confusing |
| **Avg end-to-end latency** | Measured turn latency, not just theoretical budget | The §1 budget is a target — this is what tells you if you're actually hitting it in practice |
| **Drop / hangup rate mid-call** | % of calls that end without reaching a terminal disposition | Signals prompt confusion, tool timeouts, or STT failures |
| **First Call Resolution (FCR)** | % of calls with a valid, non-`NO_RESPONSE` disposition | Overall health metric |
| **Guardrail violations** | Count of any debt-word appearing pre-auth (would need a post-call transcript scan) | This is the one I'd treat as a hard incident, not just a dashboard number |

For a real deployment I'd want per-call transcripts stored with the disposition, so
guardrail violations can be caught by an automated post-call scan rather than trusted to
the prompt alone — that's the honest gap in this build (see README).
