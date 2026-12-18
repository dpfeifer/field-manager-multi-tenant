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
// A quote or an invoice: a month of visits can be many lines, and a line
// written before services had no limit on its length.
var MAX_PRICED_LINES = 500;
var MAX_PRICED_TEXT = 2000;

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

/*
 * One visit as it goes on an invoice: its lines as they were on the day, each
 * tagged with the visit it came from ({ job_id, date, title }). The tag is how
 * a visit is found again (to take it back off a draft) and how the invoice
 * knows which lines to show together. A line with no price bills as nothing.
 */
function invoiceLinesForVisit(job, date) {
  if (!job) return [];
  return visitLines(job, date).map(function (l) {
    var amount = l.amount == null ? 0 : l.amount;
    return {
      service: l.service,
      description: l.description,
      quantity: l.quantity,
      rate: l.rate == null ? 0 : l.rate,
      amount: amount,
      source: { job_id: job.id, date: date, title: job.title || l.service },
    };
  });
}

// What a line says first, and what it says under that. A line written before
// services has only a description, and that is what it says.
function lineLabel(line) {
  if (!line) return { main: '', sub: '' };
  var read = asServiceLine(line);
  var service = lineText(read.service, MAX_PRICED_TEXT);
  var description = lineText(read.description, MAX_PRICED_TEXT);
  return service ? { main: service, sub: description } : { main: description, sub: '' };
}

/*
 * The lines of a quote or an invoice as they are kept. These are what the
 * customer is asked to pay, so nothing is worked out again: an amount is
 * what was typed or what a visit was billed at, and stays that. Only the
 * shape is held to: text is text, numbers are numbers, the visit a line came
 * from keeps its three fields, and nothing else is stored.
 *
 * A line written before services (a `description` and no `service`) is read
 * as one. A line with no words and no money is dropped.
 */
function normalizePricedLines(value) {
  if (!Array.isArray(value)) return [];
  var words = function (v) { return typeof v === 'string' ? v.trim().slice(0, MAX_PRICED_TEXT) : ''; };
  var number = function (v, none) {
    var n = lineNumber(v);
    return n == null ? none : Math.max(-9999999.99, Math.min(9999999.99, n));
  };
  var out = [];
  for (var i = 0; i < value.length && out.length < MAX_PRICED_LINES; i++) {
    var l = asServiceLine(value[i]);
    if (!l || typeof l !== 'object' || Array.isArray(l)) continue;
    var line = {
      service: words(l.service),
      description: words(l.description),
      quantity: number(l.quantity, 1),
      rate: number(l.rate, 0),
      amount: lineMoney(number(l.amount, 0)),
    };
    if (!line.service && !line.description && line.amount === 0) continue;
    var src = l.source;
    if (src && typeof src === 'object' && src.job_id != null && src.date != null) {
      line.source = { job_id: String(src.job_id).slice(0, 64), date: String(src.date).slice(0, 10) };
      if (typeof src.title === 'string') line.source.title = src.title.trim().slice(0, 200);
    }
    out.push(line);
  }
  return out;
}

/*
 * A job of one line, given a new price: the price is what the line comes to,
 * so the rate is worked back through the quantity. No price is no rate.
 */
function repriceOneLine(line, price) {
  var p = lineNumber(price);
  if (!line || typeof line !== 'object') return [];
  var copy = {};
  for (var k in line) if (Object.prototype.hasOwnProperty.call(line, k)) copy[k] = line[k];
  if (p == null) { copy.rate = null; copy.amount = null; return normalizeLines([copy]); }
  copy.amount = p;
  return normalizeLines([copy], { keepAmounts: true });
}

/*
 * A line kept before a service had a box of its own, read as one. On a quote
 * or an invoice the `description` was its name; a proposal also kept a
 * `detail`, which is what the description is now. A line that already has a
 * service is returned as it is.
 */
function asServiceLine(line) {
  if (!line || typeof line !== 'object' || line.service != null) return line;
  var out = {};
  for (var k in line) {
    if (Object.prototype.hasOwnProperty.call(line, k) && k !== 'detail') out[k] = line[k];
  }
  out.service = typeof line.description === 'string' ? line.description : '';
  out.description = typeof line.detail === 'string' ? line.detail : '';
  return out;
}

/*
 * A quote's lines as the lines of the job that does the work. Each keeps its
 * quantity and what it came to on the quote. A line with a price but no name
 * is still work to be billed, so it is kept, under `fallback`.
 */
