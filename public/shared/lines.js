/*
 * Line items: the one shape for what is done and what it costs, on a job,
 * a visit, a quote, a proposal and an invoice.
 *
 *   { service, description, quantity, rate, amount }
 *
 * The browser loads this with a plain <script> tag before the app bundle, so
 * these land as globals; Node require()s it through the guarded export at the
 * bottom. One file, so the form and the server agree on what a line comes to.
 *
 * Keep this dependency-free and free of DOM/Node APIs so both hosts can run it.
 */

var MAX_LINES = 50;

function lineText(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

// A number as typed: "110", "110.5", "$1,250.00". Empty or not a number is none.
function lineNumber(value) {
  if (value == null || value === '') return null;
  var n = typeof value === 'number' ? value : parseFloat(String(value).replace(/[$,\s]/g, ''));
  return isFinite(n) ? n : null;
}

function lineMoney(n) {
  var capped = Math.max(-9999999.99, Math.min(9999999.99, n));
  return Math.round((capped + (capped >= 0 ? 1 : -1) * 1e-9) * 100) / 100;
}

/*
 * Lines as they are kept. A line with no service is dropped. Quantity is 1
 * unless a positive number is given. A rate left empty is "no price yet", and
 * so is its amount.
 *
 * The amount is always worked out from quantity and rate, unless keepAmounts
 * is set: a visit's lines may carry the amount charged on the day, and the
 * rate is then worked back from it.
 */
function normalizeLines(value, opts) {
  var keepAmounts = !!(opts && opts.keepAmounts);
  if (!Array.isArray(value)) return [];
  var out = [];
  for (var i = 0; i < value.length && out.length < MAX_LINES; i++) {
    var l = value[i];
    if (!l || typeof l !== 'object') continue;
    var service = lineText(l.service, 120);
    if (!service) continue;
    var quantity = lineNumber(l.quantity);
    if (quantity == null || quantity <= 0) quantity = 1;
    quantity = Math.min(Math.round(quantity * 1000) / 1000, 999999);
    var rate = lineNumber(l.rate);
    if (rate != null) rate = lineMoney(rate);
    var amount = rate == null ? null : lineMoney(quantity * rate);
    var given = keepAmounts ? lineNumber(l.amount) : null;
    if (given != null) {
      amount = lineMoney(given);
      if (rate == null || lineMoney(quantity * rate) !== amount) rate = lineMoney(amount / quantity);
    }
    out.push({
      service: service,
      description: lineText(l.description, 300),
      quantity: quantity,
      rate: rate,
      amount: amount,
    });
  }
  return out;
}

// What the lines come to, or null when none of them has a price.
function linesTotal(lines) {
  var total = 0;
  var priced = false;
  (Array.isArray(lines) ? lines : []).forEach(function (l) {
    var a = l ? lineNumber(l.amount) : null;
    if (a != null) { total += a; priced = true; }
  });
  return priced ? lineMoney(total) : null;
}

function oneLine(service, price) {
  var p = lineNumber(price);
  if (p != null) p = lineMoney(p);
  return { service: lineText(String(service || ''), 120), description: '', quantity: 1, rate: p, amount: p };
}

/*
 * A job's lines. A job saved before lines has none stored, and is one line:
 * its title, at its price.
 */
function jobLines(job) {
  if (!job) return [];
  if (Array.isArray(job.line_items) && job.line_items.length > 0) return normalizeLines(job.line_items);
  return job.title ? [oneLine(job.title, job.default_price)] : [];
}

/*
 * What was done on one visit, as it was on the day. A visit completed before
 * lines has only its price, and is one line at that price; one with nothing
 * recorded is the job as it stands now.
 */
function visitLines(job, date) {
  if (!job) return [];
  var notes = Array.isArray(job.completion_notes) ? job.completion_notes : [];
  var entry = null;
  for (var i = 0; i < notes.length; i++) if (notes[i] && notes[i].date === date) entry = notes[i];
  if (entry && Array.isArray(entry.lines) && entry.lines.length > 0) return normalizeLines(entry.lines, { keepAmounts: true });
  var now = jobLines(job);
  var price = entry ? lineNumber(entry.price) : null;
  if (price == null) return now;
  if (now.length === 1) {
    var only = now[0];
    return normalizeLines([{ service: only.service, description: only.description, quantity: only.quantity, amount: price }], { keepAmounts: true });
  }
  return [oneLine(job.title, price)];
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { normalizeLines, linesTotal, jobLines, visitLines, lineNumber, MAX_LINES };
}
