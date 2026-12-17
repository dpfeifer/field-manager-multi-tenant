const express = require('express');
const { query } = require('../config/db');
const { requireRole } = require('../middleware/auth');
const N = require('../utils/notices');
const sender = require('../utils/noticeSender');

const router = express.Router();

// The office's tool: admins and leads. And only while the section is on.
router.use(requireRole('admin', 'lead'));
router.use(async (req, res, next) => {
  try {
    const ctx = await sender.loadContext(req.organization.id);
    if (!ctx || !ctx.on) return res.status(403).json({ error: sender.SWITCHED_OFF });
    req.notices = ctx;
    next();
  } catch (err) { next(err); }
});

// Every route that emails customers goes through this: a company on hold
// (the demo, no company email, payment past due) sends nothing.
const canSend = (req, res, next) => (req.notices.hold
  ? res.status(409).json({ error: req.notices.hold.message })
  : next());

const describeConfig = (ctx) => ({
  config: ctx.config,
  uncovered: N.uncoveredDays(ctx.config.advance.batches),
  timezone: ctx.timezone,
  company_email: ctx.company.email,
  standard: N.standardWording(ctx.visitWord),
});

router.get('/config', (req, res) => res.json(describeConfig(req.notices)));

// Nothing with a mistake in it is saved: the reply lists every problem.
router.put('/config', requireRole('admin'), async (req, res, next) => {
  try {
    const { config, errors } = N.normalizeNoticeConfig(req.body && req.body.config, req.notices.visitWord);
    // Switched on already, the rest can still be edited: they are on hold, not wrong.
    if (config.advance.enabled && !req.notices.config.advance.enabled && !req.notices.company.email.trim()) {
      errors.push('Add your company\'s email under Settings, Business, before switching notices on. Customers reply to these emails, and that is where the replies go.');
    }
    if (errors.length) return res.status(400).json({ error: errors[0], errors });
    // The moment they were switched on is the server's to say, and it does
    // not move when the schedule is edited later.
    const before = req.notices.config.advance;
    config.advance.enabled_at = config.advance.enabled
      ? ((before.enabled && before.enabled_at) || new Date().toISOString())
      : null;
    await query(
      `INSERT INTO organization_settings (organization_id, notice_config)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (organization_id)
       DO UPDATE SET notice_config = COALESCE(organization_settings.notice_config, '{}'::jsonb) || $2::jsonb, updated_at = NOW()`,
      [req.organization.id, JSON.stringify(N.storedNoticeConfig(config, req.notices.visitWord))]
    );
    res.json(describeConfig({ ...req.notices, config }));
  } catch (err) { next(err); }
});

// The wording as a customer would see it, with made-up visits (named after
// the company's own latest work), so a change can be read before it is
// saved. Nothing is sent.
router.post('/preview-wording', async (req, res, next) => {
  try {
    const kind = req.body && req.body.kind === 'missed' ? 'missed' : 'advance';
    const { config } = N.normalizeNoticeConfig(req.body && req.body.config, req.notices.visitWord);
    const now = N.localNow(req.notices.timezone);
    const day = N.addDaysYMD(now.date, 3);
    const { rows } = await query(
      `SELECT title FROM jobs WHERE organization_id = $1 AND deleted_at IS NULL AND title <> ''
       GROUP BY title ORDER BY MAX(created_at) DESC LIMIT 2`,
      [req.organization.id]
    );
    const [first = 'Weekly service', second] = rows.map((r) => r.title);
    const mail = N.renderNotice({
      template: config[kind],
      company: req.notices.company,
      customer: { first_name: 'Alex', last_name: 'Sample' },
      visits: kind === 'missed'
        ? [{ date: day, was: now.date, title: first }]
        : [{ date: day, title: first, start_time: '09:00:00' }, ...(second ? [{ date: N.addDaysYMD(day, 1), title: second }] : [])],
      reason: kind === 'missed' ? 'The reason you type on the day goes here.' : null,
      stopUrl: '#',
    });
    res.json({ subject: mail.subject, html: mail.html });
  } catch (err) { next(err); }
});

