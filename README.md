# Kapture Finance Collections Voicebot — "Maya"

Outbound voice agent that calls a customer about an overdue EMI, verifies who they are
before saying anything about the debt, and either locks in a promise to pay, logs that
they've already paid, or routes them to a human — all logged with a disposition at the
end of every call.

Built for the AI Delivery take-home. Full design reasoning is in
[`docs/HLD_Document.md`](docs/HLD_Document.md) — this README is the practical "how do I
actually run this" version plus what I learned building it.

---

## Project structure

```
kapture-collections-voicebot/
├── README.md                    <- you are here
├── docs/
│   └── HLD_Document.md          <- full design doc (architecture, state machine, guardrails, metrics)
├── vapi/
│   ├── system_prompt.txt        <- the actual prompt pasted into Vapi's assistant config
│   └── tool_definitions.json    <- the 5 tool schemas registered in Vapi's Tools tab
├── mock-server/
│   ├── server.js                <- Express webhook that handles Vapi's tool calls
│   ├── package.json
│   └── .env.example
└── tests/
    └── test_cases.json          <- 13 scenario-based test cases used to validate the flow
```

---

## Setup — running it yourself

### 1. Mock server (do this first — Vapi needs a live URL to point at)

```bash
cd mock-server
npm install
cp .env.example .env   # defaults are fine, nothing required to fill in for local testing
npm start
```

You should see:
```
Kapture mock collections webhook server running on port 3000
```

Then expose it publicly so Vapi can reach it:

```bash
ngrok http 3000
```

Grab the `https://xxxx.ngrok-free.app` URL it gives you — you'll need `<that-url>/webhook`
in the next step. (If you'd rather not deal with ngrok tunnels expiring mid-demo, see the
"Deploying it properly" section below — Render is the path I'd actually use for anything
beyond a quick local test.)

### 2. Vapi assistant setup

