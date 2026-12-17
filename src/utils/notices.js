/**
 * Customer notices: the rules, with no database and no email in them.
 *
 * Advance notices go out in batches. The company chooses its send days, and
 * each one covers certain work days:
 *
 *     Sent on      Covers work on
 *     Friday       Monday, Tuesday
 *     Monday       Wednesday, Thursday
 *     Wednesday    Friday, Saturday
 *
 * Every work day belongs to exactly one send day, so no customer is missed
 * and none is told twice. A send day always means the NEXT occurrence of the
 * days it covers: Friday's batch is the coming Monday and Tuesday.
 *
 * Days of the week are numbers, 0 (Sunday) to 6 (Saturday). Dates are
 * 'YYYY-MM-DD' calendar dates in the company's own time zone, never instants.
 *
 * src/utils/noticeSender.js does the reading, sending and recording.
 */
const crypto = require('crypto');
const occ = require('../../public/shared/occurrences');

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MAX_BATCHES = 7;

/**
 * The standard wording, in the company's own word for a visit. It must hold
 * for every trade: nothing here may say where the work happens, since some
 * go to the customer and some have the customer come to them.
 */
function standardWording(word) {
  const w = word || 'visit';
  return {
    advance: {
      subject: `Your ${w} is coming up`,
      intro: 'Hi {{first_name}},\n\nHere is what we have scheduled for you:',
      outro: 'If that day does not work for you, reply to this email and we will sort it out.',
    },
    missed: {
      subject: `A change to your ${w}`,
      intro: `Hi {{first_name}},\n\nWe have had to move your ${w} to a new day.`,
      outro: 'Thank you for your patience. Reply to this email with any questions.',
    },
  };
}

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

/** Tidies each {{blank}}, and reports one nothing can fill in: a customer would see it as typed. */
function checkBlanks(text, errors) {
  return text.replace(/\{\{([^{}]*)\}\}/g, (all, name) => {
    const clean = name.trim().toLowerCase().replace(/\s+/g, '_');
    if (BLANKS.includes(clean)) return `{{${clean}}}`;
    errors.push(`${all} cannot be filled in. You can use ${BLANKS.map((b) => `{{${b}}}`).join(', ')}.`);
    return all;
  });
}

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
    if (s != null) s = checkBlanks(s.slice(0, BOOKED_MAX[k]), errors);
    wording[k] = s == null || s === standard[k] || (s === '' && k !== 'outro') ? null : s;
  });
  return { errors: [...new Set(errors)], wording };
}

const dowOf = (ymd) => occ.parseDate(ymd).getDay();
const addDaysYMD = (ymd, n) => occ.formatYMD(occ.addDays(occ.parseDate(ymd), n));
const clip = (v, max, fallback) => {
  const s = typeof v === 'string' ? v.replace(/\r\n/g, '\n').trim().slice(0, max) : '';
  return s || fallback;
};

/**
 * The settings, checked and filled in, and what is wrong with them. Nothing
 * with errors is saved: a schedule that tells one customer twice, or has a
 * row that covers nothing, is a mistake to fix, not a state to keep. `word`
 * is what the company calls a visit, for the parts left as standard.
 */
