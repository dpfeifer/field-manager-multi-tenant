const { query } = require('../config/db');

/**
 * Every company's email goes through one account with a daily limit, password
 * resets included. The two things sent dozens at a time, customer notices and
 * invoices sent together, may therefore use only part of it, and no single
 * company may use most of that part. An invoice emailed by itself is counted
 * but never refused here.
 *
 * EMAIL_DAILY_LIMIT is what the email plan allows in a day: 100 when not set,
 * 0 for a plan without a daily limit.
 */
const DEFAULT_DAILY_LIMIT = 100;

function shares(setting = process.env.EMAIL_DAILY_LIMIT) {
  const n = parseInt(setting, 10);
  if (n === 0) return null;
  const limit = n > 0 ? n : DEFAULT_DAILY_LIMIT;
  const part = (pct) => Math.floor((limit * pct) / 100);
  return { notices: part(70), company: part(25), together: part(85) };
}

const noticesLeftOf = (s, used) => Math.max(0, Math.min(s.notices - used.notices, s.together - used.notices - used.invoices));
const invoicesLeftOf = (s, used) => Math.max(0, Math.min(s.company - used.mine, s.together - used.notices - used.invoices));

async function usedToday(orgId = null) {
  const { rows } = await query(
    `SELECT
       (SELECT COUNT(*) FROM customer_notices
        WHERE status = 'sent' AND kind <> 'booked' AND created_at > NOW() - INTERVAL '24 hours')::int AS notices,
       (SELECT COUNT(*) FROM invoice_emails
        WHERE created_at > NOW() - INTERVAL '24 hours')::int AS invoices,
       (SELECT COUNT(*) FROM invoice_emails
        WHERE created_at > NOW() - INTERVAL '24 hours' AND organization_id = $1)::int AS mine`,
    [orgId]
  );
  return rows[0];
}

/** How many more notices may go out just now; Infinity when nothing limits it. */
async function noticesLeft() {
  const s = shares();
  return s ? noticesLeftOf(s, await usedToday()) : Infinity;
}

/** How many more invoices this company may send together; Infinity when nothing limits it. */
async function invoicesLeft(orgId) {
  const s = shares();
  return s ? invoicesLeftOf(s, await usedToday(orgId)) : Infinity;
}

module.exports = { shares, noticesLeftOf, invoicesLeftOf, noticesLeft, invoicesLeft };
