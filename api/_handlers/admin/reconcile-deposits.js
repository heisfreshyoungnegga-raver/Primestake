// Admin-only deposit reconciliation — the manual backstop for the
// ShinobiPay webhook.
//
// Why this exists: the webhook URL was never registered in the
// ShinobiPay dashboard, so no settlement callbacks arrive and MoMo
// deposits sit in payment_attempts as 'awaiting' after the customer
// approved the prompt on their phone. This route re-verifies each
// open attempt live against ShinobiPay and settles the ones that
// really paid, using the EXACT same checks and the EXACT same
// credit-once statement as api/payments/shinobipay-webhook.js.
// Keep the two in sync: change one, change both.
//
// Modes (GET, admin Bearer token required):
//   ?dry_run=1 (default) — reports what WOULD settle. Writes NOTHING.
//   ?dry_run=0&confirm=yes — live: settles every verified-succeeded
//     attempt. Without confirm=yes live mode refuses (400).
// Route: /api/admin/reconcile-deposits (wired in api/admin/[action].js).
// One run covers at most 100 attempts, oldest first; run it again for
// the next batch. Never run two live reconciles at the same time —
// the credit statement itself is race-safe, but the report of one run
// would double-count the other's work.
const { sql, send, guard, requireAdmin, shinobiConfig, shinobiFetch, ensurePaymentTables, ensureAdminTables, applyDepositRewards } = require('../../_lib');

const BATCH_LIMIT = 100;

// Copied verbatim from api/payments/shinobipay-webhook.js — same
// single-statement credit: the attempt flips to 'succeeded', a
// completed deposit row lands in the wallet ledger, and the balance
// moves by exactly the REQUESTED amount (never the grossed prompt
// amount). The `status <> 'succeeded'` guard makes it idempotent:
// a second run credits nothing.
const CREDIT_SQL = `with a as (
           update payment_attempts set status = 'succeeded', settled_at = now()
           where id = $1 and status <> 'succeeded'
           returning user_id, amount_ghs, network, intent_id
         ),
         ins as (
           insert into wallet_transactions (user_id, kind, method, amount_ghs, status, external_ref, note)
           select user_id, 'deposit', network || ' MoMo (ShinobiPay)', amount_ghs, 'completed', intent_id, 'ShinobiPay direct push deposit'
           from a returning id
         ),
         cred as (
           update users set balance_ghs = balance_ghs + (select amount_ghs from a)
           where id = (select user_id from a) returning id
         )
         select (select count(*) from a) as settled, (select id from ins) as txn_id`;

function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

