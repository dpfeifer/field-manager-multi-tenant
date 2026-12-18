const express = require('express');
const { query } = require('../config/db');
const { requireRole } = require('../middleware/auth');
const { cloudinarySignature } = require('../utils/cloudinary');
const { normalizeLandingPageConfig } = require('../utils/landing');
const { normalizeServices } = require('../utils/services');
const { validateSlug } = require('../utils/slug');
const { DEFAULT_TIMEZONE, isValidTimezone } = require('../utils/timezone');
const { withTransaction } = require('../config/db');
const { sendEmail } = require('../utils/email');
const { referralCreditTemplate } = require('../utils/emailTemplates');

const router = express.Router();

router.use('/booking-email', require('./bookingEmail'));

// Cloudinary signed-upload signature for org admins (logo uploads etc.).
router.post('/upload-signature', requireRole('admin'), (req, res) => {
  const sig = cloudinarySignature();
  if (!sig) return res.status(503).json({ error: 'Image uploads are not configured' });
  res.json(sig);
});

const FIELDS = [
  'company_name', 'logo_url', 'address', 'phone', 'email',
  'venmo_handle', 'payment_link_url', 'resend_from_email', 'cloudinary_folder',
  'customer_label', 'customer_label_plural', 'job_label', 'job_label_plural',
  'about', 'tagline', 'sms_templates', 'dashboard_widgets', 'services',
  'auto_invoice_schedule', 'auto_invoice_day_of_month', 'auto_invoice_day_of_week',
  'auto_append_to_draft',
  'booking_form_config',
  'referral_percent', 'referral_cap_jobs', 'referral_email_enabled', 'referral_invoice_note',
];

const SELECT = `
  SELECT company_name, logo_url, address, phone, email,
         venmo_handle, payment_link_url, resend_from_email, cloudinary_folder,
         customer_label, customer_label_plural, job_label, job_label_plural,
         about, tagline, sms_templates, dashboard_widgets, services,
         auto_invoice_schedule, auto_invoice_day_of_month,
         auto_invoice_day_of_week, auto_invoice_last_run_at,
         auto_append_to_draft,
         booking_form_config, landing_page_config,
         referral_percent, referral_cap_jobs, referral_email_enabled, referral_invoice_note,
         updated_at
  FROM organization_settings WHERE organization_id = $1 LIMIT 1
`;

function emptyDefaults() {
  return FIELDS.reduce((acc, f) => ({ ...acc, [f]: null }), { updated_at: null });
}

router.get('/', async (req, res, next) => {
  try {
    const { rows } = await query(SELECT, [req.organization.id]);
    const out = rows[0] || emptyDefaults();
    // Landing-page feature entitlement lives on the org (system-admin set).
    const org = await query(
      'SELECT landing_enabled, name, slug, timezone FROM organizations WHERE id = $1',
      [req.organization.id]
    );
    out.landing_enabled = !!(org.rows[0] && org.rows[0].landing_enabled);
    out.organization_name = org.rows[0] ? org.rows[0].name : '';
    out.organization_slug = org.rows[0] ? org.rows[0].slug : '';
    out.organization_timezone = (org.rows[0] && org.rows[0].timezone) || DEFAULT_TIMEZONE;
    // A team member is sent the services by name, without the usual prices.
    if (req.user && req.user.role === 'employee' && Array.isArray(out.services)) {
      out.services = out.services.map((s) => ({ ...s, price: null }));
    }
    res.json(out);
  } catch (err) {
    next(err);
  }
});

// Tenant self-serve landing-page editor — only when the org has been granted
// the feature (landing_enabled). Shares the config validation with the staff
// editor; org admins only.
router.put('/landing', requireRole('admin'), async (req, res, next) => {
  try {
    const org = await query(
      'SELECT landing_enabled FROM organizations WHERE id = $1',
      [req.organization.id]
    );
    if (!org.rows[0] || !org.rows[0].landing_enabled) {
      return res.status(403).json({ error: 'The landing-page feature is not enabled for your account.' });
    }
    const cfg = normalizeLandingPageConfig(req.body);
    await query(
      `INSERT INTO organization_settings (organization_id, landing_page_config)
       VALUES ($1, $2::jsonb)
       ON CONFLICT (organization_id)
       DO UPDATE SET landing_page_config = $2::jsonb, updated_at = NOW()`,
      [req.organization.id, JSON.stringify(cfg)]
    );
    res.json({ ok: true, landing_page_config: cfg });
  } catch (err) { next(err); }
});