function jobLinesFromQuote(lines, fallback) {
  var named = (Array.isArray(lines) ? lines : []).map(function (l) {
    var s = asServiceLine(l);
    if (!s || typeof s !== 'object') return s;
    // A name from before services may be longer than a job's service is
    // kept at. The whole of it goes underneath, where there is more room.
    if (lineText(s.service, 121).length > 120 && !lineText(s.description, 1)) {
      var long = {};
      for (var j in s) if (Object.prototype.hasOwnProperty.call(s, j)) long[j] = s[j];
      long.description = lineText(s.service, 300);
      return long;
    }
    if (lineText(s.service, 120) || !lineNumber(s.amount)) return s;
    var copy = {};
    for (var k in s) if (Object.prototype.hasOwnProperty.call(s, k)) copy[k] = s[k];
    copy.service = lineText(s.description, 120) || lineText(fallback, 120) || 'Other';
    if (copy.service === lineText(s.description, 120)) copy.description = '';
    return copy;
  });
  return normalizeLines(named, { keepAmounts: true }).map(function (l) {
    if (l.amount == null || l.rate == null || lineMoney(l.quantity * l.rate) === l.amount) return l;
    var said = 'Quantity ' + l.quantity;
    return {
      service: l.service,
      description: lineText(l.description ? l.description + ' (' + said + ')' : said, 300),
      quantity: 1,
      rate: l.amount,
      amount: l.amount,
    };
  });
}

/*
 * The lines that are work to be done, for whoever does it: a line that takes
 * money off (a deposit already billed, a discount) is the office's business,
 * and the crew is not shown it.
 */
function workLines(lines) {
  return (Array.isArray(lines) ? lines : []).filter(function (l) {
    var amount = l ? lineNumber(l.amount) : null;
    return !!l && !(amount != null && amount < 0);
  });
}

/*
 * A job as a team member is sent it: the work and none of the money. The
 * lines that take money off are left out, the others keep their service,
 * description and quantity and lose their rate and amount, and the job and
 * each visit already done have no price. The browser shows them no money
 * either; this is so it never leaves the server.
 */
function jobForTeamMember(job) {
  if (!job || typeof job !== 'object') return job;
  var bare = function (lines) {
    return workLines(lines).map(function (l) {
      return {
        service: typeof l.service === 'string' ? l.service : '',
        description: typeof l.description === 'string' ? l.description : '',
        quantity: l.quantity == null ? 1 : l.quantity,
        rate: null,
        amount: null,
      };
    });
  };
  var copyOf = function (o) {
    var c = {};
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) c[k] = o[k];
    return c;
  };
  var out = copyOf(job);
  out.default_price = null;
  if (Array.isArray(job.line_items)) out.line_items = bare(job.line_items);
  if (Array.isArray(job.completion_notes)) {
    out.completion_notes = job.completion_notes.map(function (n) {
      if (!n || typeof n !== 'object') return n;
      var copy = copyOf(n);
      if ('price' in copy) copy.price = null;
      if (Array.isArray(n.lines)) copy.lines = bare(n.lines);
      return copy;
    });
  }
  // A deposit billed for the job is money too.
  if (out.proposal && typeof out.proposal === 'object' && out.proposal.deposit) {
    out.proposal = copyOf(out.proposal);
    out.proposal.deposit = null;
  }
  return out;
}

/*
 * The line that takes a deposit already billed back off, wherever the whole
 * of the work is billed: on the job, and on an invoice made from the quote.
 */
function lessDepositLine(invoiceNumber, amount) {
  var off = -Math.abs(lineMoney(lineNumber(amount) || 0));
  return { service: 'Less the deposit on invoice #' + invoiceNumber, description: '', quantity: 1, rate: off, amount: off };
}

/*
 * An invoice's lines in the groups they are shown in. Lines from one visit
 * stay together under the job's name and the day; a line added by hand, or
 * one from before visits carried a name, stands alone with no heading.
 *
 * A visit of one line that is simply the job itself needs no heading above
 * it: the line says the same thing. It is marked `plain`, and the day is
 * shown with the line instead. That is only done when every visit on the
 * invoice is like that (a month of mowing, say). Once one visit has a
 * heading they all do, so it is always clear where a visit ends; and a line
 * with no visit that follows a headed one is marked `apart`, to be set off
 * from it.
 */
function groupInvoiceLines(lines) {
  var groups = [];
  (Array.isArray(lines) ? lines : []).forEach(function (line) {
    if (!line || typeof line !== 'object') return;
    var src = line.source && line.source.title && line.source.date ? line.source : null;
    var last = groups[groups.length - 1];
    if (src && last && last.date === src.date && last.job_id === src.job_id && last.title === src.title) {
      last.lines.push(line);
      return;
    }
    groups.push(src
      ? { title: src.title, date: src.date, job_id: src.job_id, lines: [line] }
      : { title: null, date: null, job_id: null, lines: [line] });
  });
  var simple = function (g) { return g.lines.length === 1 && lineLabel(g.lines[0]).main === g.title; };
  var allSimple = groups.every(function (g) { return !g.title || simple(g); });
  groups.forEach(function (g, i) {
    g.plain = !!g.title && allSimple;
    g.headed = !!g.title && !g.plain;
    g.apart = !g.title && i > 0 && !!groups[i - 1].title && !allSimple;
  });
  return groups;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    normalizeLines, linesTotal, jobLines, visitLines, invoiceLinesForVisit, lineLabel, groupInvoiceLines,
    asServiceLine, jobLinesFromQuote, lessDepositLine, workLines, lineNumber, MAX_LINES,
    normalizePricedLines, repriceOneLine, jobForTeamMember, MAX_PRICED_LINES, MAX_PRICED_TEXT,
  };
}
