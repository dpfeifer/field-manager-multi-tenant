const express = require('express');
const { query, withTransaction } = require('../config/db');
const { requireRole } = require('../middleware/auth');
const {
  appendCompletionToDraft,
  removeCompletionFromDraft,
  isAutoAppendEnabled,
} = require('../utils/draftAppend');
const { awardReferralCredit, reverseReferralCredit, notifyReferralCredit } = require('../utils/referrals');
const { nextVisit } = require('../utils/bookNext');
const { newJobBlock } = require('../middleware/plan');
const { sendBooked } = require('../utils/noticeSender');
const { normalizeLines, linesTotal, jobLines, invoiceLinesForVisit, repriceOneLine, jobForTeamMember } = require('../../public/shared/lines');

// A team member is sent the work, not the lines that take money off.
const forViewer = (req, job) => (req.user.role === 'employee' ? jobForTeamMember(job) : job);

const router = express.Router();

const VALID_RECURRENCE = new Set(['weekly', 'biweekly', 'monthly']);

const BASE_SELECT = `
  SELECT
    j.id, j.customer_id, j.assigned_to, j.title, j.description, j.type,
    j.date, j.start_date, j.end_date, j.recurrence_pattern, j.default_price, j.line_items,
    j.start_time::text AS start_time, j.duration_minutes,
    j.status, j.completed_dates, j.skipped_dates, j.rescheduled_dates,
    j.deleted_dates, j.completion_notes, j.billed_dates,
    j.created_at, j.updated_at,
    c.first_name AS customer_first_name,
    c.last_name AS customer_last_name,
    c.business_name AS customer_business_name,
    c.phone AS customer_phone,
    c.address AS customer_address
  FROM jobs j
  JOIN customers c ON c.id = j.customer_id
`;

function normalizeStartTime(v) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).trim();
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(s)) return null;
  return s.length === 5 ? `${s}:00` : s;
}