function normalizeNoticeConfig(input, word = 'visit') {
  const v = input && typeof input === 'object' ? input : {};
  const a = v.advance && typeof v.advance === 'object' ? v.advance : {};
  const m = v.missed && typeof v.missed === 'object' ? v.missed : {};
  const errors = [];
  const standard = standardWording(word);
  const wording = (from, kind) => ({
    subject: checkBlanks(clip(from.subject, 150, standard[kind].subject), errors),
    intro: checkBlanks(clip(from.intro, 2000, standard[kind].intro), errors),
    outro: checkBlanks(clip(from.outro, 2000, standard[kind].outro), errors),
  });

  const raw = Array.isArray(a.batches) ? a.batches : [];
  if (raw.length > MAX_BATCHES) errors.push(`There can be at most ${MAX_BATCHES} rows, one for each day of the week.`);
  const batches = raw.slice(0, MAX_BATCHES).map((b, i) => {
    const row = i + 1;
    const send_dow = Number(b && b.send_dow);
    const send_time = String((b && b.send_time) || '').trim().slice(0, 5);
    const covers = [...new Set((Array.isArray(b && b.covers) ? b.covers : [])
      .map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort((x, y) => x - y);
    if (!Number.isInteger(send_dow) || send_dow < 0 || send_dow > 6) errors.push(`Row ${row}: choose the day it is sent.`);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(send_time)) errors.push(`Row ${row}: choose the time it is sent.`);
    if (covers.length === 0) errors.push(`Row ${row}: tick at least one day it covers.`);
    return { send_dow, send_time, covers };
  });

  const owner = new Map();
  batches.forEach((b, i) => b.covers.forEach((d) => {
    if (owner.has(d)) errors.push(`${DAYS[d]} is covered by rows ${owner.get(d) + 1} and ${i + 1}. Each day can belong to one row only, or its customers would be told twice.`);
    else owner.set(d, i);
  }));

  const enabled = a.enabled === true;
  // When they were switched on, so a visit whose notice was due before that
  // is not described as a mistake. Set by the route, only carried here.
  const enabled_at = enabled && typeof a.enabled_at === 'string' && !Number.isNaN(Date.parse(a.enabled_at))
    ? new Date(a.enabled_at).toISOString() : null;
  if (enabled && batches.length === 0) errors.push('Add at least one row before switching advance notices on.');

  // A visit on a route is "around 8:00 AM". An appointment, a lesson or a
  // haircut is at the time it was booked for, as the booking email said.
  const exact = word !== 'visit';
  const config = {
    advance: { enabled, enabled_at, batches, ...wording(a, 'advance'), exact },
    missed: { ...wording(m, 'missed'), exact },
  };
  return { errors: [...new Set(errors)], config };
}

/**
 * The settings as they are stored. A part left as the standard wording is
 * stored as null, so it keeps following the company's word for a visit.
 */
function storedNoticeConfig(config, word) {
  const standard = standardWording(word);
  const strip = (kind) => {
    const { exact, ...out } = config[kind];
    ['subject', 'intro', 'outro'].forEach((k) => { if (out[k] === standard[kind][k]) out[k] = null; });
    return out;
  };
  return { advance: strip('advance'), missed: strip('missed') };
}

/** Days of the week no row covers: customers with work then are not told. */
function uncoveredDays(batches) {
  const covered = new Set((batches || []).flatMap((b) => b.covers));
  return [0, 1, 2, 3, 4, 5, 6].filter((d) => !covered.has(d));
}

/** How many days after its send day a covered day falls: 1 to 7, never 0. */
const daysAhead = (sendDow, workDow) => ((workDow - sendDow + 7) % 7) || 7;

/** The work dates one batch announces when it goes out on `sendDate`. */
function coveredDates(batch, sendDate) {
  return batch.covers.map((d) => addDaysYMD(sendDate, daysAhead(batch.send_dow, d))).sort();
}

/** Names one run of one batch, so it can only ever go out once. */
function batchKey(sendDate, batch) {
  return `advance:${sendDate}:${batch.covers.join('')}`;
}

/** The company's own clock: its date, its time of day, its day of the week. */
function localNow(timezone, at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(at).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, time: `${parts.hour}:${parts.minute}`, dow: dowOf(date) };
}

/**
 * Batches whose moment has arrived today. Whether each has run is the
 * caller's to check. `since` is the company's clock when notices were
 * switched on: a batch already due by then does not go out the minute
 * someone ticks the box. Its visits are listed under "not told yet".
 */
function dueBatches(config, now, since = null) {
  const adv = config && config.advance;
  if (!adv || !adv.enabled) return [];
  return adv.batches
    .filter((b) => b.send_dow === now.dow && b.send_time <= now.time)
    .filter((b) => !since || since.date !== now.date || b.send_time > since.time)
    .map((b) => ({ batch: b, sendDate: now.date, key: batchKey(now.date, b), dates: coveredDates(b, now.date) }));
}

/** Each batch's next time out, soonest first. One later today counts; one already due today is next week's. */
function upcomingBatches(config, now) {
  const adv = config && config.advance;
  if (!adv) return [];
  return adv.batches.map((b) => {
    let k = (b.send_dow - now.dow + 7) % 7;
    if (k === 0 && b.send_time <= now.time) k = 7;
    const sendDate = addDaysYMD(now.date, k);
    return { batch: b, sendDate, sendTime: b.send_time, key: batchKey(sendDate, b), dates: coveredDates(b, sendDate) };
  }).sort((x, y) => (x.sendDate + x.sendTime).localeCompare(y.sendDate + y.sendTime));
}

