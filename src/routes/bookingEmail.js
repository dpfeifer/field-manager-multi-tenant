/**
 * Settings, Booking email: the company's own wording for the email a customer
 * gets when a visit is booked. What was booked, the day and the time are
 * always written by the app, so no wording can leave them out.
 */
const express = require('express');
const { query } = require('../config/db');
const { requireRole } = require('../middleware/auth');
const N = require('../utils/notices');

const router = express.Router();
router.use(requireRole('admin'));

async function load(orgId) {
  const { rows } = await query(
    `SELECT o.name, s.company_name, s.phone, s.email, s.job_label, s.notice_config->'booked' AS wording,
            (SELECT j.title FROM jobs j WHERE j.organization_id = o.id AND j.deleted_at IS NULL
             ORDER BY j.created_at DESC LIMIT 1) AS last_title
     FROM organizations o
     LEFT JOIN organization_settings s ON s.organization_id = o.id
     WHERE o.id = $1 LIMIT 1`,
    [orgId]
  );
  const r = rows[0];
  const company = { name: r.company_name || r.name, phone: r.phone || '', email: r.email || '' };
  // As in noticeSender.js: "Job" is the office's word, not one for a customer.
  const word = r.job_label && r.job_label !== 'Job' ? r.job_label.toLowerCase() : 'visit';
  return { company, word, wording: r.wording, title: r.last_title || 'What you booked', standard: N.bookedTemplate(word, company) };
}

const parts = (t) => ({ subject: t.subject, intro: t.intro, outro: t.outro });
const describe = (c, wording) => ({
  wording: parts(N.bookedTemplate(c.word, c.company, wording)),
  standard: parts(c.standard),
  company_email: c.company.email,
});

router.get('/', async (req, res, next) => {
  try {
    const c = await load(req.organization.id);
    res.json(describe(c, c.wording));
  } catch (err) { next(err); }
});

router.put('/', async (req, res, next) => {
  try {
    const c = await load(req.organization.id);
    const { wording, errors } = N.normalizeBookedWording(req.body, c.standard);
    if (errors.length) return res.status(400).json({ error: errors[0] });
    await query(
      `INSERT INTO organization_settings (organization_id, notice_config)
       VALUES ($1, jsonb_build_object('booked', $2::jsonb))
       ON CONFLICT (organization_id)
       DO UPDATE SET notice_config = COALESCE(organization_settings.notice_config, '{}'::jsonb) || jsonb_build_object('booked', $2::jsonb),
                     updated_at = NOW()`,
      [req.organization.id, JSON.stringify(wording)]
    );
    res.json(describe(c, wording));
  } catch (err) { next(err); }
});

// The wording as typed, before it is saved, with a made-up customer. Nothing
// is sent.
router.post('/preview', async (req, res, next) => {
  try {
    const c = await load(req.organization.id);
    const { wording, errors } = N.normalizeBookedWording(req.body, c.standard);
    if (errors.length) return res.status(400).json({ error: errors[0] });
    const day = new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
    const mail = N.renderNotice({
      template: N.bookedTemplate(c.word, c.company, wording), company: c.company,
      customer: { first_name: 'Alex', last_name: 'Sample' },
      visits: [{ date: day, title: c.title, start_time: '14:00:00' }], stopUrl: '#',
    });
    res.json({ subject: mail.subject, html: mail.html });
  } catch (err) { next(err); }
});

module.exports = router;