function normalizeDurationMinutes(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

async function validateAssignedTo(orgId, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const cleaned = [...new Set(ids.filter((x) => typeof x === 'string'))];
  if (cleaned.length === 0) return [];
  const { rows } = await query(
    `SELECT id FROM users WHERE organization_id = $1 AND deleted_at IS NULL AND id = ANY($2::uuid[])`,
    [orgId, cleaned]
  );
  const valid = new Set(rows.map((r) => r.id));
  return cleaned.filter((id) => valid.has(id));
}

async function assertCustomerInOrg(orgId, customerId) {
  const { rows } = await query(
    'SELECT id FROM customers WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
    [customerId, orgId]
  );
  if (rows.length === 0) {
    const err = new Error('Customer not found');
    err.status = 400;
    throw err;
  }
}

function validateScheduleFields(body) {
  if (body.type === 'single') {
    if (!body.date) return 'date is required for single jobs';
    return null;
  }
  if (body.type === 'recurring') {
    if (!body.start_date) return 'start_date is required for recurring jobs';
    if (!body.recurrence_pattern) return 'recurrence_pattern is required for recurring jobs';
    if (!VALID_RECURRENCE.has(body.recurrence_pattern)) {
      return `recurrence_pattern must be one of: ${[...VALID_RECURRENCE].join(', ')}`;
    }
    return null;
  }
  return 'type must be "single" or "recurring"';
}

function employeeFilter(req) {
  if (req.user.role !== 'employee') return { sql: '', params: [] };
  return {
    sql: 'AND j.assigned_to @> $PARAM::jsonb',
    params: [JSON.stringify([req.user.sub])],
  };
}

router.get('/', async (req, res, next) => {
  try {
    const filter = employeeFilter(req);
    const params = [req.organization.id, ...filter.params];
    const sql = `${BASE_SELECT}
       WHERE j.organization_id = $1 AND j.deleted_at IS NULL
       ${filter.sql.replace('$PARAM', `$${params.length}`)}
       ORDER BY j.created_at DESC`;
    const { rows } = await query(sql, params);
    res.json(rows.map((job) => forViewer(req, job)));
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const filter = employeeFilter(req);
    const params = [req.params.id, req.organization.id, ...filter.params];
    const sql = `${BASE_SELECT}
       WHERE j.id = $1 AND j.organization_id = $2 AND j.deleted_at IS NULL
       ${filter.sql.replace('$PARAM', `$${params.length}`)}
       LIMIT 1`;
    const { rows } = await query(sql, params);
    if (rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json(forViewer(req, rows[0]));
  } catch (err) {
    next(err);
  }
});

router.post('/', requireRole('admin', 'lead'), async (req, res, next) => {
  const body = req.body || {};
  if (!body.customer_id) return res.status(400).json({ error: 'customer_id is required' });
  // What is to be done: the lines. The name on the schedule is the first
  // service unless one is given, and the price is what the lines come to. A
  // caller that sends no lines sends a title and a price, as before.
  const lineItems = body.line_items !== undefined ? normalizeLines(body.line_items) : [];
  if (body.line_items !== undefined && lineItems.length === 0) {
    return res.status(400).json({ error: 'Add at least one service' });
  }
  const title = String(body.title || '').trim() || (lineItems[0] ? lineItems[0].service : '');
  if (!title) return res.status(400).json({ error: 'title is required' });
  const price = lineItems.length > 0 ? linesTotal(lineItems) : (body.default_price ?? null);

  const scheduleErr = validateScheduleFields(body);
  if (scheduleErr) return res.status(400).json({ error: scheduleErr });

  try {
    await assertCustomerInOrg(req.organization.id, body.customer_id);
    const assignedTo = await validateAssignedTo(req.organization.id, body.assigned_to);

    const { rows: insertedRows } = await query(
      `INSERT INTO jobs
        (organization_id, customer_id, assigned_to, title, description, type,
         date, start_date, end_date, recurrence_pattern, default_price,
         start_time, duration_minutes, line_items)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, $12::time, $13, $14::jsonb)
       RETURNING id`,
      [
        req.organization.id,
        body.customer_id,
        JSON.stringify(assignedTo),
        title,
        body.description || null,
        body.type,
        body.type === 'single' ? body.date : null,
        body.type === 'recurring' ? body.start_date : null,
        body.type === 'recurring' ? (body.end_date || null) : null,
        body.type === 'recurring' ? body.recurrence_pattern : null,
        price,
        normalizeStartTime(body.start_time),
        normalizeDurationMinutes(body.duration_minutes),
        JSON.stringify(lineItems),
      ]
    );

    const { rows } = await query(
      `${BASE_SELECT} WHERE j.id = $1 LIMIT 1`,
      [insertedRows[0].id]
    );
    // "Email them the details", ticked on the form: a one-time job with a day.
    if (body.email_customer === true && body.type === 'single') {
      rows[0].emailed = await sendBooked(req.organization.id, rows[0].id, req.user.sub);
    }
    res.status(201).json(rows[0]);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Bulk-import single-date jobs (e.g. appointments migrated from another
// system). Each row must resolve to an existing customer by name or phone —
// jobs can't exist without a customer — so import customers first.
router.post('/import', requireRole('admin', 'lead'), async (req, res, next) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : null;
  if (!rows) return res.status(400).json({ error: 'rows array is required' });
  if (rows.length === 0) return res.status(400).json({ error: 'rows is empty' });
  if (rows.length > 1000) return res.status(400).json({ error: 'too many rows (max 1000 per import)' });

  const norm = (s) => (s == null ? '' : String(s)).trim().toLowerCase().replace(/\s+/g, ' ');
  const digits = (s) => (s == null ? '' : String(s)).replace(/\D/g, '');

  try {
    const { rows: customers } = await query(
      `SELECT id, first_name, last_name, business_name, phone
       FROM customers WHERE organization_id = $1 AND deleted_at IS NULL`,
      [req.organization.id]
    );
    const byName = new Map();
    const byPhone = new Map();
    for (const c of customers) {
      const full = norm(`${c.first_name || ''} ${c.last_name || ''}`);
      if (full && !byName.has(full)) byName.set(full, c.id);
      if (c.business_name) { const b = norm(c.business_name); if (b && !byName.has(b)) byName.set(b, c.id); }
      const d = digits(c.phone);
      if (d && !byPhone.has(d)) byPhone.set(d, c.id);
    }

    const prepared = [];
    const unmatched = [];
    let skipped = 0;
    rows.forEach((r, i) => {
      const title = (r.title == null ? '' : String(r.title)).trim();
      const date = (r.date == null ? '' : String(r.date)).trim();
      if (!title || !isValidDate(date)) { skipped++; return; }
      let customerId = byName.get(norm(r.customer)) || null;
      if (!customerId) { const ph = digits(r.customer_phone); if (ph) customerId = byPhone.get(ph) || null; }
      if (!customerId) { unmatched.push(String(r.customer || r.customer_phone || `row ${i + 1}`)); return; }
      const price = (r.default_price === '' || r.default_price == null) ? null : parseFloat(r.default_price);
      prepared.push({
        customerId, title, date,
        start_time: normalizeStartTime(r.start_time),
        duration_minutes: normalizeDurationMinutes(r.duration_minutes),
        default_price: Number.isFinite(price) ? price : null,
        description: (r.description == null ? '' : String(r.description)).trim() || null,
      });
    });

    if (prepared.length === 0) {
      return res.status(400).json({
        error: 'No importable rows. Each needs a title, a valid date (YYYY-MM-DD), and a customer that matches an existing customer by name or phone.',
        unmatched,
      });
    }

    const inserted = await withTransaction(async (client) => {
      const out = [];
      for (const j of prepared) {
        const { rows: ins } = await client.query(
          `INSERT INTO jobs
            (organization_id, customer_id, assigned_to, title, description, type,
             date, default_price, start_time, duration_minutes)
           VALUES ($1, $2, '[]'::jsonb, $3, $4, 'single', $5, $6, $7::time, $8)
           RETURNING id`,
          [req.organization.id, j.customerId, j.title, j.description, j.date, j.default_price, j.start_time, j.duration_minutes]
        );
        out.push(ins[0].id);
      }
      return out;
    });

    res.status(201).json({
      inserted_count: inserted.length,
      skipped_count: skipped,
      unmatched,
    });
  } catch (err) { next(err); }
});

router.put('/:id', requireRole('admin', 'lead'), async (req, res, next) => {
  const body = req.body || {};

  try {
    const { rows: existing } = await query(
      'SELECT * FROM jobs WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
      [req.params.id, req.organization.id]
    );
    if (existing.length === 0) return res.status(404).json({ error: 'Not found' });
    const job = existing[0];

    if (body.customer_id && body.customer_id !== job.customer_id) {
      await assertCustomerInOrg(req.organization.id, body.customer_id);
    }

    let assignedTo = job.assigned_to;
    if (Array.isArray(body.assigned_to)) {
      assignedTo = await validateAssignedTo(req.organization.id, body.assigned_to);
    }

    const merged = {
      customer_id: body.customer_id || job.customer_id,
      title: body.title ?? job.title,
      description: body.description ?? job.description,
      type: body.type || job.type,
      date: body.date !== undefined ? body.date : job.date,
      start_date: body.start_date !== undefined ? body.start_date : job.start_date,
      end_date: body.end_date !== undefined ? body.end_date : job.end_date,
      recurrence_pattern: body.recurrence_pattern !== undefined ? body.recurrence_pattern : job.recurrence_pattern,
      default_price: body.default_price !== undefined ? body.default_price : job.default_price,
      start_time: body.start_time !== undefined ? normalizeStartTime(body.start_time) : job.start_time,
      duration_minutes: body.duration_minutes !== undefined ? normalizeDurationMinutes(body.duration_minutes) : job.duration_minutes,
    };

    // The lines, when they are sent, are what the job is: its price is what
    // they come to, and its name is the first service unless one is given.
    // A price sent on its own reprices a job of one line and no more.
    let lineItems = Array.isArray(job.line_items) ? job.line_items : [];
    if (body.line_items !== undefined) {
      lineItems = normalizeLines(body.line_items);
      if (lineItems.length === 0) return res.status(400).json({ error: 'Add at least one service' });
      merged.default_price = linesTotal(lineItems);
      if (!String(merged.title || '').trim()) merged.title = lineItems[0].service;
    } else if (body.default_price !== undefined && lineItems.length === 1) {
      lineItems = repriceOneLine(lineItems[0], body.default_price);
      merged.default_price = linesTotal(lineItems);
    } else if (lineItems.length > 1) {
      merged.default_price = job.default_price;
    }
    if (!String(merged.title || '').trim()) return res.status(400).json({ error: 'title is required' });

    if (body.type) {
      const scheduleErr = validateScheduleFields(merged);
      if (scheduleErr) return res.status(400).json({ error: scheduleErr });
    }

    if (merged.type === 'single') { merged.start_date = null; merged.end_date = null; merged.recurrence_pattern = null; }
    if (merged.type === 'recurring') { merged.date = null; }

    await query(
      `UPDATE jobs SET
         customer_id = $3,
         assigned_to = $4::jsonb,
         title = $5,
         description = $6,
         type = $7,
         date = $8,
         start_date = $9,
         end_date = $10,
         recurrence_pattern = $11,
         default_price = $12,
         start_time = $13::time,
         duration_minutes = $14,
         line_items = $15::jsonb,
         updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [
        req.params.id, req.organization.id,
        merged.customer_id, JSON.stringify(assignedTo),
        merged.title, merged.description, merged.type,
        merged.date, merged.start_date, merged.end_date,
        merged.recurrence_pattern, merged.default_price,
        merged.start_time, merged.duration_minutes,
        JSON.stringify(lineItems),
      ]
    );

    const { rows } = await query(
      `${BASE_SELECT} WHERE j.id = $1 LIMIT 1`,
      [req.params.id]
    );
    res.json(rows[0]);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

router.post('/:id/complete', async (req, res, next) => {
  const { date, note, addToDraft, book_next: bookNext, lines: sentLines } = req.body || {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });
  }

  try {
    let referralAward = null;
    const result = await withTransaction(async (client) => {
      const { rows: existing } = await client.query(
        'SELECT * FROM jobs WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
        [req.params.id, req.organization.id]
      );
      if (existing.length === 0) {
        throw Object.assign(new Error('Not found'), { status: 404 });
      }
      const job = existing[0];

      if (req.user.role === 'employee') {
        const assigned = Array.isArray(job.assigned_to) ? job.assigned_to : [];
        if (!assigned.includes(req.user.sub)) {
          throw Object.assign(new Error('You are not assigned to this job'), { status: 403 });
        }
      }

      // The next visit, if one was asked for. Putting work on the schedule is
      // the office's, as everywhere else. Anything wrong with it stops here,
      // before the completion, so nothing is left half saved.
      const next = nextVisit(job, date, bookNext);
      if (next) {
        if (req.user.role === 'employee') {
          throw Object.assign(new Error('Ask an admin or lead to book the next one'), { status: 403 });
        }
        if (next.error) throw Object.assign(new Error(next.error), { status: 400 });
        const blocked = await newJobBlock(req.organization.id);
        if (blocked) throw Object.assign(new Error(blocked), { status: 402 });
        await assertCustomerInOrg(req.organization.id, job.customer_id);
      }

      // What was done on the day. The office may change it for this visit: a
      // price, a service added, one left out. Otherwise it is the job's own.
      let visit = jobLines(job);
      if (Array.isArray(sentLines) && req.user.role !== 'employee') {
        visit = normalizeLines(sentLines, { keepAmounts: true });
        if (visit.length === 0) {
          throw Object.assign(new Error('A completed visit needs at least one service'), { status: 400 });
        }
      }
      const visitPrice = visit.length > 0
        ? linesTotal(visit)
        : (job.default_price != null ? Number(job.default_price) : null);

      const completedDates = Array.isArray(job.completed_dates) ? [...job.completed_dates] : [];
      if (!completedDates.includes(date)) completedDates.push(date);

      const { rows: userRows } = await client.query(
        'SELECT name FROM users WHERE id = $1 LIMIT 1',
        [req.user.sub]
      );
      const completedByName = userRows[0]?.name || req.user.email;

      const completionEntry = {
        date,
        // The price on the day, and the lines it came from. Invoicing reads
        // these, so raising a rate later does not reprice visits already done.
        price: visitPrice,
        lines: visit,
        note: note || null,
        completedBy: req.user.sub,
        completedByName,
        completedAt: new Date().toISOString(),
      };
      const completionNotes = Array.isArray(job.completion_notes)
        ? [...job.completion_notes, completionEntry]
        : [completionEntry];

      const newStatus = job.type === 'single' ? 'completed' : job.status;
      const billedDates = Array.isArray(job.billed_dates) ? [...job.billed_dates] : [];

      // Per-completion choice; falls back to the org default if the
      // client did not pass an explicit flag (legacy callers).
      const appendEnabled = typeof addToDraft === 'boolean'
        ? addToDraft
        : await isAutoAppendEnabled(client, req.organization.id);
      if (appendEnabled) {
        await appendCompletionToDraft(client, {
          orgId: req.organization.id,
          jobId: job.id,
          customerId: job.customer_id,
          jobTitle: job.title,
          rate: visitPrice,
          // The lines as they were just recorded for this visit.
          lines: invoiceLinesForVisit({ ...job, completion_notes: completionNotes }, date),
          date,
        });
        if (!billedDates.includes(date)) billedDates.push(date);
      }

      await client.query(
        `UPDATE jobs SET
           completed_dates = $3::jsonb,
           completion_notes = $4::jsonb,
           status = $5,
           billed_dates = $6::jsonb,
           updated_at = NOW()
         WHERE id = $1 AND organization_id = $2`,
        [
          req.params.id, req.organization.id,
          JSON.stringify(completedDates),
          JSON.stringify(completionNotes),
          newStatus,
          JSON.stringify(billedDates.sort()),
        ]
      );

      referralAward = await awardReferralCredit(client, {
        orgId: req.organization.id, job: { ...job, default_price: visitPrice }, date, userId: req.user.sub,
      });

      // The same job again on the new day: same work, price, length and people.
      let bookedNext = null;
      if (next) {
        const assignedTo = await validateAssignedTo(req.organization.id, job.assigned_to);
        const { rows: made } = await client.query(
          `INSERT INTO jobs
            (organization_id, customer_id, assigned_to, title, description, type,
             date, default_price, start_time, duration_minutes, line_items)
           VALUES ($1, $2, $3::jsonb, $4, $5, 'single', $6, $7, $8::time, $9, $10::jsonb)
           RETURNING id`,
          [
            req.organization.id, job.customer_id, JSON.stringify(assignedTo), job.title, job.description,
            next.date, job.default_price, next.start_time, job.duration_minutes,
            JSON.stringify(Array.isArray(job.line_items) ? job.line_items : []),
          ]
        );
        bookedNext = { id: made[0].id, date: next.date, start_time: next.start_time };
      }

      const { rows } = await client.query(
        `${BASE_SELECT} WHERE j.id = $1 LIMIT 1`,
        [req.params.id]
      );
      return bookedNext ? { ...rows[0], booked_next: bookedNext } : rows[0];
    });
    // Once it has committed, and without holding up the response.
    if (referralAward) notifyReferralCredit(req.organization.id, referralAward);
    if (result.booked_next && bookNext.email_customer === true) {
      result.booked_next.emailed = await sendBooked(req.organization.id, result.booked_next.id, req.user.sub);
    }
    res.json(forViewer(req, result));
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

async function loadJobInOrg(orgId, id) {
  const { rows } = await query(
    'SELECT * FROM jobs WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
    [id, orgId]
  );
  return rows[0] || null;
}

async function returnJob(res, id) {
  const { rows } = await query(`${BASE_SELECT} WHERE j.id = $1 LIMIT 1`, [id]);
  res.json(rows[0]);
}

function isValidDate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

router.put('/:id/completions/:index', requireRole('admin', 'lead'), async (req, res, next) => {
  const idx = parseInt(req.params.index, 10);
  if (!Number.isInteger(idx) || idx < 0) {
    return res.status(400).json({ error: 'index must be a non-negative integer' });
  }
  const { note } = req.body || {};

  try {
    const job = await loadJobInOrg(req.organization.id, req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });
    const notes = Array.isArray(job.completion_notes) ? [...job.completion_notes] : [];
    if (idx >= notes.length) return res.status(404).json({ error: 'Completion not found' });

    notes[idx] = { ...notes[idx], note: note === '' ? null : note };

    await query(
      `UPDATE jobs SET completion_notes = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [req.params.id, req.organization.id, JSON.stringify(notes)]
    );
    await returnJob(res, req.params.id);
  } catch (err) { next(err); }
});

router.delete('/:id/completions/:index', requireRole('admin', 'lead'), async (req, res, next) => {
  const idx = parseInt(req.params.index, 10);
  if (!Number.isInteger(idx) || idx < 0) {
    return res.status(400).json({ error: 'index must be a non-negative integer' });
  }

  try {
    const result = await withTransaction(async (client) => {
      const { rows: jobRows } = await client.query(
        'SELECT * FROM jobs WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
        [req.params.id, req.organization.id]
      );
      if (jobRows.length === 0) throw Object.assign(new Error('Not found'), { status: 404 });
      const job = jobRows[0];

      const notes = Array.isArray(job.completion_notes) ? [...job.completion_notes] : [];
      if (idx >= notes.length) throw Object.assign(new Error('Completion not found'), { status: 404 });

      const removed = notes.splice(idx, 1)[0];
      const remainingDates = new Set(notes.map((n) => n.date));
      const dateGone = !remainingDates.has(removed.date);
      const completedDates = (Array.isArray(job.completed_dates) ? job.completed_dates : [])
        .filter((d) => d !== removed.date || remainingDates.has(d));

      let newStatus = job.status;
      if (job.type === 'single' && job.status === 'completed' && notes.length === 0) {
        newStatus = 'scheduled';
      }

      // If this was the last completion for that date, pull the matching
      // line item from the customer's open draft and unmark billed_dates
      // so the next completion (or scheduled rollup) can re-bill cleanly.
      let billedDates = Array.isArray(job.billed_dates) ? [...job.billed_dates] : [];
      if (dateGone) {
        const removeResult = await removeCompletionFromDraft(client, {
          orgId: req.organization.id,
          jobId: job.id,
          customerId: job.customer_id,
          date: removed.date,
        });
        if (removeResult.removed) {
          billedDates = billedDates.filter((d) => d !== removed.date);
        }
        await reverseReferralCredit(client, { orgId: req.organization.id, jobId: job.id, date: removed.date });
      }

      await client.query(
        `UPDATE jobs SET
           completion_notes = $3::jsonb,
           completed_dates = $4::jsonb,
           status = $5,
           billed_dates = $6::jsonb,
           updated_at = NOW()
         WHERE id = $1 AND organization_id = $2`,
        [
          req.params.id, req.organization.id,
          JSON.stringify(notes),
          JSON.stringify(completedDates),
          newStatus,
          JSON.stringify(billedDates.sort()),
        ]
      );

      const { rows } = await client.query(`${BASE_SELECT} WHERE j.id = $1 LIMIT 1`, [req.params.id]);
      return rows[0];
    });
    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Date-based completion edit/undo. Unlike the :index variants above, these key
// off the completion date, so they work for migrated/older visits that live in
// completed_dates without a completion_notes entry (no index to reference).
router.put('/:id/completions/by-date/:date', requireRole('admin', 'lead'), async (req, res, next) => {
  const { date } = req.params;
  if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  const { note } = req.body || {};

  try {
    const job = await loadJobInOrg(req.organization.id, req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });
    const completedDates = Array.isArray(job.completed_dates) ? job.completed_dates : [];
    if (!completedDates.includes(date)) {
      return res.status(404).json({ error: 'No completion on that date' });
    }
    const notes = Array.isArray(job.completion_notes) ? [...job.completion_notes] : [];
    const noteVal = note === '' ? null : note;
    const existingIdx = notes.findIndex((n) => n.date === date);
    if (existingIdx >= 0) {
      notes[existingIdx] = { ...notes[existingIdx], note: noteVal };
    } else {
      // Backfill a note record for a bare (migrated) completion. Attribution is
      // unknown, so completedBy/By-name stay null — this is an annotation, not
      // a claim about who did the work.
      notes.push({ date, note: noteVal, completedBy: null, completedByName: null, completedAt: null });
    }

    await query(
      `UPDATE jobs SET completion_notes = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [req.params.id, req.organization.id, JSON.stringify(notes)]
    );
    await returnJob(res, req.params.id);
  } catch (err) { next(err); }
});

router.delete('/:id/completions/by-date/:date', requireRole('admin', 'lead'), async (req, res, next) => {
  const { date } = req.params;
  if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });

  try {
    const result = await withTransaction(async (client) => {
      const { rows: jobRows } = await client.query(
        'SELECT * FROM jobs WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL LIMIT 1',
        [req.params.id, req.organization.id]
      );
      if (jobRows.length === 0) throw Object.assign(new Error('Not found'), { status: 404 });
      const job = jobRows[0];

      const completedDates0 = Array.isArray(job.completed_dates) ? job.completed_dates : [];
      if (!completedDates0.includes(date)) {
        throw Object.assign(new Error('No completion on that date'), { status: 404 });
      }

      const notes = (Array.isArray(job.completion_notes) ? job.completion_notes : [])
        .filter((n) => n.date !== date);
      const completedDates = completedDates0.filter((d) => d !== date);

      let newStatus = job.status;
      if (job.type === 'single' && job.status === 'completed' && completedDates.length === 0) {
        newStatus = 'scheduled';
      }

      // The date is fully removed, so pull any matching draft line + unmark it.
      let billedDates = Array.isArray(job.billed_dates) ? [...job.billed_dates] : [];
      const removeResult = await removeCompletionFromDraft(client, {
        orgId: req.organization.id,
        jobId: job.id,
        customerId: job.customer_id,
        date,
      });
      if (removeResult.removed) {
        billedDates = billedDates.filter((d) => d !== date);
      }
      await reverseReferralCredit(client, { orgId: req.organization.id, jobId: job.id, date });

      await client.query(
        `UPDATE jobs SET
           completion_notes = $3::jsonb,
           completed_dates = $4::jsonb,
           status = $5,
           billed_dates = $6::jsonb,
           updated_at = NOW()
         WHERE id = $1 AND organization_id = $2`,
        [
          req.params.id, req.organization.id,
          JSON.stringify(notes),
          JSON.stringify(completedDates),
          newStatus,
          JSON.stringify(billedDates.sort()),
        ]
      );

      const { rows } = await client.query(`${BASE_SELECT} WHERE j.id = $1 LIMIT 1`, [req.params.id]);
      return rows[0];
    });
    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

router.post('/:id/skip', requireRole('admin', 'lead'), async (req, res, next) => {
  const { date } = req.body || {};
  if (!isValidDate(date)) return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });
  try {
    const job = await loadJobInOrg(req.organization.id, req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });
    if (job.type !== 'recurring') return res.status(400).json({ error: 'Only recurring jobs can be skipped' });

    const skipped = Array.isArray(job.skipped_dates) ? job.skipped_dates : [];
    if (!skipped.includes(date)) skipped.push(date);

    await query(
      `UPDATE jobs SET skipped_dates = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [req.params.id, req.organization.id, JSON.stringify(skipped)]
    );
    await returnJob(res, req.params.id);
  } catch (err) { next(err); }
});

router.delete('/:id/skip/:date', requireRole('admin', 'lead'), async (req, res, next) => {
  const { date } = req.params;
  if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  try {
    const job = await loadJobInOrg(req.organization.id, req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });

    const skipped = (Array.isArray(job.skipped_dates) ? job.skipped_dates : []).filter((d) => d !== date);

    await query(
      `UPDATE jobs SET skipped_dates = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [req.params.id, req.organization.id, JSON.stringify(skipped)]
    );
    await returnJob(res, req.params.id);
  } catch (err) { next(err); }
});

router.post('/:id/reschedule', requireRole('admin', 'lead'), async (req, res, next) => {
  const { date, new_date } = req.body || {};
  if (!isValidDate(date) || !isValidDate(new_date)) {
    return res.status(400).json({ error: 'date and new_date are required (YYYY-MM-DD)' });
  }
  if (date === new_date) return res.status(400).json({ error: 'new_date must differ from date' });

  try {
    const job = await loadJobInOrg(req.organization.id, req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });
    if (job.type !== 'recurring') return res.status(400).json({ error: 'Only recurring jobs can be rescheduled' });

    const rescheduled = (job.rescheduled_dates && typeof job.rescheduled_dates === 'object') ? { ...job.rescheduled_dates } : {};
    rescheduled[date] = new_date;

    await query(
      `UPDATE jobs SET rescheduled_dates = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [req.params.id, req.organization.id, JSON.stringify(rescheduled)]
    );
    await returnJob(res, req.params.id);
  } catch (err) { next(err); }
});

router.delete('/:id/reschedule/:date', requireRole('admin', 'lead'), async (req, res, next) => {
  const { date } = req.params;
  if (!isValidDate(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  try {
    const job = await loadJobInOrg(req.organization.id, req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });

    const rescheduled = (job.rescheduled_dates && typeof job.rescheduled_dates === 'object') ? { ...job.rescheduled_dates } : {};
    delete rescheduled[date];

    await query(
      `UPDATE jobs SET rescheduled_dates = $3::jsonb, updated_at = NOW()
       WHERE id = $1 AND organization_id = $2`,
      [req.params.id, req.organization.id, JSON.stringify(rescheduled)]
    );
    await returnJob(res, req.params.id);
  } catch (err) { next(err); }
});

router.post('/:id/generate-invoice', requireRole('admin', 'lead'), async (req, res, next) => {
  const { from, to, description } = req.body || {};
  if (!isValidDate(from) || !isValidDate(to)) {
    return res.status(400).json({ error: 'from and to are required (YYYY-MM-DD)' });
  }
  if (from > to) return res.status(400).json({ error: 'from must be <= to' });

  try {
    const job = await loadJobInOrg(req.organization.id, req.params.id);
    if (!job) return res.status(404).json({ error: 'Not found' });
    if (job.type !== 'recurring') {
      return res.status(400).json({ error: 'Only recurring jobs can be batch-invoiced' });
    }

    const completed = (job.completed_dates || []).filter((d) => d >= from && d <= to).sort();
    if (completed.length === 0) {
      return res.status(400).json({ error: 'No completed visits in this range' });
    }

    // Each visit as it was on the day: its own lines and prices where they
    // were recorded, the job as it stands now where they were not.
    const lineItems = completed.flatMap((date) => invoiceLinesForVisit(job, date));

    const invoiceId = await withTransaction(async (client) => {
      const bumped = await client.query(
        `UPDATE organizations
         SET next_invoice_number = next_invoice_number + 1
         WHERE id = $1
         RETURNING next_invoice_number - 1 AS invoice_number`,
        [req.organization.id]
      );
      const invoiceNumber = bumped.rows[0].invoice_number;

      const inserted = await client.query(
        `INSERT INTO invoices
          (organization_id, customer_id, invoice_number, status, description, date, line_items)
         VALUES ($1, $2, $3, 'draft', $4, CURRENT_DATE, $5::jsonb)
         RETURNING id`,
        [
          req.organization.id,
          job.customer_id,
          invoiceNumber,
          description || `${job.title} — ${from} to ${to}`,
          JSON.stringify(lineItems),
        ]
      );

      // Mark these completion dates as billed so auto-invoice (now or
      // later) doesn't roll them up again.
      const billedDates = Array.from(new Set([
        ...(Array.isArray(job.billed_dates) ? job.billed_dates : []),
        ...completed,
      ])).sort();
      await client.query(
        `UPDATE jobs SET billed_dates = $2::jsonb, updated_at = NOW() WHERE id = $1`,
        [job.id, JSON.stringify(billedDates)]
      );

      return inserted.rows[0].id;
    });

    const { rows } = await query(
      `SELECT
         i.id, i.customer_id, i.invoice_number, i.status, i.description,
         i.date, i.sent_date, i.paid_date, i.line_items,
         i.created_at, i.updated_at,
         c.first_name AS customer_first_name,
         c.last_name AS customer_last_name,
         c.business_name AS customer_business_name
       FROM invoices i JOIN customers c ON c.id = i.customer_id
       WHERE i.id = $1 LIMIT 1`,
      [invoiceId]
    );
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

router.delete('/:id', requireRole('admin', 'lead'), async (req, res, next) => {
  try {
    const { rowCount } = await query(
      `UPDATE jobs SET deleted_at = NOW()
       WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
      [req.params.id, req.organization.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: 'Not found' });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