/**
 * For one work date: which batch announces it, when that batch goes out, and
 * whether that moment has passed. Null when no row covers that day.
 */
function announcedBy(config, workDate, now) {
  const adv = config && config.advance;
  if (!adv) return null;
  const dow = dowOf(workDate);
  const batch = adv.batches.find((b) => b.covers.includes(dow));
  if (!batch) return null;
  const sendDate = addDaysYMD(workDate, -daysAhead(batch.send_dow, dow));
  const passed = sendDate < now.date || (sendDate === now.date && batch.send_time <= now.time);
  return { batch, sendDate, passed, key: batchKey(sendDate, batch) };
}

/**
 * The dates, from today through the next week, whose notice should already
 * have gone out. A visit on one of them that nobody was told about is "not
 * told yet": it was added or moved after its batch, or its email failed.
 */
function untoldWindow(config, now) {
  const out = [];
  for (let i = 0; i <= 7; i++) {
    const date = addDaysYMD(now.date, i);
    const by = announcedBy(config, date, now);
    if (by && by.passed) out.push(date);
  }
  return out;
}

/** Every visit that falls on one of `dates` and is not already done, soonest first. */
function visitsOn(jobs, dates) {
  if (!dates || dates.length === 0) return [];
  const sorted = [...dates].sort();
  const wanted = new Set(sorted);
  const out = [];
  for (const job of jobs) {
    for (const o of occ.jobOccurrencesInRange(job, sorted[0], sorted[sorted.length - 1])) {
      if (!wanted.has(o.date) || o.completed) continue;
      out.push({
        job_id: job.id, customer_id: job.customer_id, date: o.date,
        title: job.title, start_time: job.start_time || null,
      });
    }
  }
  return out.sort((x, y) => (x.date + (x.start_time || '99') + x.title).localeCompare(y.date + (y.start_time || '99') + y.title));
}

/**
 * Moving one visit that did not get done to another day. Returns what to
 * change on the job, or why it cannot be moved. Nothing is written here.
 *
 * A repeating job keeps its moves keyed by the visit's ORIGINAL day, so a
 * visit moved once and then missed again is still one visit, moved further,
 * and moving it back to where it started simply forgets the move.
 */
function moveVisit(job, date, newDate) {
  if (date === newDate) return { ok: false, why: 'It is already on that day.' };
  if (job.type === 'single') {
    if (job.status === 'waiting' || job.date !== date) return { ok: false, why: 'It is no longer on that day.' };
    if (job.status === 'completed') return { ok: false, why: 'It is already marked complete.' };
    return { ok: true, patch: { date: newDate } };
  }
  const [from, to] = date < newDate ? [date, newDate] : [newDate, date];
  const visits = occ.jobOccurrencesInRange(job, from, to);
  const here = visits.find((o) => o.date === date);
  if (!here) return { ok: false, why: 'It is no longer on that day.' };
  if (here.completed) return { ok: false, why: 'It is already marked complete.' };
  // Two visits of one job on one day would silently become one.
  if (visits.some((o) => o.date === newDate)) return { ok: false, why: 'It already has a visit on the new day.' };
  const original = here.rescheduledFrom || date;
  const moves = { ...(job.rescheduled_dates && typeof job.rescheduled_dates === 'object' ? job.rescheduled_dates : {}) };
  if (newDate === original) delete moves[original];
  else moves[original] = newDate;
  return { ok: true, patch: { rescheduled_dates: moves } };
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
 * notice. `exact`: the time that was booked, and not "around" it.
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

module.exports = {
  DAYS, standardWording, bookedTemplate, normalizeBookedWording,
  normalizeNoticeConfig, storedNoticeConfig, uncoveredDays, coveredDates, batchKey, localNow,
  dueBatches, upcomingBatches, announcedBy, untoldWindow, visitsOn, moveVisit, deliverability,
  renderNotice, longDate, clockTime, stopSig, stopUrl, addDaysYMD, dowOf,
};
