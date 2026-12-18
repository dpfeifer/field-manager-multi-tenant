/*
 * Emailing invoices: how many may go in a day on the shared product, what the
 * email says is owed, and that the demo emails nobody.
 *
 *   npm test
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { shares, noticesLeftOf, invoicesLeftOf } = require('../src/utils/emailAllowance');
const { sendEmail, inDemo } = require('../src/utils/email');
const { invoiceTemplate } = require('../src/utils/emailTemplates');

test('the day is shared out, and a plan without a limit has none', () => {
  assert.deepEqual(shares('', false), { notices: 70, company: 25, together: 85 });
  assert.deepEqual(shares('200', false), { notices: 140, company: 50, together: 170 });
  assert.deepEqual(shares('nonsense', false), { notices: 70, company: 25, together: 85 });
  assert.equal(shares('0', false), null);
});

test('no company uses most of the day, and all of them together leave some of it', () => {
  const s = shares('', false);
  assert.equal(invoicesLeftOf(s, { notices: 0, invoices: 0, mine: 0 }), 25);
  assert.equal(invoicesLeftOf(s, { notices: 0, invoices: 40, mine: 24 }), 1);
  assert.equal(invoicesLeftOf(s, { notices: 0, invoices: 40, mine: 30 }), 0, 'never below none');
  assert.equal(invoicesLeftOf(s, { notices: 60, invoices: 20, mine: 0 }), 5);
  assert.equal(noticesLeftOf(s, { notices: 69, invoices: 0 }), 1);
  assert.equal(noticesLeftOf(s, { notices: 50, invoices: 35 }), 0);
});

const mail = (over = {}, more = {}) => invoiceTemplate({
  invoice: {
    id: 'inv-1', invoice_number: 1042, status: 'sent', customer_first_name: 'Pat',
    line_items: [{ description: 'Mowing', quantity: 1, amount: 150 }], ...over,
  },
  org: { name: 'Northside Yard Care' }, settings: { venmo_handle: 'northside' }, total: 150, subtotal: 150, discount: 0, tax: 0, ...more,
});

test('an invoice with nothing taken off reads as it always has', () => {
  const m = mail();
  assert.equal(m.subject, 'Invoice #1042 from Northside Yard Care — $150.00');
  assert.match(m.html, /Total: \$150\.00/);
  assert.doesNotMatch(m.html + m.text, /Balance due|Credit applied|Paid by card/);
});

test('credit and card payments are shown, and the balance is what is asked for', () => {
  const m = mail({ credit_applied: '40.00', amount_paid: '60.00' });
  assert.match(m.subject, /\$50\.00 due$/);
  for (const part of [m.html, m.text]) {
    assert.match(part, /Total: \$150\.00/);
    assert.match(part, /Credit applied: .?\$40\.00/);
    assert.match(part, /Paid by card: .?\$60\.00/);
    assert.match(part, /Balance due: \$50\.00/);
    assert.match(part, /Venmo/);
  }
});

test('nothing left to pay: no request for money; a paid invoice shows its total', () => {
  assert.doesNotMatch(mail({ credit_applied: '150.00' }).html, /Venmo/);
  const paid = mail({ status: 'paid', credit_applied: '40.00' });
  assert.match(paid.subject, /— \$150\.00$/);
  assert.doesNotMatch(paid.html, /Balance due|Venmo/);
});

test('nothing done inside the demo is emailed, except to us', async () => {
  const to = { to: 'someone@example.com', subject: 's', html: 'h', text: 't' };
  const later = () => new Promise((ok) => { setTimeout(ok, 5); });
  await inDemo(async () => {
    await later();
    assert.equal((await sendEmail(to)).reason, 'demo');
  });
  // No email service is set up here, which is as far as either of these gets.
  const key = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  assert.notEqual((await sendEmail(to)).reason, 'demo');
  assert.notEqual((await inDemo(() => sendEmail({ ...to, toUs: true }))).reason, 'demo');
  if (key !== undefined) process.env.RESEND_API_KEY = key;
});

test('the email lists each visit by its services, as the invoice does', () => {
  const visit = (title, date) => ({ job_id: 'j', date, title });
  const m = mail({ line_items: [
    { service: 'Lawn mowing', description: 'Mow, trim & edge', quantity: 1, rate: 55, amount: 55, source: visit('Lawn mowing', '2026-12-11') },
    { service: 'Bed clean out', description: 'Front beds', quantity: 1, rate: 300, amount: 300, source: visit('Fall clean up', '2026-12-18') },
    { service: 'Mulch installation', description: '', quantity: 3, rate: 110, amount: 330, source: visit('Fall clean up', '2026-12-18') },
    { description: 'Delivery', quantity: 1, rate: 20, amount: 20 },
  ] });
  assert.match(m.html, /Fall clean up · Fri, Dec 18/, 'a visit of several lines has a heading');
  assert.equal((m.html.match(/Fall clean up/g) || []).length, 1);
  assert.match(m.html, /<strong[^>]*>Bed clean out<\/strong><span[^>]*>Front beds<\/span>/);
  assert.match(m.html, /Lawn mowing · Fri, Dec 11/, 'and so, beside it, does a visit of one line');
  assert.match(m.html, /<strong[^>]*>Lawn mowing<\/strong><span[^>]*>Mow, trim &amp; edge<\/span>/);

  const month = mail({ line_items: [
    { service: 'Lawn mowing', description: '', quantity: 1, rate: 55, amount: 55, source: visit('Lawn mowing', '2026-12-04') },
    { service: 'Lawn mowing', description: 'Mow, trim & edge', quantity: 1, rate: 55, amount: 55, source: visit('Lawn mowing', '2026-12-11') },
  ] });
  assert.doesNotMatch(month.html, /Lawn mowing · /, 'a month of one-line visits has no headings');
  assert.match(month.html, /<strong[^>]*>Lawn mowing<\/strong><span[^>]*>Fri, Dec 4<\/span>/, 'each line says its day');
  assert.match(month.html, /<span[^>]*>Fri, Dec 11 · Mow, trim &amp; edge<\/span>/);
  assert.match(m.html, />Delivery<\/td>/, 'a line from before services reads as it did');
});

test('a quote\'s email lists its lines the same way, old lines and new', () => {
  const { quoteTemplate } = require('../src/utils/emailTemplates');
  const m = quoteTemplate({
    quote: { id: 'q-1', description: 'Fall clean up', line_items: [
      { service: 'Bed clean out', description: 'Front & side beds', quantity: 1, rate: 300, amount: 300 },
      { description: 'Mulch', quantity: 3, rate: 110.5, amount: 331.5 },
      { description: 'Patio', detail: 'pavers', quantity: 1, rate: 900, amount: 900 },
    ] },
    org: { name: 'Northside Yard Care' }, settings: {}, total: 1531.5, recipientName: 'Pat',
  });
  assert.match(m.html, /<strong[^>]*>Bed clean out<\/strong><span[^>]*>Front &amp; side beds<\/span>/);
  assert.match(m.html, />Mulch<\/td>/);
  assert.match(m.html, />Patio<span[^>]*>pavers<\/span><\/td>/);
  assert.match(m.html, /\$331\.50/);
});

test('nothing on a line is printed in an email as it was sent', () => {
  const m = mail({ line_items: [
    { service: 'Mow <b>now</b>', description: '<i>front</i>', quantity: '<img src=x onerror=alert(1)>', rate: 40, amount: 40 },
  ] });
  assert.doesNotMatch(m.html, /<img src=x/);
  assert.doesNotMatch(m.html, /<b>now<\/b>|<i>front<\/i>/);
  assert.match(m.html, /&lt;img src=x/);
});