router.get('/overview', async (req, res, next) => {
  try { res.json(await sender.overview(req.notices)); } catch (err) { next(err); }
});

const validDates = (list) => (Array.isArray(list) ? list : []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 14);

// Who is in a batch, and the email the first of them would get. Nothing is sent.
router.post('/advance/preview', async (req, res, next) => {
  try {
    const dates = validDates(req.body && req.body.dates);
    const key = String((req.body && req.body.key) || '');
    const groups = await sender.pendingAdvance(req.notices, dates);
    const skips = key ? (await sender.skipsFor(req.organization.id, [key])).get(key) : new Map();
    const first = groups.find((g) => g.can === 'ok' && !skips.has(g.customer.id));
    const sample = first ? N.renderNotice({
      template: req.notices.config.advance, company: req.notices.company,
      customer: first.customer, visits: first.visits, stopUrl: '#',
    }) : null;
    res.json({
      groups: groups.map((g) => ({
        customer_id: g.customer.id, customer_name: g.name, email: g.customer.email || '', can: g.can, visits: g.visits,
        left_out: skips.has(g.customer.id),
      })),
      sample: sample ? { to: first.name, subject: sample.subject, html: sample.html } : null,
    });
  } catch (err) { next(err); }
});

// Leave one customer out of one upcoming batch, or put them back. "Not this
// time": for never, there is the box on the customer's own record.
router.post('/advance/skip', async (req, res, next) => {
  try {
    const key = String((req.body && req.body.key) || '');
    const customerId = String((req.body && req.body.customer_id) || '');
    const now = N.localNow(req.notices.timezone);
    if (!N.upcomingBatches(req.notices.config, now).some((u) => u.key === key)) {
      return res.status(404).json({ error: 'That batch is no longer coming up. Reload and try again.' });
    }
    const ran = await query('SELECT 1 FROM notice_runs WHERE organization_id = $1 AND batch_key = $2', [req.organization.id, key]);
    if (ran.rows.length) return res.status(409).json({ error: 'That batch has already gone out.' });
    if (!/^[0-9a-f-]{36}$/i.test(customerId) || !(await sender.setSkip(req.organization.id, key, customerId, req.body.skip !== false, req.user.sub))) {
      return res.status(404).json({ error: 'That customer was not found.' });
    }
    res.json({ ok: true, left_out: req.body.skip !== false });
  } catch (err) { next(err); }
});

// Send an upcoming batch now. It is recorded as that batch's run, so it does
// not go out again when its own time comes.
router.post('/advance/run', requireRole('admin'), canSend, async (req, res, next) => {
  try {
    const key = String((req.body && req.body.key) || '');
    const now = N.localNow(req.notices.timezone);
    const due = N.upcomingBatches(req.notices.config, now).find((u) => u.key === key);
    if (!due) return res.status(404).json({ error: 'That batch is no longer coming up. Reload and try again.' });
    const tally = await sender.runBatch(req.notices, due, { userId: req.user.sub });
    if (!tally) return res.status(409).json({ error: 'That batch has already gone out.' });
    res.json({ ok: true, tally });
  } catch (err) { next(err); }
});

// Tell the customers behind chosen visits now: the ones on the "not told
// yet" list. Each visit is { job_id, date }.
router.post('/advance/send', canSend, async (req, res, next) => {
  try {
    const wanted = (Array.isArray(req.body && req.body.visits) ? req.body.visits : [])
      .filter((v) => v && /^[0-9a-f-]{36}$/i.test(v.job_id || '') && /^\d{4}-\d{2}-\d{2}$/.test(v.date || ''))
      .slice(0, 500);
    if (wanted.length === 0) return res.status(400).json({ error: 'Choose at least one visit.' });
    const only = new Set(wanted.map((v) => `${v.job_id}|${v.date}`));
    const groups = await sender.pendingAdvance(req.notices, [...new Set(wanted.map((v) => v.date))], only);
    const tally = await sender.sendAdvance(req.notices, groups, { userId: req.user.sub });
    res.json({ ok: true, tally });
  } catch (err) { next(err); }
});

module.exports = router;