module.exports = guard(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const q = req.query || {};
  const dryRun = String(q.dry_run === undefined ? '1' : q.dry_run) !== '0';
  if (!dryRun && String(q.confirm || '') !== 'yes') {
    return send(res, 400, { error: 'confirm_required', detail: 'Live reconcile settles real money. Re-run with ?dry_run=0&confirm=yes after reviewing the dry run.' });
  }
  if (!shinobiConfig().secretKey) return send(res, 503, { error: 'provider_not_configured' });
  await ensurePaymentTables();

  const attempts = await sql(
    `select id, user_id, reference, intent_id, amount_ghs, amount_minor, phone, network, status, created_at
     from payment_attempts
     where status in ('awaiting', 'processing') and intent_id is not null
     order by created_at asc limit ${BATCH_LIMIT}`,
    []
  );

  const results = [];
  let wouldSettle = 0;
  let wouldSettleGhs = 0;
  let settled = 0;
  let settledGhs = 0;
  let skipped = 0;
  let failedChecks = 0;

  for (const a of attempts) {
    const base = {
      reference: a.reference,
      phone: a.phone,
      amount_ghs: Number(a.amount_ghs),
      intent_id: a.intent_id,
      status_before: a.status
    };
    let got;
    try {
      got = await shinobiFetch(`/payment_intents/${encodeURIComponent(a.intent_id)}`);
    } catch (e) {
      // Network failure talking to ShinobiPay: status unknown, never
      // settle, never mark — a later run retries it.
      failedChecks++;
      results.push({ ...base, live_intent_status: null, would_settle: false, settled: false, reason: 'verify_error' });
      continue;
    }
    const intent = (got && got.data) || {};
    const liveStatus = intent.status || null;

    // The webhook's verification, exactly: HTTP 200, intent says
    // succeeded, the merchant amount equals the attempt's requested
    // minor amount, and the reference matches (when present).
    const verified = got.status === 200
      && intent.status === 'succeeded'
      && Number(intent.merchant_amount) === Number(a.amount_minor)
      && (!intent.reference || intent.reference === a.reference);

    if (verified) {
      if (dryRun) {
        wouldSettle++;
        wouldSettleGhs += Number(a.amount_ghs);
        results.push({ ...base, live_intent_status: liveStatus, would_settle: true, settled: false, reason: 'verified_succeeded' });
      } else {
        const out = await sql(CREDIT_SQL, [a.id]);
        if (Number(out[0].settled) === 1 && out[0].txn_id) {
          await ensureAdminTables();
          await applyDepositRewards(a.user_id, out[0].txn_id, Number(a.amount_ghs));
          settled++;
          settledGhs += Number(a.amount_ghs);
          results.push({ ...base, live_intent_status: liveStatus, would_settle: false, settled: true, reason: 'settled', txn_id: out[0].txn_id });
        } else {
          // The webhook (or a concurrent run) settled this attempt
          // between the list and the credit — the CTE's
          // status <> 'succeeded' guard refused a second credit.
          skipped++;
          results.push({ ...base, live_intent_status: liveStatus, would_settle: false, settled: false, reason: 'already_settled' });
        }
      }
      continue;
    }

    if (got.status !== 200) {
      failedChecks++;
      results.push({ ...base, live_intent_status: liveStatus, would_settle: false, settled: false, reason: got.status === 404 ? 'intent_not_found' : 'verify_http_' + got.status });
      continue;
    }
    if (!liveStatus) {
      failedChecks++;
      results.push({ ...base, live_intent_status: null, would_settle: false, settled: false, reason: 'intent_no_status' });
      continue;
    }
    if (liveStatus === 'failed') {
      // Mirrors the webhook's payment_intent.failed branch. Live mode
      // closes the attempt so it stops being re-checked every run;
      // dry run only reports it.
      if (!dryRun) {
        await sql(`update payment_attempts set status = 'failed' where id = $1 and status <> 'succeeded'`, [a.id]);
      }
      skipped++;
      results.push({ ...base, live_intent_status: liveStatus, would_settle: false, settled: false, reason: dryRun ? 'live_failed' : 'live_failed_marked' });
      continue;
    }
    if (liveStatus === 'succeeded') {
      // Succeeded at the provider but the amount or reference does not
      // match the attempt — never credit, flag it for a human to look
      // at. (Amount mismatch would mean the customer was charged
      // something other than the requested amount.)
      skipped++;
      const reason = Number(intent.merchant_amount) !== Number(a.amount_minor) ? 'amount_mismatch' : 'reference_mismatch';
      results.push({ ...base, live_intent_status: liveStatus, would_settle: false, settled: false, reason, live_merchant_amount: Number(intent.merchant_amount) });
      continue;
    }
    // Still awaiting / processing / requires_action at the provider:
    // the customer has not approved (or the prompt is still live).
    skipped++;
    results.push({ ...base, live_intent_status: liveStatus, would_settle: false, settled: false, reason: 'still_pending' });
  }

  const summary = dryRun
    ? { mode: 'dry_run', checked: attempts.length, would_settle: wouldSettle, would_settle_ghs: round2(wouldSettleGhs), skipped, failed_checks: failedChecks }
    : { mode: 'live', checked: attempts.length, settled, settled_ghs: round2(settledGhs), skipped, failed_checks: failedChecks };
  send(res, 200, { ...summary, results });
});
