const express = require('express');
const { query, withTransaction } = require('../config/db');
const { requireRole } = require('../middleware/auth');
const { normalizePricedLines } = require('../../public/shared/lines');

// Invoices are the office's: a team member is sent none of them.
const teamMember = (req) => req.user && req.user.role === 'employee';
const { sendEmail, DEMO_SENDS_NOTHING } = require('../utils/email');
const { invoicesLeft } = require('../utils/emailAllowance');
const { invoiceTemplate } = require('../utils/emailTemplates');
const { round2, creditBalance, invoiceTotal, releaseInvoiceCredit } = require('../utils/credits');

const { invoiceReferralNote } = require('../utils/referrals');
const router = express.Router();

const BASE_SELECT = `
  SELECT
    i.id, i.customer_id, i.invoice_number, i.status, i.description,
    i.date, i.sent_date, i.paid_date, i.line_items,
    i.discount_type, i.discount_value, i.tax_rate,
    i.credit_applied,
    i.created_at, i.updated_at,
    c.first_name AS customer_first_name,
    c.last_name AS customer_last_name,
    c.business_name AS customer_business_name,
    c.email AS customer_email,
    c.address AS customer_address,
    c.phone AS customer_phone
  FROM invoices i
  JOIN customers c ON c.id = i.customer_id
`;

function normalizeDiscount(body, existing) {
  let discountType = body.discount_type !== undefined ? body.discount_type : existing?.discount_type;
  let discountValue = body.discount_value !== undefined ? body.discount_value : existing?.discount_value;
  if (discountType !== 'percent' && discountType !== 'amount') discountType = null;
  const n = parseFloat(discountValue);
  discountValue = isFinite(n) ? n : 0;
  if (discountValue <= 0) discountType = null;
  return { discountType, discountValue: discountValue || 0 };
}

function normalizeTax(body, existing) {
  let taxRate = body.tax_rate !== undefined ? body.tax_rate : existing?.tax_rate;
  const n = parseFloat(taxRate);
  return isFinite(n) && n > 0 ? n : 0;
}

async function assertCustomerInOrg(orgId, customerId) {
  const { rows } = await query(
    'SELECT id FROM customers WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
    [customerId, orgId]
  );
  if (rows.length === 0) {
    const err = new Error('Customer not found in this organization');
    err.status = 400;
    throw err;
  }
}

router.get('/', async (req, res, next) => {
  if (teamMember(req)) return res.json([]);
  try {
    const { rows } = await query(
      `${BASE_SELECT}
       WHERE i.organization_id = $1 AND i.deleted_at IS NULL
       ORDER BY i.created_at DESC`,
      [req.organization.id]
    );
    res.json(rows);
  } catch (err) { next(err); }
});

// How many drafts can be emailed together just now. null: as many as you like.
router.get('/send-allowance', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const left = await invoicesLeft(req.organization.id);
    res.json({ left: left === Infinity ? null : left });
  } catch (err) { next(err); }
});

