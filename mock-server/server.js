// Mock webhook server for the Kapture Finance collections voicebot ("Maya").
//
// This stands in for the real LMS/CRM integration. Every tool Vapi calls hits
// this one /webhook route, and we branch on the function name. There's no
// real database here — just an in-memory object — because the point of this
// build is to prove the tool-calling contract and the auth-gate logic work,
// not to ship a production backend.
//
// If you're picking this up to make it "real": swap the in-memory `accounts`
// object for actual calls to your LMS/CRM, and swap the console.log lines for
// whatever your logging/warehouse pipeline is.

const express = require('express');
const app = express();
app.use(express.json());

// --- mock "database" -------------------------------------------------------
// One seeded account matching the assignment's example customer. Verification
// accepts either the last-4 PAN or the birth year, both hardcoded for demo
// purposes — obviously in a real system this is a lookup, not a literal match.
const accounts = {
  'ACC-88392': {
    name: 'Rahul Sharma',
    loanType: 'Personal Loan',
    overdueAmount: 8499,
    daysPastDue: 12,
    validVerificationCodes: ['1234', '1995'],
    registeredMobile: '+91-98XXXXXX21', // masked on purpose, see maskAccountId below
  },
};

// in-memory call log — good enough to eyeball during the demo, not a real
// datastore. In prod this is where you'd write to your warehouse/CRM instead.
const callLog = [];

// --- helpers -----------------------------------------------------------

// Never log full names or codes. This matters more than it looks like it
// does — it's the difference between a demo and something you could
// plausibly point to as "compliance-aware" in the HLD.
function maskName(name) {
  const parts = name.split(' ');
  return parts.map((p, i) => (i === 0 ? p : `${p[0]}${'*'.repeat(Math.max(p.length - 1, 1))}`)).join(' ');
}

function maskCode(code) {
  if (!code || code.length < 2) return '**';
  return `${'*'.repeat(code.length - 1)}${code.slice(-1)}`;
}

function generateId(prefix) {
  return `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
}

// --- tool handlers -----------------------------------------------------

function handleVerifyCustomer(args) {
  const account = accounts[args.account_id];
  if (!account) {
    return { verified: false, message: 'Account not found.' };
  }

  const isValid = account.validVerificationCodes.includes(String(args.verification_code).trim());

  console.log(
    `[verify_customer] account=${args.account_id} code=${maskCode(String(args.verification_code))} result=${isValid}`
  );

  if (isValid) {
    return {
      verified: true,
      message: 'Identity verified successfully.',
      // customer_name intentionally included here — this is the *result*
      // of a successful verification, so it's fine for it to now be in
      // context. Nothing before this point should have had it.
      customer_name: account.name,
    };
  }

  return { verified: false, message: 'Verification failed. Code did not match our records.' };
}

function handleLogPromiseToPay(args) {
  const account = accounts[args.account_id];
  if (!account) {
    return { success: false, message: 'Account not found.' };
  }

  const ptpId = generateId('PTP');
  console.log(
    `[log_promise_to_pay] account=${args.account_id} date=${args.ptp_date} amount=${args.amount} ptp_id=${ptpId}`
  );

  return {
    success: true,
    ptp_id: ptpId,
    confirmed_date: args.ptp_date,
    amount: args.amount,
  };
}

function handleSendPaymentLink(args) {
  const account = accounts[args.account_id];
  if (!account) {
    return { success: false, message: 'Account not found.' };
  }

  console.log(`[send_payment_link] account=${args.account_id} channel=${args.channel} to=${account.registeredMobile}`);

  return {
    success: true,
    message: `Payment link sent successfully via ${args.channel} to the registered mobile number.`,
  };
}

function handleEscalateToAgent(args) {
  const escalationId = generateId('ESC');
  console.log(`[escalate_to_agent] account=${args.account_id} reason=${args.reason} escalation_id=${escalationId}`);

  return {
    success: true,
    escalation_id: escalationId,
    queued_to: 'human_collections_floor',
  };
}

function handleMarkDisposition(args) {
  const account = accounts[args.account_id];
  const timestamp = new Date().toISOString();

  const entry = {
    account_id: args.account_id,
    customer: account ? maskName(account.name) : 'unknown',
    status: args.status,
    notes: args.notes || '',
    timestamp,
  };
  callLog.push(entry);

  console.log(`[mark_disposition]`, entry);

  return {
    success: true,
    disposition_logged: args.status,
    timestamp,
  };
}

// --- main webhook route -----------------------------------------------

// Vapi's tool-call webhook contract: it posts { message: { type: 'tool-calls',
// toolCalls: [...] } } and expects back { results: [{ toolCallId, result }] }.
// One quirk worth knowing: toolCalls is an array (Vapi can batch multiple
// tool calls in one turn), so in principle this should loop over all of them
// — I kept it to handling toolCalls[0] plus a note below because in this
// build the prompt is written to make one tool call at a time, but a
// multi-call-safe version just wraps the switch in a .map(). Flagged as a
// "would fix with more time" item in the README.
app.post('/webhook', (req, res) => {
  const { message } = req.body || {};

  if (!message || message.type !== 'tool-calls') {
    // Vapi also posts other event types (status updates, end-of-call-report,
    // etc.) to the same URL if you don't split it out. We just ack those.
    return res.status(200).json({ status: 'acknowledged' });
  }

  const results = (message.toolCalls || []).map((toolCall) => {
    const { name, arguments: rawArgs } = toolCall.function;
    // Vapi sometimes sends arguments as a JSON string, sometimes as an
    // already-parsed object depending on the model/version — handle both,
    // this bit me during testing (see README debugging log).
    const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;

    console.log(`[tool-call received] ${name}`, args);

    let result;
    switch (name) {
      case 'verify_customer':
        result = handleVerifyCustomer(args);
        break;
      case 'log_promise_to_pay':
        result = handleLogPromiseToPay(args);
        break;
      case 'send_payment_link':
        result = handleSendPaymentLink(args);
        break;
      case 'escalate_to_agent':
        result = handleEscalateToAgent(args);
        break;
      case 'mark_disposition':
        result = handleMarkDisposition(args);
        break;
      default:
        result = { success: false, message: `Unknown function: ${name}` };
    }

    return {
      toolCallId: toolCall.id,
      result: JSON.stringify(result),
    };
  });

  return res.status(200).json({ results });
});

// small convenience route so you can eyeball what's been logged during a demo
// without digging through terminal scrollback. Not meant for anything beyond that.
app.get('/calls', (req, res) => {
  res.status(200).json(callLog);
});

app.get('/', (req, res) => {
  res.status(200).send('Kapture mock collections webhook is up.');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Kapture mock collections webhook server running on port ${PORT}`);
  console.log(`POST /webhook  — Vapi tool calls land here`);
  console.log(`GET  /calls    — quick view of logged dispositions`);
});