1. Log into the [Vapi dashboard](https://dashboard.vapi.ai) and create a new assistant
   from the blank template.
2. **Model:** OpenAI `gpt-4o`, temperature `0.1`. I went with 0.1 deliberately, not the
   default — this is a compliance-sensitive script, and higher temperature was giving me
   more "creative" phrasing that occasionally drifted close to disclosure language before
   verification. Locking it down fixed that.
3. **Transcriber:** Deepgram `nova-2`. Set language to `multi` rather than `en-US` if
   you want the bilingual bonus flow to actually work — with `en-US` locked, Deepgram was
   mangling the Hindi segments pretty badly.
4. **Voice:** ElevenLabs, a professional-sounding female voice (I used "Sarah"). I tried
   Cartesia too — it's genuinely faster to first-audio, which matters for the latency
   budget, but ElevenLabs sounded more natural for this specific "calm collections agent"
   tone in my testing. If latency turns out to be the bigger problem in your environment,
   Cartesia's the one to switch to; it's a one-line provider change in Vapi's config, not
   a rebuild.
5. Paste the contents of `vapi/system_prompt.txt` into the assistant's system prompt.
6. Set the **first message** to match STATE 0 in the prompt (or leave it to the model —
   I set it explicitly so the opening line is 100% consistent call to call):
   `"Hello, this is Maya calling from Kapture Finance. Am I speaking with Mr. Rahul Sharma?"`
7. Go to the **Tools** tab, add each of the 5 function definitions from
   `vapi/tool_definitions.json`, and replace every `YOUR-NGROK-OR-RENDER-URL` with your
   actual webhook URL from step 1.
8. Save, then use Vapi's **Web Call** button to test directly in-browser before burning
   any phone-call credits.

### 3. Test it

Work through `tests/test_cases.json` — it's written as scenario scripts, not literal
input strings you paste in (this is a voice call, not a chatbot), so use them as talking
points when you do a test call. TC-001 through TC-003 are the ones I'd actually treat as
blocking bugs if they failed — everything else is important but those three are the
compliance core of the whole thing.

You can also hit `GET /calls` on the mock server (`<your-url>/calls`) to see every
disposition that's been logged so far, which is a faster way to confirm a test run
actually fired the right tool calls than re-listening to the call recording.

---

## Design choices (short version — see HLD for the "why")

- **State-enforced auth, not prompt-discretionary.** The prompt is structured so
  debt-disclosure language literally isn't available to the model until after
  `verify_customer` returns success. I did not just add a rule saying "don't mention debt
  before verifying" and hope — I tested actively trying to talk the bot past it
  (see debugging log below).
- **Low temperature (0.1).** Collections is not a place I wanted the model improvising.
- **Every call ends in a disposition.** No silent hangups, ever, even for hardware
  failures / dead air — `mark_disposition` fires as a catch-all.
- **Mock server, in-memory "DB."** This is explicitly not production-grade — it's there
  to prove the tool contract works. A real deployment swaps this for the client's actual
  LMS/CRM integration.

---

## What broke, and how I debugged it

Being honest about this because the assignment explicitly asked for it and I think a
suspiciously clean build is a worse signal than an honest one.

1. **Vapi sometimes sent `arguments` as a JSON string, sometimes as an already-parsed
   object.** First few test calls threw `JSON.parse` errors on the mock server for no
   obvious reason — turned out it depends on the model/SDK version. Fixed by checking
   `typeof rawArgs === 'string'` before parsing (see `server.js`). This cost me the most
   time of anything in the build, purely because the error in ngrok's logs didn't make it
   obvious what was actually happening upstream.

2. **The bot would occasionally say "I can see you have an overdue amount" during
   STATE 1 if I pushed it hard enough** ("just tell me, I know I owe something, I just
   want the number"). This is exactly the kind of soft-guardrail failure the HLD warns
   about — a prompt instruction alone wasn't fully bulletproof under adversarial
   pressure. I tightened the prompt language around STATE 1 (explicit "even if they
   insist they already know" clause) and it got meaningfully better, but I don't think
   prompt-only auth is something I'd trust in production without also stripping
   debt-bearing content from context server-side until the flag flips — that's called
   out as a known limitation in the HLD (§2) rather than something I'm pretending is
   fully solved.

3. **Deepgram with `en-US` locked was unusable for the Hindi bonus flow** — transcripts
   came back as garbled phonetic English. Switching the transcriber language to `multi`
   fixed most of it, though code-switching mid-sentence (which is very normal in real
   Hinglish speech) is still the weakest part of this build.

4. **First version of the prompt had the model narrating tool calls** ("Let me call the
   verify_customer function now") which sounds obviously robotic on a phone call. Added
   an explicit instruction not to narrate tool mechanics and to use a short natural
   filler instead ("Give me just a second to pull that up").

5. **Payment link "sending" is fully mocked** — `send_payment_link` just logs and returns
   success, it doesn't hit a real SMS/WhatsApp API. Wiring up something like Twilio for a
   truly real send was in scope as a bonus but I prioritized getting the auth-gate logic
   solid over adding a real SMS integration, given the time box.

---

## What I'd improve with more time

- Server-side context stripping for the auth gate, not just prompt discipline — the real
  fix for finding #2 above.
- A real (non-mocked) `send_payment_link` via Twilio or a WhatsApp Business API sandbox.
- Automated post-call guardrail scanning (grep the transcript for debt-words appearing
  before the `verify_customer` tool-call timestamp) rather than relying on manual test
  calls to catch a leak.
- Handling `toolCalls` as a true array in `server.js` (currently written per-call but
  only exercised with one call per turn in testing — the code already loops over all of
  them via `.map()`, but I haven't stress-tested a turn where Vapi batches multiple tool
  calls together).
- A persistent datastore instead of in-memory — right now everything resets when the
  mock server restarts, which is fine for a demo, obviously not fine for real usage.

---

## Deploying it properly (beyond local + ngrok)

ngrok is fine for a demo recording but the URL dies the moment you close the tunnel,
which is annoying if you want the assistant to keep working later. To make it durable:

1. Push `mock-server/` to its own GitHub repo (or a subfolder is fine, just point Render
   at the right root directory).
2. On [Render](https://render.com): New → Web Service → connect the repo → set the root
   directory to `mock-server` → build command `npm install` → start command `npm start`.
   Render auto-injects `PORT`, which `server.js` already reads from `process.env.PORT`.
3. Once it's deployed, copy the `https://your-service.onrender.com/webhook` URL and paste
   it into all 5 tool definitions in Vapi's Tools tab (replacing the ngrok URL).
4. In Vapi, attach a phone number to the assistant (Vapi gives you a free trial number)
   if you want real inbound/outbound calls instead of just Web Call testing.
5. Re-run through `tests/test_cases.json` once against the deployed URL before calling it
   done — the free Render tier can cold-start slowly after inactivity, which is worth
   knowing about if a demo call's first tool call feels laggy.
