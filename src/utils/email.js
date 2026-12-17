const { AsyncLocalStorage } = require('node:async_hooks');
const { Resend } = require('resend');

let cachedClient = null;
function client() {
  if (!process.env.RESEND_API_KEY) return null;
  if (!cachedClient) cachedClient = new Resend(process.env.RESEND_API_KEY);
  return cachedClient;
}

// Mail to a company's own customers carries the company's name over the
// product's address: from "Corner Chair Barbers", not from software the
// customer has never heard of.
function fromHeader(from, name) {
  const clean = String(name || '').replace(/[\r\n"<>\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!clean || !from) return from;
  const m = /<([^<>]+)>\s*$/.exec(from);
  return `"${clean}" <${m ? m[1] : from.trim()}>`;
}

// The email service takes a few emails a second from the whole product, so a
// long run of them can be turned away for being too quick. That is a reason
// to wait a moment, not a failure.
const RETRY_WAITS = [1000, 2000, 4000];
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function sendPatiently(c, message) {
  for (let i = 0; ; i++) {
    // eslint-disable-next-line no-await-in-loop
    const result = await c.emails.send(message);
    if (!result.error || result.error.name !== 'rate_limit_exceeded' || i >= RETRY_WAITS.length) return result;
    // eslint-disable-next-line no-await-in-loop
    await pause(RETRY_WAITS[i]);
  }
}

// Anyone can open the public demo and type any address into it. So everything
// done inside a demo account runs in here (see middleware/organization), and
// whatever it tries to email goes nowhere. One place, so that the next screen
// that sends something is covered without having to remember to.
const demo = new AsyncLocalStorage();
const inDemo = (fn) => demo.run(true, fn);
const DEMO_SENDS_NOTHING = 'This is the demo, so nothing is emailed.';

// toUs: for our own inbox, as from the contact form. Those go out even so.
async function sendEmail({ to, subject, html, text, replyTo, fromName, toUs = false }) {
  if (demo.getStore() && !toUs) return { sent: false, reason: 'demo', error: DEMO_SENDS_NOTHING };
  const from = fromHeader(process.env.EMAIL_FROM || '"Field Manager" <hello@fieldmgr.com>', fromName);
  const c = client();
  if (!c) {
    console.warn('sendEmail skipped: RESEND_API_KEY is not set');
    return { sent: false, reason: 'not_configured' };
  }
  try {
    const result = await sendPatiently(c, {
      from,
      to,
      subject,
      html,
      text,
      replyTo,
    });
    if (result.error) {
      console.error('Resend error:', result.error);
      if (/quota_exceeded$/.test(result.error.name || '')) return { sent: false, reason: 'quota' };
      return { sent: false, reason: 'resend_error', error: result.error.message || String(result.error) };
    }
    return { sent: true, id: result.data && result.data.id };
  } catch (err) {
    console.error('sendEmail threw:', err);
    return { sent: false, reason: 'exception', error: err.message };
  }
}

module.exports = { sendEmail, fromHeader, inDemo, DEMO_SENDS_NOTHING };
