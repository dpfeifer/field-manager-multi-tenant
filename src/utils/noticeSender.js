/**
 * Customer notices: reading the schedule, sending the emails, keeping the
 * record. The rules themselves (which batch announces which visit, and when)
 * are in src/utils/notices.js, which has no database in it.
 */
const { query } = require('../config/db');
const { sendEmail } = require('./email');
const N = require('./notices');

const SWITCHED_OFF = 'Customer notices are switched off. Turn them on under Settings, Sections.';

/**
 * Every company's email goes through one account with a daily limit, and
 * invoices and password resets go through it too. Notices go out dozens at a
 * time, so together they may use only part of the day's allowance.
 * NOTICES_DAILY_CAP changes the number; 0 takes the limit off.
 */
const DEFAULT_DAILY_CAP = 70;
function dailyCap() {
  const n = parseInt(process.env.NOTICES_DAILY_CAP, 10);
  if (n === 0) return Infinity;
  return n > 0 ? n : DEFAULT_DAILY_CAP;
}
async function capReached() {
  const cap = dailyCap();
  if (cap === Infinity) return false;
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM customer_notices
     WHERE status = 'sent' AND kind <> 'booked' AND created_at > NOW() - INTERVAL '24 hours'`
  );
  return rows[0].n >= cap;
}

/** Why this company's notices cannot go out just now, or null when they can. */
function holdReason(r) {
  // Anyone can open the public demo and type any address into it.
  if (r.is_demo === true) return { code: 'demo', message: 'This is the demo, so no notices are sent from it.' };
  if (r.subscription_status === 'past_due') {
    return { code: 'past_due', message: 'Payment is past due, so notices are on hold. They start again once it is sorted out.' };
  }
  if (!String(r.email || '').trim()) {
    return { code: 'no_company_email', message: 'Notices need your company\'s email, so that a customer\'s reply reaches you. Add it under Settings, Business.' };
  }
  return null;
}

/** Everything about one company that a notice needs. Null if the company is gone. */
async function loadContext(orgId) {
  const { rows } = await query(
    `SELECT o.id, o.name, o.timezone, o.features, o.is_demo, o.subscription_status,
            s.company_name, s.phone, s.email, s.notice_config, s.job_label
     FROM organizations o
     LEFT JOIN organization_settings s ON s.organization_id = o.id
     WHERE o.id = $1 AND o.deleted_at IS NULL LIMIT 1`,
    [orgId]
  );
  if (rows.length === 0) return null;
  const r = rows[0];
  // What this company calls a visit. "Job" is the office's word, not one to
  // use to a customer.
  const visitWord = r.job_label && r.job_label !== 'Job' ? r.job_label.toLowerCase() : 'visit';
  return {
    orgId: r.id,
    timezone: r.timezone || 'America/New_York',
    demo: r.is_demo === true,
    hold: holdReason(r),
    visitWord,
    on: !!(r.features && r.features.notices === true),
    company: { name: r.company_name || r.name, phone: r.phone || '', email: r.email || '' },
    config: N.normalizeNoticeConfig(r.notice_config, visitWord).config,
    booked: (r.notice_config && r.notice_config.booked) || null,
  };
}

// Only what the recurrence maths reads. A waiting job has no day to announce.
async function loadJobs(orgId) {
  const { rows } = await query(
    `SELECT j.id, j.customer_id, j.title, j.type, j.date, j.start_date, j.end_date,
            j.recurrence_pattern, j.status, j.completed_dates, j.skipped_dates,
            j.rescheduled_dates, j.deleted_dates, j.start_time::text AS start_time
     FROM jobs j
     JOIN customers c ON c.id = j.customer_id AND c.deleted_at IS NULL
     WHERE j.organization_id = $1 AND j.deleted_at IS NULL AND j.status <> 'waiting'`,
    [orgId]
  );
  return rows;
}

async function loadCustomers(orgId, ids) {
  if (ids.length === 0) return new Map();
  const { rows } = await query(
    `SELECT id, first_name, last_name, business_name, email, notices_opt_out_at
     FROM customers WHERE organization_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`,
    [orgId, ids]
  );
  return new Map(rows.map((c) => [c.id, c]));
}

const visitKey = (v) => `${v.job_id}|${v.date}`;

/** The visits on `dates` that a customer has already been told about. */
async function toldSet(orgId, kind, dates) {
  if (dates.length === 0) return new Set();
  const { rows } = await query(
    `SELECT job_id, visit_date FROM notice_visits
     WHERE organization_id = $1 AND kind = $2 AND visit_date = ANY($3::date[])`,
    [orgId, kind, dates]
  );
  return new Set(rows.map((r) => `${r.job_id}|${r.visit_date}`));
}

/** For each batch key: the customers left out of it, and who left each one out. */
async function skipsFor(orgId, keys) {
  const out = new Map(keys.map((k) => [k, new Map()]));
  if (keys.length === 0) return out;
  const { rows } = await query(
    'SELECT batch_key, customer_id, skipped_by FROM notice_skips WHERE organization_id = $1 AND batch_key = ANY($2::text[])',
    [orgId, keys]
  );
  rows.forEach((r) => out.get(r.batch_key).set(r.customer_id, r.skipped_by));
  return out;
}

/** Leave one customer out of one batch, or put them back. False if they are not this company's. */
async function setSkip(orgId, batchKey, customerId, skip, userId) {
  const owns = await query(
    'SELECT 1 FROM customers WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL', [customerId, orgId]
  );
  if (owns.rows.length === 0) return false;
  if (skip) {
    await query(
      `INSERT INTO notice_skips (organization_id, batch_key, customer_id, skipped_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (organization_id, batch_key, customer_id) DO NOTHING`,
      [orgId, batchKey, customerId, userId]
    );
  } else {
    await query('DELETE FROM notice_skips WHERE organization_id = $1 AND batch_key = $2 AND customer_id = $3', [orgId, batchKey, customerId]);
  }
  return true;
}

const displayName = (c) => c.business_name || [c.first_name, c.last_name].filter(Boolean).join(' ') || 'Customer';

/**
 * The visits on `dates` nobody has been told about yet, one group per
 * customer, each saying whether that customer can be emailed.
 */
async function pendingAdvance(ctx, dates, only = null) {
  const jobs = await loadJobs(ctx.orgId);
  const told = await toldSet(ctx.orgId, 'advance', dates);
  let visits = N.visitsOn(jobs, dates).filter((v) => !told.has(visitKey(v)));
  if (only) visits = visits.filter((v) => only.has(visitKey(v)));
  const customers = await loadCustomers(ctx.orgId, [...new Set(visits.map((v) => v.customer_id))]);
  const groups = new Map();
  for (const v of visits) {
    const c = customers.get(v.customer_id);
    if (!c) continue;
    if (!groups.has(c.id)) groups.set(c.id, { customer: c, name: displayName(c), can: N.deliverability(c), visits: [] });
    groups.get(c.id).visits.push(v);
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const WHY_FAILED = {
  not_configured: 'Email is not set up on this server.',
  resend_error: 'The email service turned it down.',
  exception: 'The email service could not be reached.',
  daily_cap: 'Today\'s email limit was reached first. Send it tomorrow from Not told yet.',
  quota: 'Today\'s email limit was reached first. Send it tomorrow from Not told yet.',
};

/**
 * Sends one customer one notice and writes it to the record. A visit is
 * marked as told only when the email actually went, so one that failed stays
 * on the "not told yet" list. Returns 'sent' or 'failed'.
 */
async function deliver(ctx, { kind, template, customer, visits, reason = null, batchKey = null, userId = null }) {
  const mail = N.renderNotice({
    template, company: ctx.company, customer, visits, reason,
    stopUrl: N.stopUrl(process.env.APP_URL || 'https://fieldmgr.com', customer.id),
  });
  const result = kind !== 'booked' && await capReached() ? { sent: false, reason: 'daily_cap' } : await sendEmail({
    to: customer.email.trim(), subject: mail.subject, html: mail.html, text: mail.text,
    replyTo: ctx.company.email || undefined,
    fromName: ctx.company.name,
  });
  const status = result.sent ? 'sent' : 'failed';
  const detail = result.sent ? null : [WHY_FAILED[result.reason] || 'It could not be sent.', result.error].filter(Boolean).join(' ');
  const { rows } = await query(
    `INSERT INTO customer_notices
       (organization_id, customer_id, kind, batch_key, to_email, subject, visits, status, detail, sent_by, reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11)
     RETURNING id`,
    [
      ctx.orgId, customer.id, kind, batchKey, customer.email.trim(), mail.subject,
      JSON.stringify(visits.map((v) => ({ job_id: v.job_id, date: v.date, title: v.title, was: v.was || undefined }))),
      status, detail, userId, reason,
    ]
  );
  if (result.sent) {
    // A missed-work notice names the new day, so the customer has been told
    // about that day: the advance notice must not tell them again.
    // A booking is the opposite: the reminder still follows nearer the day,
    // unless that reminder has already gone out, when being told of the
    // booking was being told.
    const now = N.localNow(ctx.timezone);
    const late = (v) => { const by = N.announcedBy(ctx.config, v.date, now); return !!by && by.passed; };
    for (const v of visits) {
      const kinds = kind === 'missed' || (kind === 'booked' && late(v)) ? [kind, 'advance'] : [kind];
      for (const k of kinds) {
        // eslint-disable-next-line no-await-in-loop
        await query(
          `INSERT INTO notice_visits (organization_id, job_id, visit_date, kind, notice_id)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (job_id, visit_date, kind) DO NOTHING`,
          [ctx.orgId, v.job_id, v.date, k, rows[0].id]
        );
      }
    }
  }
  return status;
}

/**
 * A customer the office left out of this batch: no email, but written to the
 * record. Their visits are not marked as told. They were not, so they stay
 * on the "not told yet" list, where the office can still tell them.
 */
async function recordLeftOut(ctx, { customer, visits, batchKey, userId }) {
  await query(
    `INSERT INTO customer_notices
       (organization_id, customer_id, kind, batch_key, to_email, subject, visits, status, sent_by)
     VALUES ($1, $2, 'advance', $3, $4, NULL, $5::jsonb, 'skipped', $6)`,
    [
      ctx.orgId, customer.id, batchKey, String(customer.email || '').trim() || null,
      JSON.stringify(visits.map((v) => ({ job_id: v.job_id, date: v.date, title: v.title }))), userId,
    ]
  );
}

/** Sends the advance notice to every group that can be emailed. Returns the counts. */
async function sendAdvance(ctx, groups, { batchKey = null, userId = null, skips = null } = {}) {
  const tally = { customers: groups.length, visits: 0, sent: 0, failed: 0, no_email: 0, opted_out: 0, left_out: 0 };
  for (const g of groups) {
    tally.visits += g.visits.length;
    if (skips && skips.has(g.customer.id)) {
      // eslint-disable-next-line no-await-in-loop
      await recordLeftOut(ctx, { customer: g.customer, visits: g.visits, batchKey, userId: skips.get(g.customer.id) });
      tally.left_out += 1;
      continue;
    }
    if (g.can !== 'ok') { tally[g.can] += 1; continue; }
    // One at a time: a batch is a few dozen emails, and order in the record
    // then matches the order they went out.
    // eslint-disable-next-line no-await-in-loop
    const status = await deliver(ctx, { kind: 'advance', template: ctx.config.advance, customer: g.customer, visits: g.visits, batchKey, userId });
    tally[status] += 1;
  }
  return tally;
}

/**
 * Tells a customer about one visit that was just booked: the office ticked
 * "email them". It is their choice each time, so it does not depend on the
 * notices section being on. Never throws: the booking is already saved, and
 * a failed email must not look like a failed booking. Returns 'sent',
 * 'failed', or why it could not be sent ('no_email', 'opted_out', 'demo').
 */
async function sendBooked(orgId, jobId, userId = null) {
  try {
    const ctx = await loadContext(orgId);
    // Anyone can open the public demo and type any address into it.
    if (!ctx || ctx.demo) return 'demo';
    const { rows } = await query(
      `SELECT id AS job_id, customer_id, date, title, start_time::text AS start_time
       FROM jobs WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL AND type = 'single' AND date IS NOT NULL`,
      [jobId, orgId]
    );
    if (rows.length === 0) return 'failed';
    const customer = (await loadCustomers(orgId, [rows[0].customer_id])).get(rows[0].customer_id);
    const can = N.deliverability(customer);
    if (can !== 'ok') return can;
    return await deliver(ctx, { kind: 'booked', template: N.bookedTemplate(ctx.visitWord, ctx.company, ctx.booked), customer, visits: rows, userId });
  } catch (err) {
    console.error('[notices] booking email failed:', err);
    return 'failed';
  }
}

/**
 * One batch, once. The run is claimed before anything is sent, so a restart
 * part-way through cannot start it again; null means it had already run.
 */
async function runBatch(ctx, due, { userId = null } = {}) {
  const claim = await query(
    `INSERT INTO notice_runs (organization_id, batch_key) VALUES ($1, $2)
     ON CONFLICT (organization_id, batch_key) DO NOTHING RETURNING batch_key`,
    [ctx.orgId, due.key]
  );
  if (claim.rows.length === 0) return null;
  const groups = await pendingAdvance(ctx, due.dates);
  const skips = (await skipsFor(ctx.orgId, [due.key])).get(due.key);
  const tally = await sendAdvance(ctx, groups, { batchKey: due.key, userId, skips });
  await query(
    'UPDATE notice_runs SET visits_count = $3, sent_count = $4 WHERE organization_id = $1 AND batch_key = $2',
    [ctx.orgId, due.key, tally.visits, tally.sent]
  );
  return tally;
}

/**
 * The scheduler's part: every company with notices on, on its own clock.
 * Called each minute; a batch that is due and has not run goes out.
 */
async function runDueBatches(at = new Date()) {
  const { rows } = await query(
    `SELECT id FROM organizations WHERE deleted_at IS NULL AND (features->>'notices') = 'true'`
  );
  for (const r of rows) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const ctx = await loadContext(r.id);
      // On hold, a batch is not marked as run: sorted out the same day, it
      // still goes.
      if (!ctx || !ctx.on || ctx.hold) continue;
      const now = N.localNow(ctx.timezone, at);
      const since = ctx.config.advance.enabled_at ? N.localNow(ctx.timezone, new Date(ctx.config.advance.enabled_at)) : null;
      for (const due of N.dueBatches(ctx.config, now, since)) {
        // eslint-disable-next-line no-await-in-loop
        const tally = await runBatch(ctx, due);
        if (tally) console.log(`[notices] ${due.key} for ${r.id}: ${tally.sent} sent, ${tally.failed} failed, ${tally.no_email} without email, ${tally.opted_out} opted out, ${tally.left_out} left out`);
      }
    } catch (err) {
      console.error(`[notices] run failed for ${r.id}:`, err);
    }
  }
}

/**
 * What the Notices screen shows: the batches coming up and who is in them,
 * the visits nobody has been told about, and what went out lately.
 */
async function overview(ctx, at = new Date()) {
  const now = N.localNow(ctx.timezone, at);
  const adv = ctx.config.advance;
  const upcoming = N.upcomingBatches(ctx.config, now);
  const ran = new Set((await query(
    'SELECT batch_key FROM notice_runs WHERE organization_id = $1 AND batch_key = ANY($2::text[])',
    [ctx.orgId, upcoming.map((u) => u.key)]
  )).rows.map((r) => r.batch_key));

  // A date's notice has "gone out" once its batch's time has passed, or once
  // that batch was sent early by hand. From then on, a visit on it that
  // nobody was told about belongs on the "not told yet" list.
  const sentEarly = upcoming.filter((u) => ran.has(u.key)).flatMap((u) => u.dates);
  const untoldDates = adv.enabled ? [...new Set([...N.untoldWindow(ctx.config, now), ...sentEarly])].sort() : [];
  const dates = [...new Set([...upcoming.flatMap((u) => u.dates), ...untoldDates])];

  const jobs = await loadJobs(ctx.orgId);
  const told = await toldSet(ctx.orgId, 'advance', dates);
  const visits = N.visitsOn(jobs, dates).filter((v) => !told.has(visitKey(v)));
  const customers = await loadCustomers(ctx.orgId, [...new Set(visits.map((v) => v.customer_id))]);

  const failed = new Map();
  const leftOut = new Set();
  (await query(
    `SELECT visits, status, detail FROM customer_notices
     WHERE organization_id = $1 AND kind = 'advance' AND status IN ('failed', 'skipped')
       AND created_at > NOW() - INTERVAL '14 days'
     ORDER BY created_at`,
    [ctx.orgId]
  )).rows.forEach((r) => (r.visits || []).forEach((v) => {
    const key = `${v.job_id}|${v.date}`;
    if (r.status === 'failed') failed.set(key, r.detail === WHY_FAILED.daily_cap ? 'The daily email limit was reached first' : 'The email failed');
    else leftOut.add(key);
  }));

  const describe = (v) => {
    const c = customers.get(v.customer_id);
    const can = N.deliverability(c);
    return { ...v, customer_name: c ? displayName(c) : 'Customer', email: c ? (c.email || '') : '', can };
  };

  const skips = await skipsFor(ctx.orgId, upcoming.map((u) => u.key));
  const upcomingOut = upcoming.map((u) => {
    const mine = visits.filter((v) => u.dates.includes(v.date)).map(describe);
    const people = new Map();
    mine.forEach((v) => people.set(v.customer_id, v.can));
    const cans = [...people.values()];
    return {
      left_out: [...people.keys()].filter((id) => skips.get(u.key).has(id)).length,
      key: u.key, send_date: u.sendDate, send_time: u.sendTime, dates: u.dates,
      covers: u.batch.covers, sent_early: ran.has(u.key),
      visits: mine.length, customers: people.size,
      no_email: cans.filter((c) => c === 'no_email').length,
      opted_out: cans.filter((c) => c === 'opted_out').length,
    };
  });

  // A visit whose notice was due before notices were switched on was never
  // going to be told: say that, and not that it was added late.
  const since = adv.enabled_at ? N.localNow(ctx.timezone, new Date(adv.enabled_at)) : null;
  const beforeSwitchOn = (v) => {
    const by = since && N.announcedBy(ctx.config, v.date, now);
    return !!by && (by.sendDate < since.date || (by.sendDate === since.date && by.batch.send_time <= since.time));
  };
  // And one whose batch never ran at all (the server was down through its
  // whole send day) was not added late either.
  const untoldVisits = visits.filter((v) => untoldDates.includes(v.date));
  const batchOf = (v) => { const by = N.announcedBy(ctx.config, v.date, now); return by ? by.key : null; };
  const batchRan = new Set((await query(
    'SELECT batch_key FROM notice_runs WHERE organization_id = $1 AND batch_key = ANY($2::text[])',
    [ctx.orgId, [...new Set(untoldVisits.map(batchOf).filter(Boolean))]]
  )).rows.map((r) => r.batch_key));
  // A visit someone chose to leave out is listed, but not ticked: telling
  // that customer after all should be a decision, not a default.
  const untold = untoldVisits.map(describe).map((v) => ({
    ...v,
    left_out: v.can === 'ok' && leftOut.has(visitKey(v)) && !failed.has(visitKey(v)),
    why: v.can === 'no_email' ? 'No email address'
      : v.can === 'opted_out' ? 'Asked not to get notices'
      : failed.has(visitKey(v)) ? failed.get(visitKey(v))
      : leftOut.has(visitKey(v)) ? 'Left out when its notice went out'
      : beforeSwitchOn(v) ? 'Its notice was due before notices were switched on'
      : !batchRan.has(batchOf(v)) ? 'Its notice did not go out'
      : 'Added or moved after its notice went out',
  }));

  // Days no send day covers matter only when there is work on them: most
  // companies have a day they never work.
  const uncovered = N.uncoveredDays(adv.batches);
  const ahead = Array.from({ length: 14 }, (_, i) => N.addDaysYMD(now.date, i)).filter((d) => uncovered.includes(N.dowOf(d)));
  const missedDays = [...new Set(N.visitsOn(jobs, ahead).map((v) => N.dowOf(v.date)))].sort();

  const recent = (await query(
    `SELECT n.id, n.kind, n.to_email, n.subject, n.visits, n.status, n.detail, n.created_at, n.batch_key, n.reason,
            c.first_name, c.last_name, c.business_name, u.name AS sent_by_name
     FROM customer_notices n
     JOIN customers c ON c.id = n.customer_id
     LEFT JOIN users u ON u.id = n.sent_by
     WHERE n.organization_id = $1
     ORDER BY n.created_at DESC LIMIT 40`,
    [ctx.orgId]
  )).rows.map((r) => ({
    id: r.id, kind: r.kind, to_email: r.to_email, subject: r.subject, visits: r.visits,
    status: r.status, detail: r.detail, created_at: r.created_at, reason: r.reason,
    by: r.sent_by_name || (r.batch_key ? 'The schedule' : null),
    customer_name: displayName(r),
  }));

  return {
    now, timezone: ctx.timezone, hold: ctx.hold, enabled: adv.enabled, has_schedule: adv.batches.length > 0,
    uncovered: missedDays, upcoming: upcomingOut, untold, recent,
  };
}

module.exports = {
  SWITCHED_OFF, loadContext, skipsFor, setSkip, pendingAdvance, sendAdvance, sendBooked, runBatch, runDueBatches, overview, deliver, displayName,
};
