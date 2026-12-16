/**
 * Tells a customer about a visit that was just booked, and keeps the record.
 * What the email says is in src/utils/notices.js.
 */
const { query } = require('../config/db');
const { sendEmail } = require('./email');
const N = require('./notices');

const WHY_FAILED = {
  not_configured: 'Email is not set up on this server.',
  resend_error: 'The email service turned it down.',
  exception: 'The email service could not be reached.',
};

/**
 * The office ticked "email them". Never throws: the booking is already
 * saved, and a failed email must not look like a failed booking. Returns
 * 'sent', 'failed', or why it could not be sent ('no_email', 'opted_out',
 * 'demo').
 */
async function sendBooked(orgId, jobId, userId = null) {
  try {
    const { rows } = await query(
      `SELECT j.id AS job_id, j.date, j.title, j.start_time::text AS start_time,
              c.id AS customer_id, c.first_name, c.last_name, c.business_name, c.email, c.notices_opt_out_at,
              o.name AS org_name, o.is_demo,
              s.company_name, s.phone AS company_phone, s.email AS company_email, s.job_label,
              s.notice_config->'booked' AS wording
       FROM jobs j
       JOIN customers c ON c.id = j.customer_id AND c.deleted_at IS NULL
       JOIN organizations o ON o.id = j.organization_id AND o.deleted_at IS NULL
       LEFT JOIN organization_settings s ON s.organization_id = o.id
       WHERE j.id = $1 AND j.organization_id = $2 AND j.deleted_at IS NULL
         AND j.type = 'single' AND j.date IS NOT NULL`,
      [jobId, orgId]
    );
    if (rows.length === 0) return 'failed';
    const r = rows[0];
    // Anyone can open the public demo and type any address into it.
    if (r.is_demo) return 'demo';
    const can = N.deliverability(r);
    if (can !== 'ok') return can;

    const company = { name: r.company_name || r.org_name, phone: r.company_phone || '', email: r.company_email || '' };
    // What this company calls a visit. "Job" is the office's word, not one to
    // use to a customer.
    const word = r.job_label && r.job_label !== 'Job' ? r.job_label.toLowerCase() : 'visit';
    const to = r.email.trim();
    const mail = N.renderNotice({
      template: N.bookedTemplate(word, company, r.wording), company, customer: r, visits: [r],
      stopUrl: N.stopUrl(process.env.APP_URL || 'https://fieldmgr.com', r.customer_id),
    });
    const result = await sendEmail({
      to, subject: mail.subject, html: mail.html, text: mail.text,
      replyTo: company.email || undefined, fromName: company.name,
    });
    const detail = result.sent ? null : [WHY_FAILED[result.reason] || 'It could not be sent.', result.error].filter(Boolean).join(' ');
    const saved = await query(
      `INSERT INTO customer_notices (organization_id, customer_id, kind, to_email, subject, visits, status, detail, sent_by)
       VALUES ($1, $2, 'booked', $3, $4, $5::jsonb, $6, $7, $8) RETURNING id`,
      [orgId, r.customer_id, to, mail.subject, JSON.stringify([{ job_id: r.job_id, date: r.date, title: r.title }]),
        result.sent ? 'sent' : 'failed', detail, userId]
    );
    if (result.sent) {
      await query(
        `INSERT INTO notice_visits (organization_id, job_id, visit_date, kind, notice_id)
         VALUES ($1, $2, $3, 'booked', $4) ON CONFLICT (job_id, visit_date, kind) DO NOTHING`,
        [orgId, r.job_id, r.date, saved.rows[0].id]
      );
    }
    return result.sent ? 'sent' : 'failed';
  } catch (err) {
    console.error('[notices] booking email failed:', err);
    return 'failed';
  }
}

module.exports = { sendBooked };
