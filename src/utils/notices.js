/**
 * The email a customer is sent when a visit is booked: what it says, and who
 * may be sent it. No database and no sending in here; that is
 * src/utils/noticeSender.js.
 */
const crypto = require('crypto');

/**
 * The email sent when a visit is booked, if the office ticks the box. `word`
 * is what the company calls a visit. It only invites an answer the company
 * can receive: a reply when it has an email, a call when it has a phone.
 * `own` is the company's own wording, part by part: null is the standard one.
 */
function bookedTemplate(word, company = {}, own = null) {
  const email = String(company.email || '').trim();
  const phone = String(company.phone || '').trim();
  const standard = {
    subject: `Your ${word || 'visit'} is booked`,
    intro: `Hi {{first_name}},\n\nYour ${word || 'visit'} is booked:`,
    outro: email ? 'If you need to change it, reply to this email.' : phone ? `If you need to change it, call ${phone}.` : '',
    exact: true,
  };
  const o = own && typeof own === 'object' ? own : {};
  BOOKED_PARTS.forEach((k) => { if (typeof o[k] === 'string') standard[k] = o[k]; });
  return standard;
}

const BOOKED_PARTS = ['subject', 'intro', 'outro'];
const BOOKED_MAX = { subject: 150, intro: 1000, outro: 1000 };
const BLANKS = ['first_name', 'customer_name', 'company_name'];

/**
 * The company's own wording for the booking email, as it will be stored, and
 * what is wrong with it. A part left as the standard wording is stored as
 * null, so it keeps following the company's word for a visit and its contact
 * details. The subject and opening cannot be empty, so an empty one goes back
 * to standard; an empty closing means no closing.
 */
function normalizeBookedWording(input, standard) {
  const v = input && typeof input === 'object' ? input : {};
  const errors = [];
  const wording = {};
  BOOKED_PARTS.forEach((k) => {
    let s = typeof v[k] === 'string' ? v[k].replace(/\r\n/g, '\n').trim() : null;
    if (s != null && k === 'subject') s = s.replace(/\s+/g, ' ');
    if (s != null) {
      s = s.slice(0, BOOKED_MAX[k]).replace(/\{\{([^{}]*)\}\}/g, (all, name) => {
        const clean = name.trim().toLowerCase().replace(/\s+/g, '_');
        if (BLANKS.includes(clean)) return `{{${clean}}}`;
        errors.push(`${all} cannot be filled in. You can use ${BLANKS.map((b) => `{{${b}}}`).join(', ')}.`);
        return all;
      });
    }
    wording[k] = s == null || s === standard[k] || (s === '' && k !== 'outro') ? null : s;
  });
  return { errors: [...new Set(errors)], wording };
}

/** Whether a customer can be emailed a notice, and if not, why. */
function deliverability(customer) {
  if (!customer || !String(customer.email || '').trim()) return 'no_email';
  if (customer.notices_opt_out_at) return 'opted_out';
  return 'ok';
}

/* ── the email ─────────────────────────────────────────────── */

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 'Monday, December 14' */
function longDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' })
    .format(new Date(Date.UTC(y, m - 1, d)));
}

/** '08:00:00' -> '8:00 AM' */
function clockTime(t) {
  const m = /^(\d{2}):(\d{2})/.exec(String(t || ''));
  if (!m) return '';
  const h = Number(m[1]);
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
}

const fill = (text, vars) => Object.entries(vars).reduce(
  (s, [k, v]) => s.split(`{{${k}}}`).join(v == null ? '' : String(v)), String(text || '')
);

/**
 * One line per visit. `was` is the day it was moved from, for a missed-work
 * notice. `exact`: a booking says the time that was booked, not "around" it.
 */
function visitLine(v, exact = false) {
  const time = !v.start_time ? '' : exact ? ` at ${clockTime(v.start_time)}` : ` (around ${clockTime(v.start_time)})`;
  if (v.was) return { day: longDate(v.date), rest: `${v.title}${time}. This was ${longDate(v.was)}.` };
  return { day: longDate(v.date), rest: `${v.title}${time}` };
}

/**
 * The notice as it is sent: a subject, an HTML body and a plain-text one.
 * `template` is { subject, intro, outro } from the company's settings. The
 * list of visits between the two is written here, so a notice can never go
 * out without saying which day.
 */
function renderNotice({ template, company, customer, visits, reason, stopUrl }) {
  const firstName = String(customer.first_name || '').trim() || String(customer.business_name || '').trim() || 'there';
  const fullName = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim() || customer.business_name || '';
  const vars = { first_name: firstName, customer_name: fullName, company_name: company.name };
  const subject = fill(template.subject, vars);
  const intro = fill(template.intro, vars);
  const outro = fill(template.outro, vars);
  const lines = visits.map((v) => visitLine(v, template.exact === true));
  const paras = (t) => t.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const contact = [company.name, company.phone, company.email].filter(Boolean);

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8" /><title>${esc(subject)}</title></head>
<body style="margin:0; padding:0; background:#faf8f4; font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif; color:#2d2a26;">
  <div style="max-width:600px; margin:40px auto; background:#ffffff; border-radius:12px; padding:40px; box-shadow:0 4px 14px rgba(45,42,38,0.06);">
    ${paras(intro).map((p) => `<p style="margin:0 0 14px; font-size:15px; line-height:1.55;">${esc(p).replace(/\n/g, '<br>')}</p>`).join('\n    ')}
    ${reason ? `<p style="margin:0 0 14px; font-size:15px; line-height:1.55;">${esc(reason).replace(/\n/g, '<br>')}</p>` : ''}
    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%; margin:6px 0 20px; border-top:1px solid #ece6d8;">
      ${lines.map((l) => `<tr><td style="padding:12px 0; border-bottom:1px solid #ece6d8; font-size:15px; line-height:1.45;"><strong>${esc(l.day)}</strong><br><span style="color:#6d6a64;">${esc(l.rest)}</span></td></tr>`).join('\n      ')}
    </table>
    ${paras(outro).map((p) => `<p style="margin:0 0 14px; font-size:15px; line-height:1.55;">${esc(p).replace(/\n/g, '<br>')}</p>`).join('\n    ')}
  </div>
  <div style="max-width:600px; margin:24px auto; text-align:center; color:#6d6a64; font-size:12px; line-height:1.6;">
    ${esc(contact.join(' · '))}<br>
    <a href="${esc(stopUrl)}" style="color:#6d6a64;">Stop these notices</a>
  </div>
</body></html>`;

  const text = [
    intro,
    reason || null,
    lines.map((l) => `${l.day}: ${l.rest}`).join('\n'),
    outro,
    contact.join(' · '),
    `Stop these notices: ${stopUrl}`,
  ].filter(Boolean).join('\n\n');

  return { subject, html, text };
}

/** Signs the "stop these notices" link, so only someone holding the email can use it. */
function stopSig(customerId) {
  return crypto.createHmac('sha256', process.env.JWT_SECRET || 'dev')
    .update(`notices-stop:${customerId}`).digest('hex').slice(0, 32);
}
function stopUrl(appUrl, customerId) {
  return `${String(appUrl).replace(/\/+$/, '')}/api/public/notices/stop?c=${customerId}&sig=${stopSig(customerId)}`;
}

module.exports = { bookedTemplate, normalizeBookedWording, deliverability, renderNotice, stopSig, stopUrl };