router.get('/:id', async (req, res, next) => {
  if (teamMember(req)) return res.status(404).json({ error: 'Not found' });
  try {
    const { rows } = await query(
      `${BASE_SELECT}
       WHERE i.id = $1 AND i.organization_id = $2 AND i.deleted_at IS NULL
       LIMIT 1`,
      [req.params.id, req.organization.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json(rows[0]);
  } catch (err) { next(err); }
});

router.post('/', requireRole('admin', 'lead'), async (req, res, next) => {
  const body = req.body || {};
  if (!body.customer_id) return res.status(400).json({ error: 'customer_id is required' });

  try {
    await assertCustomerInOrg(req.organization.id, body.customer_id);

    const id = await withTransaction(async (client) => {
      const bumped = await client.query(
        `UPDATE organizations
         SET next_invoice_number = next_invoice_number + 1
         WHERE id = $1
         RETURNING next_invoice_number - 1 AS invoice_number`,
        [req.organization.id]
      );
      const invoiceNumber = bumped.rows[0].invoice_number;

      const { discountType, discountValue } = normalizeDiscount(body);
      const taxRate = normalizeTax(body);
      const inserted = await client.query(
        `INSERT INTO invoices
          (organization_id, customer_id, invoice_number, status, description, date, line_items,
           discount_type, discount_value, tax_rate)
         VALUES ($1, $2, $3, 'draft', $4, COALESCE($5::date, CURRENT_DATE), $6::jsonb, $7, $8, $9)
         RETURNING id`,
        [
          req.organization.id,
          body.customer_id,
          invoiceNumber,
          body.description || null,
          body.date || null,
          JSON.stringify(normalizePricedLines(body.line_items)),
          discountType,
          discountValue,
          taxRate,
        ]
      );
      return inserted.rows[0].id;
    });

    const { rows } = await query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [id]);
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

router.put('/:id', requireRole('admin', 'lead'), async (req, res, next) => {
  const body = req.body || {};

  try {
    const { rows: existing } = await query(
      'SELECT * FROM invoices WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
      [req.params.id, req.organization.id]
    );
    if (existing.length === 0) return res.status(404).json({ error: 'Not found' });
    const inv = existing[0];

    if (body.customer_id && body.customer_id !== inv.customer_id) {
      await assertCustomerInOrg(req.organization.id, body.customer_id);
    }

    const { discountType, discountValue } = normalizeDiscount(body, inv);
    const taxRate = normalizeTax(body, inv);
    await query(
      `UPDATE invoices SET
         customer_id = $3,
         description = $4,
         date = $5,
         line_items = $6::jsonb,
         discount_type = $7,
         discount_value = $8,
         tax_rate = $9,
         updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [
        req.params.id, req.organization.id,
        body.customer_id || inv.customer_id,
        body.description !== undefined ? body.description : inv.description,
        body.date !== undefined ? body.date : inv.date,
        JSON.stringify(Array.isArray(body.line_items) ? normalizePricedLines(body.line_items) : (inv.line_items || [])),
        discountType,
        discountValue,
        taxRate,
      ]
    );

    const { rows } = await query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [req.params.id]);
    res.json(rows[0]);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Why an email did not go, for the person who pressed Send. Each of these will
// stop the next email as well, so someone sending several stops there; anything
// else is about the one invoice.
const NOT_SENT = {
  quota: { status: 429, error: 'Today\'s email limit has been reached. Try again tomorrow.' },
  not_configured: { status: 503, error: 'Email is not set up on this server.' },
  demo: { status: 403, error: DEMO_SENDS_NOTHING },
  allowance: { status: 429, error: 'That is as many invoices as can be emailed together today. More can go tomorrow.' },
};

// Several drafts sent together come through here one by one, each asking for
// only_draft: one that has already gone is refused, not emailed again. Its row
// is locked while its email goes, so pressing Send in two places sends it once.
router.post('/:id/send-email', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const onlyDraft = !!req.body && req.body.only_draft === true;
    if (onlyDraft && await invoicesLeft(req.organization.id) <= 0) {
      return res.status(NOT_SENT.allowance.status).json({ error: NOT_SENT.allowance.error, code: 'allowance' });
    }
    const run = (db) => emailInvoice(db, req.organization.id, req.params.id, onlyDraft);
    const out = onlyDraft ? await withTransaction(run) : await run({ query });
    if (out.error) return res.status(out.status).json({ error: out.error, code: out.code });
    // It has gone: not being able to write that down is no reason to say otherwise.
    await query(
      'INSERT INTO invoice_emails (organization_id, invoice_id, to_email, sent_by) VALUES ($1, $2, $3, $4)',
      [req.organization.id, req.params.id, out.to, req.user.sub]
    ).catch((err) => console.error('invoice email not recorded:', err.message));
    const { rows } = await query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [req.params.id]);
    res.json({ invoice: rows[0], email_id: out.email_id });
  } catch (err) { next(err); }
});

// `db` holds the lock and marks the invoice sent. Reading goes round it: a
// failed read inside a transaction would lose the mark after the email went.
async function emailInvoice(db, orgId, invoiceId, onlyDraft) {
  if (onlyDraft) {
    const { rows } = await db.query(
      'SELECT status FROM invoices WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE',
      [invoiceId, orgId]
    );
    if (rows.length > 0 && rows[0].status !== 'draft') {
      return { status: 409, code: 'not_draft', error: 'It has already been sent.' };
    }
  }
  const { rows: existing } = await query(
    `${BASE_SELECT}
     JOIN organizations o ON o.id = i.organization_id
     LEFT JOIN organization_settings s ON s.organization_id = i.organization_id
     WHERE i.id = $1 AND i.organization_id = $2 AND i.deleted_at IS NULL
     LIMIT 1`.replace('JOIN customers c ON c.id = i.customer_id', `JOIN customers c ON c.id = i.customer_id`),
    [invoiceId, orgId]
  );
  if (existing.length === 0) return { status: 404, error: 'Not found' };
  const inv = existing[0];

  if (!inv.customer_email) {
    return { status: 400, code: 'no_email', error: 'Customer has no email address on file' };
  }

  const orgRow = await query('SELECT id, name, slug FROM organizations WHERE id = $1', [orgId]);
  const settingsRow = await query(
    'SELECT company_name, logo_url, address, phone, email, venmo_handle FROM organization_settings WHERE organization_id = $1',
    [orgId]
  );
  const settings = settingsRow.rows[0] || {};

  const subtotal = (inv.line_items || []).reduce((s, li) => s + (parseFloat(li.amount) || 0), 0);
  let discount = 0;
  if (parseFloat(inv.discount_value) > 0 && inv.discount_type) {
    discount = inv.discount_type === 'percent'
      ? subtotal * parseFloat(inv.discount_value) / 100
      : parseFloat(inv.discount_value);
  }
  const discounted = Math.max(0, subtotal - discount);
  const tax = discounted * (parseFloat(inv.tax_rate) || 0) / 100;
  const total = discounted + tax;

  // Never worth failing a send over.
  const referral = await invoiceReferralNote({ query }, orgId, inv.customer_id).catch(() => null);
  const { subject, html, text } = invoiceTemplate({
    invoice: inv,
    org: orgRow.rows[0],
    settings,
    total, subtotal, discount, tax, referral,
  });

  const result = await sendEmail({
    to: inv.customer_email,
    subject, html, text,
    replyTo: settings.email || undefined,
  });

  if (!result.sent) {
    const known = NOT_SENT[result.reason];
    if (known) return { ...known, code: result.reason };
    return { status: 500, code: 'send_failed', error: `Email send failed: ${result.error || result.reason}` };
  }

  if (inv.status === 'draft') {
    await db.query(
      `UPDATE invoices
       SET status = 'sent', sent_date = COALESCE(sent_date, NOW()), updated_at = NOW()
       WHERE id = $1`,
      [inv.id]
    );
  }

  return { email_id: result.id, to: inv.customer_email };
}

router.post('/:id/send', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const { rowCount } = await query(
      `UPDATE invoices
       SET status = 'sent',
           sent_date = COALESCE(sent_date, NOW()),
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
         AND status IN ('draft', 'sent')`,
      [req.params.id, req.organization.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Not found or already paid' });
    const { rows } = await query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// The way back from "sent": a draft again, with no send date. Only from
// sent — a paid invoice has to be marked unpaid first, which returns it to
// sent, and from there this. The public link at /i/<id> stops working while
// it is a draft, which is the point of taking it back.
router.post('/:id/mark-draft', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const { rowCount } = await query(
      `UPDATE invoices
       SET status = 'draft',
           sent_date = NULL,
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
         AND status = 'sent'`,
      [req.params.id, req.organization.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Not found or not sent' });
    const { rows } = await query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// Apply a customer's prepaid credit to this invoice. Writes a negative ledger
// row and bumps the invoice's credit_applied; if credit covers the remaining
// balance the invoice is marked paid. Amount defaults to the most that helps
// (min of available credit and the balance due).
router.post('/:id/apply-credit', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const result = await withTransaction(async (client) => {
      const { rows: invRows } = await client.query(
        `SELECT * FROM invoices
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1`,
        [req.params.id, req.organization.id]
      );
      if (invRows.length === 0) throw Object.assign(new Error('Not found'), { status: 404 });
      const inv = invRows[0];

      const total = invoiceTotal(inv);
      const alreadyApplied = round2(inv.credit_applied || 0);
      const balanceDue = round2(total - alreadyApplied);
      if (balanceDue <= 0) {
        throw Object.assign(new Error('This invoice has no balance left to cover'), { status: 400 });
      }

      const available = await creditBalance(client, req.organization.id, inv.customer_id);
      if (available <= 0) {
        throw Object.assign(new Error('This customer has no credit available'), { status: 400 });
      }

      const requested = req.body && req.body.amount !== undefined ? parseFloat(req.body.amount) : null;
      let amount = requested === null ? Math.min(available, balanceDue) : requested;
      if (!isFinite(amount) || amount <= 0) {
        throw Object.assign(new Error('amount must be a positive number'), { status: 400 });
      }
      amount = round2(Math.min(amount, available, balanceDue));

      await client.query(
        `INSERT INTO customer_credits
           (organization_id, customer_id, invoice_id, amount, note, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          req.organization.id, inv.customer_id, inv.id, -amount,
          `Applied to invoice #${inv.invoice_number}`, req.user.sub,
        ]
      );

      const newApplied = round2(alreadyApplied + amount);
      const nowPaid = round2(total - newApplied) <= 0;
      await client.query(
        `UPDATE invoices
         SET credit_applied = $2,
             status = CASE WHEN $3::boolean THEN 'paid' ELSE status END,
             paid_date = CASE WHEN $3::boolean THEN COALESCE(paid_date, NOW()) ELSE paid_date END,
             sent_date = CASE WHEN $3::boolean THEN COALESCE(sent_date, NOW()) ELSE sent_date END,
             updated_at = NOW()
         WHERE id = $1`,
        [inv.id, newApplied, nowPaid]
      );

      const { rows } = await client.query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [inv.id]);
      return { invoice: rows[0], applied: amount, credit_remaining: round2(available - amount) };
    });
    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

router.post('/:id/mark-paid', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const { rowCount } = await query(
      `UPDATE invoices
       SET status = 'paid',
           paid_date = COALESCE(paid_date, NOW()),
           sent_date = COALESCE(sent_date, NOW()),
           updated_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [req.params.id, req.organization.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Not found' });
    const { rows } = await query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});

// If prepaid credit settled the whole invoice, marking it unpaid also hands
// that credit back — otherwise it would sit as "unpaid" with nothing due.
// Partial credit (credit + cash) is left alone: the remaining balance is real.
router.post('/:id/mark-unpaid', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const result = await withTransaction(async (client) => {
      const { rows: invRows } = await client.query(
        `SELECT * FROM invoices
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL AND status = 'paid'
         LIMIT 1`,
        [req.params.id, req.organization.id]
      );
      if (invRows.length === 0) throw Object.assign(new Error('Not found or not paid'), { status: 404 });
      const inv = invRows[0];

      let released = 0;
      const applied = round2(inv.credit_applied || 0);
      if (applied > 0 && round2(invoiceTotal(inv) - applied) <= 0) {
        released = await releaseInvoiceCredit(client, req.organization.id, inv.id);
      }

      await client.query(
        `UPDATE invoices
         SET status = CASE WHEN sent_date IS NOT NULL THEN 'sent' ELSE 'draft' END,
             paid_date = NULL,
             updated_at = NOW()
         WHERE id = $1 AND organization_id = $2`,
        [req.params.id, req.organization.id]
      );

      const { rows } = await client.query(`${BASE_SELECT} WHERE i.id = $1 LIMIT 1`, [req.params.id]);
      return { invoice: rows[0], released };
    });
    res.json({ ...result.invoice, credit_released: result.released });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Deleting an invoice hands back any prepaid credit that was applied to it —
// otherwise the customer's money stays spent on an invoice that no longer exists.
router.delete('/:id', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const result = await withTransaction(async (client) => {
      const { rowCount } = await client.query(
        `UPDATE invoices SET deleted_at = NOW()
         WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
        [req.params.id, req.organization.id]
      );
      if (rowCount === 0) throw Object.assign(new Error('Not found'), { status: 404 });
      const released = await releaseInvoiceCredit(client, req.organization.id, req.params.id);
      return { released };
    });
    if (result.released > 0) return res.json({ credit_released: result.released });
    res.status(204).end();
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

module.exports = router;