// Org identity: the account name, the slug that forms every public URL
// (/book/<slug>, /o/<slug>, and the landing page at /<slug>), and the time
// zone the business operates in. Admin only.
//
// Changing the slug breaks previously shared links and printed QR codes, and
// invalidates the caller's own session — the client resolves the org by slug
// on every request — so the response returns the new slug for the client to
// store before its next call.
router.put('/organization', requireRole('admin'), async (req, res, next) => {
  const body = req.body || {};
  const name = typeof body.name === 'string' ? body.name.trim() : undefined;
  const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : undefined;
  const timezone = typeof body.timezone === 'string' ? body.timezone.trim() : undefined;

  if (name !== undefined && !name) return res.status(400).json({ error: 'Name cannot be empty' });
  if (slug !== undefined) {
    const slugErr = validateSlug(slug);
    if (slugErr) return res.status(400).json({ error: slugErr });
  }
  if (timezone !== undefined && !isValidTimezone(timezone)) {
    return res.status(400).json({ error: 'Pick a valid time zone' });
  }
  if (name === undefined && slug === undefined && timezone === undefined) {
    return res.status(400).json({ error: 'Nothing to update' });
  }

  try {
    const result = await withTransaction(async (client) => {
      if (slug !== undefined) {
        const { rowCount: taken } = await client.query(
          'SELECT 1 FROM organizations WHERE slug = $1 AND id <> $2',
          [slug, req.organization.id]
        );
        if (taken) throw Object.assign(new Error('That address is already taken'), { status: 409 });
      }
      await client.query(
        `UPDATE organizations
            SET name = COALESCE($2, name),
                slug = COALESCE($3, slug),
                timezone = COALESCE($4, timezone),
                updated_at = NOW()
          WHERE id = $1`,
        [req.organization.id, name ?? null, slug ?? null, timezone ?? null]
      );
      const { rows } = await client.query(
        'SELECT id, name, slug, timezone FROM organizations WHERE id = $1',
        [req.organization.id]
      );
      return rows[0];
    });
    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

const TERMINOLOGY_FIELDS = new Set([
  'customer_label', 'customer_label_plural', 'job_label', 'job_label_plural',
]);

// Normalize a user-typed terminology label: trim, and if the value is
// entirely uppercase letters (e.g. 'CLIENTS') down-case all but the first
// letter so the nav doesn't read as shouting. Otherwise leave the user's
// casing alone so 'eBook' or 'pet-sitter' survive unchanged.
const VALID_WIDGET_IDS = new Set([
  'greeting', 'team_notes', 'stats', 'today', 'tomorrow', 'overdue', 'outstanding',
  'pending_requests', 'quick_actions', 'top_customers',
]);
function normalizeDashboardWidgets(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const w of value) {
    if (!w || typeof w !== 'object' || !VALID_WIDGET_IDS.has(w.id) || seen.has(w.id)) continue;
    seen.add(w.id);
    out.push({ id: w.id, enabled: !!w.enabled });
  }
  // Append any valid IDs the client omitted (disabled by default) so saving a
  // subset doesn't strand widgets out of reach.
  for (const id of VALID_WIDGET_IDS) {
    if (!seen.has(id)) out.push({ id, enabled: false });
  }
  return out;
}

function normalizeBookingFormConfig(value) {
  const v = (value && typeof value === 'object') ? value : {};
  const mode = ['none', 'one', 'three'].includes(v.preferred_dates_mode) ? v.preferred_dates_mode : 'one';
  return {
    show_phone: v.show_phone !== false,
    show_address: v.show_address !== false,
    show_notes: v.show_notes !== false,
    show_referred_by: v.show_referred_by === true,
    preferred_dates_mode: mode,
    title: typeof v.title === 'string' ? v.title.slice(0, 120) : '',
    subtitle: typeof v.subtitle === 'string' ? v.subtitle.slice(0, 280) : '',
    service_placeholder: typeof v.service_placeholder === 'string' ? v.service_placeholder.slice(0, 200) : '',
    notes_placeholder: typeof v.notes_placeholder === 'string' ? v.notes_placeholder.slice(0, 200) : '',
  };
}

function normalizeSmsTemplates(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((t) => t && typeof t === 'object')
    .map((t) => ({
      id: typeof t.id === 'string' && t.id.length <= 32 ? t.id : 'tpl_' + Math.random().toString(36).slice(2, 9),
      label: typeof t.label === 'string' ? t.label.trim().slice(0, 80) : '',
      message: typeof t.message === 'string' ? t.message.trim().slice(0, 1000) : '',
    }))
    .filter((t) => t.label && t.message)
    .slice(0, 24);
}

function normalizeLabel(v) {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  if (!trimmed) return null;
  if (trimmed === trimmed.toUpperCase() && trimmed !== trimmed.toLowerCase()) {
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
  }
  return trimmed;
}

// The referral thank-you, with made-up names and the org's own reward rate,
// sent to whoever pressed the button — so an owner can see what their
// customers get without staging a referral to find out.
router.post('/referrals/sample-email', requireRole('admin'), async (req, res, next) => {
  try {
    const { rows } = await query(
      `SELECT u.email, u.name, o.name AS organization_name,
              s.company_name, s.email AS company_email, s.phone AS company_phone,
              COALESCE(s.referral_percent, 10) AS referral_percent
       FROM users u
       JOIN organizations o ON o.id = u.organization_id
       LEFT JOIN organization_settings s ON s.organization_id = o.id
       WHERE u.id = $1 AND o.id = $2 LIMIT 1`,
      [req.user.sub, req.organization.id]
    );
    const r = rows[0];
    if (!r || !r.email) return res.status(400).json({ error: 'Your account has no email address' });
    const amount = Math.round(60 * parseFloat(r.referral_percent)) / 100; // a $60 job
    const tpl = referralCreditTemplate({
      companyName: r.company_name || r.organization_name,
      companyEmail: r.company_email, companyPhone: r.company_phone,
      recipientName: (r.name || '').split(' ')[0] || 'there',
      referredName: 'Jordan',
      amount, balance: amount * 3,
    });
    const result = await sendEmail({
      to: r.email, subject: `[Sample] ${tpl.subject}`, html: tpl.html, text: tpl.text,
      replyTo: r.company_email || undefined,
    });
    if (result.reason === 'demo') return res.status(403).json({ error: result.error, code: 'demo' });
    if (!result.sent) {
      return res.status(502).json({
        error: result.reason === 'not_configured' ? 'Email is not set up on this server' : 'The email could not be sent. Try again in a minute.',
      });
    }
    res.json({ ok: true, to: r.email });
  } catch (err) { next(err); }
});

router.put('/', requireRole('admin'), async (req, res, next) => {
  const body = req.body || {};
  const setClauses = [];
  const values = [req.organization.id];

  FIELDS.forEach((f) => {
    if (Object.prototype.hasOwnProperty.call(body, f)) {
      let v = body[f] === '' ? null : body[f];
      if (TERMINOLOGY_FIELDS.has(f)) v = normalizeLabel(v);
      // One line, and the invoice header is the tightest place it prints.
      if (f === 'tagline') v = typeof v === 'string' ? (v.trim().slice(0, 80) || null) : null;
      // A share of the job, so 0–100; two decimals is what the column holds.
      if (f === 'referral_percent') {
        const n = parseFloat(v);
        v = Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n * 100) / 100)) : 10;
      }
      // Visits per referred customer that pay out. Empty lifts the cap.
      if (f === 'referral_cap_jobs') {
        const n = parseInt(v, 10);
        v = Number.isInteger(n) && n > 0 ? Math.min(n, 100000) : null;
      }
      if (f === 'referral_email_enabled') v = v !== false;
      if (f === 'referral_invoice_note') v = v !== false;
      if (f === 'sms_templates') v = JSON.stringify(normalizeSmsTemplates(v));
      if (f === 'services') v = JSON.stringify(normalizeServices(v));
      if (f === 'dashboard_widgets') v = JSON.stringify(normalizeDashboardWidgets(v));
      if (f === 'booking_form_config') v = JSON.stringify(normalizeBookingFormConfig(v));
      values.push(v);
      setClauses.push(`${f} = $${values.length}`);
    }
  });

  try {
    await query(
      'INSERT INTO organization_settings (organization_id) VALUES ($1) ON CONFLICT (organization_id) DO NOTHING',
      [req.organization.id]
    );

    if (setClauses.length > 0) {
      await query(
        `UPDATE organization_settings SET ${setClauses.join(', ')}, updated_at = NOW()
         WHERE organization_id = $1`,
        values
      );
    }

    const { rows } = await query(SELECT, [req.organization.id]);
    res.json(rows[0]);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
