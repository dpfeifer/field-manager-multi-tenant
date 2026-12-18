const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeLines, linesTotal, jobLines, visitLines, invoiceLinesForVisit, lineLabel, groupInvoiceLines, MAX_LINES,
  normalizePricedLines, repriceOneLine, jobForTeamMember, jobLinesFromQuote, MAX_PRICED_LINES,
} = require('../public/shared/lines');

test('a line is a service, a description, and quantity times rate', () => {
  const out = normalizeLines([
    { service: ' Mulch   installation ', description: ' Dark hardwood, per yard ', quantity: '3', rate: '$110.00' },
    { service: 'Bed edging', rate: 75 },
    { service: '', description: 'no service', rate: 10 },
    { service: 'Leaf removal', quantity: 0, rate: '' },
    null,
  ]);
  assert.deepStrictEqual(out, [
    { service: 'Mulch installation', description: 'Dark hardwood, per yard', quantity: 3, rate: 110, amount: 330 },
    { service: 'Bed edging', description: '', quantity: 1, rate: 75, amount: 75 },
    { service: 'Leaf removal', description: '', quantity: 1, rate: null, amount: null },
  ]);
  assert.strictEqual(linesTotal(out), 405);
});

test('an amount sent with a job line is not believed', () => {
  const out = normalizeLines([{ service: 'Mowing', quantity: 2, rate: 55, amount: 1 }]);
  assert.strictEqual(out[0].amount, 110);
});

test('a visit keeps the amount charged on the day, and the rate follows it', () => {
  const out = normalizeLines([
    { service: 'Mulch installation', quantity: 3, rate: 110, amount: '300' },
    { service: 'Mowing', quantity: 1, rate: 55, amount: 55 },
    { service: 'Extra', amount: 20 },
  ], { keepAmounts: true });
  assert.deepStrictEqual(out.map((l) => [l.quantity, l.rate, l.amount]), [[3, 100, 300], [1, 55, 55], [1, 20, 20]]);
});

test('no priced line is no total, a credit is taken off, and cents do not drift', () => {
  assert.strictEqual(linesTotal([]), null);
  assert.strictEqual(linesTotal(normalizeLines([{ service: 'Varies' }])), null);
  assert.strictEqual(linesTotal(normalizeLines([{ service: 'Work', rate: 100 }, { service: 'Discount', rate: -15.5 }])), 84.5);
  assert.strictEqual(normalizeLines([{ service: 'x', quantity: 3, rate: 0.1 }])[0].amount, 0.3);
  assert.strictEqual(normalizeLines([{ service: 'x', quantity: 1.005, rate: 100 }])[0].amount, 100.5);
});

test('the list is capped', () => {
  const many = Array.from({ length: MAX_LINES + 5 }, (_, i) => ({ service: 'S' + i }));
  assert.strictEqual(normalizeLines(many).length, MAX_LINES);
});

test('a job saved before lines is one line: its title, at its price', () => {
  assert.deepStrictEqual(jobLines({ title: 'Weekly mowing', default_price: '50.00', line_items: [] }), [
    { service: 'Weekly mowing', description: '', quantity: 1, rate: 50, amount: 50 },
  ]);
  assert.deepStrictEqual(jobLines({ title: 'No price yet', default_price: null }), [
    { service: 'No price yet', description: '', quantity: 1, rate: null, amount: null },
  ]);
  const stored = [{ service: 'Bed clean out', description: '', quantity: 1, rate: 300, amount: 300 }];
  assert.deepStrictEqual(jobLines({ title: 'Fall clean up', default_price: 300, line_items: stored }), stored);
  assert.deepStrictEqual(jobLines(null), []);
});

test('a visit reads as it was on the day', () => {
  const job = {
    title: 'Fall clean up', default_price: 400,
    line_items: [
      { service: 'Bed clean out', description: '', quantity: 1, rate: 325, amount: 325 },
      { service: 'Bed edging', description: '', quantity: 1, rate: 75, amount: 75 },
    ],
    completion_notes: [
      { date: '2026-10-01', price: 375, lines: [
        { service: 'Bed clean out', description: '', quantity: 1, rate: 300, amount: 300 },
        { service: 'Bed edging', description: '', quantity: 1, rate: 75, amount: 75 },
      ] },
      { date: '2026-09-01', price: 250 },
      { date: '2026-08-01', note: 'only a note' },
    ],
  };
  assert.strictEqual(linesTotal(visitLines(job, '2026-10-01')), 375, 'its own lines, not the job as it is now');
  assert.deepStrictEqual(visitLines(job, '2026-09-01'), [{ service: 'Fall clean up', description: '', quantity: 1, rate: 250, amount: 250 }]);
  assert.strictEqual(linesTotal(visitLines(job, '2026-08-01')), 400, 'nothing recorded: the job as it stands');
  assert.strictEqual(linesTotal(visitLines(job, '2026-07-01')), 400);

  const old = { title: 'Weekly mowing', default_price: 55, completion_notes: [{ date: '2026-05-01', price: 50 }] };
  assert.deepStrictEqual(visitLines(old, '2026-05-01'), [{ service: 'Weekly mowing', description: '', quantity: 1, rate: 50, amount: 50 }]);
});

test('a visit goes on an invoice as its lines, tagged with where they came from', () => {
  const job = {
    id: 'job-1', title: 'Fall clean up', default_price: 375,
    line_items: [
      { service: 'Bed clean out', description: 'Front beds', quantity: 1, rate: 300, amount: 300 },
      { service: 'Bed edging', description: '', quantity: 1, rate: 75, amount: 75 },
    ],
    completion_notes: [{ date: '2026-12-18', price: 360, lines: [
      { service: 'Bed clean out', description: 'Front beds', quantity: 1, rate: 300, amount: 300 },
      { service: 'Leaf removal', description: '', quantity: 1, rate: null, amount: null },
      { service: 'Bed edging', description: '', quantity: 1, rate: 60, amount: 60 },
    ] }],
  };
  const out = invoiceLinesForVisit(job, '2026-12-18');
  assert.deepStrictEqual(out.map((l) => [l.service, l.quantity, l.rate, l.amount]), [
    ['Bed clean out', 1, 300, 300], ['Leaf removal', 1, 0, 0], ['Bed edging', 1, 60, 60],
  ]);
  assert.deepStrictEqual(out[0].source, { job_id: 'job-1', date: '2026-12-18', title: 'Fall clean up' });
  assert.strictEqual(linesTotal(out), 360);

  const old = { id: 'job-2', title: 'Weekly mowing', default_price: 55, completion_notes: [{ date: '2026-12-11', price: 50 }] };
  assert.deepStrictEqual(invoiceLinesForVisit(old, '2026-12-11'), [
    { service: 'Weekly mowing', description: '', quantity: 1, rate: 50, amount: 50, source: { job_id: 'job-2', date: '2026-12-11', title: 'Weekly mowing' } },
  ]);
});

test('a line says its service first; an older line says its description', () => {
  assert.deepStrictEqual(lineLabel({ service: 'Mulch installation', description: 'Per yard' }), { main: 'Mulch installation', sub: 'Per yard' });
  assert.deepStrictEqual(lineLabel({ description: 'Weekly mowing — 2026-12-11' }), { main: 'Weekly mowing — 2026-12-11', sub: '' });
  assert.deepStrictEqual(lineLabel(null), { main: '', sub: '' });
});

test('an invoice shows each visit together, and a line added by hand alone', () => {
  const src = (title, date, job_id = 'j') => ({ job_id, date, title });
  const groups = groupInvoiceLines([
    { service: 'Lawn mowing', amount: 55, source: src('Lawn mowing', '2026-12-11', 'a') },
    { service: 'Bed clean out', amount: 300, source: src('Fall clean up', '2026-12-18', 'b') },
    { service: 'Bed edging', amount: 75, source: src('Fall clean up', '2026-12-18', 'b') },
    { service: 'Delivery', amount: 20 },
    { description: 'Weekly mowing — 2026-11-01', amount: 50, source: { job_id: 'c', date: '2026-11-01' } },
    { service: 'Lawn mowing', amount: 55, source: src('Lawn mowing', '2026-12-25', 'a') },
  ]);
  assert.deepStrictEqual(groups.map((g) => [g.title, g.date, g.lines.length, g.headed, g.apart]), [
    ['Lawn mowing', '2026-12-11', 1, true, false],
    ['Fall clean up', '2026-12-18', 2, true, false],
    [null, null, 1, false, true],
    [null, null, 1, false, false],
    ['Lawn mowing', '2026-12-25', 1, true, false],
  ]);
  assert.deepStrictEqual(groupInvoiceLines(null), []);

  // A month of mowing: every visit is one line named for the job, so no
  // headings, and each line says its own day.
  const month = groupInvoiceLines([
    { service: 'Lawn mowing', amount: 55, source: src('Lawn mowing', '2026-12-04', 'a') },
    { service: 'Lawn mowing', amount: 55, source: src('Lawn mowing', '2026-12-11', 'a') },
    { service: 'Delivery', amount: 20 },
  ]);
  assert.deepStrictEqual(month.map((g) => [g.plain, g.headed, g.apart]), [[true, false, false], [true, false, false], [false, false, false]]);
});

test('lines kept before services read as a service and its description', () => {
  const { asServiceLine, jobLinesFromQuote, lessDepositLine } = require('../public/shared/lines');
  // A quote's or an invoice's old line: the description was its name.
  assert.deepStrictEqual(asServiceLine({ description: 'Mulch', quantity: 3, rate: 100, amount: 300 }),
    { description: '', quantity: 3, rate: 100, amount: 300, service: 'Mulch' });
  // A proposal's old line also kept a detail.
  assert.deepStrictEqual(asServiceLine({ description: 'Patio', detail: 'pavers', quantity: 1, rate: 4870.5, amount: 4870.5 }),
    { description: 'pavers', quantity: 1, rate: 4870.5, amount: 4870.5, service: 'Patio' });
  const now = { service: 'Patio', description: 'pavers', quantity: 1, rate: 10, amount: 10 };
  assert.strictEqual(asServiceLine(now), now);
  assert.deepStrictEqual(lineLabel({ description: 'Patio', detail: 'pavers' }), { main: 'Patio', sub: 'pavers' });

  // A job made from a quote has the quote's lines, counts and amounts kept.
  const job = jobLinesFromQuote([
    { description: 'Mulch', quantity: 3, rate: 110.5, amount: 331.5 },
    { service: 'Bed clean out', description: 'Front beds', quantity: 1, rate: 300, amount: 300 },
    { description: '', quantity: 1, rate: 0, amount: 0 },
    { description: '', quantity: 1, rate: 45, amount: 45 },
  ], 'Fall clean up');
  assert.deepStrictEqual(job.map((l) => [l.service, l.description, l.quantity, l.rate, l.amount]), [
    ['Mulch', '', 3, 110.5, 331.5],
    ['Bed clean out', 'Front beds', 1, 300, 300],
    ['Fall clean up', '', 1, 45, 45],
  ]);
  // The job reads back the same once saved, with the deposit taken off.
  const saved = jobLines({ title: 'Fall clean up', line_items: [...job, lessDepositLine(1010, 200)] });
  assert.strictEqual(linesTotal(saved), 476.5);
  assert.deepStrictEqual(saved[3], { service: 'Less the deposit on invoice #1010', description: '', quantity: 1, rate: -200, amount: -200 });
});

test('the crew is shown the work, not a line that takes money off', () => {
  const { workLines, lessDepositLine } = require('../public/shared/lines');
  const lines = [
    { service: 'Paver patio', quantity: 1, rate: 4200, amount: 4200 },
    { service: 'Leaf removal', quantity: 1, rate: null, amount: null },
    { service: 'Call-out', quantity: 1, rate: 0, amount: 0 },
    lessDepositLine(7, 1000),
  ];
  assert.deepStrictEqual(workLines(lines).map((l) => l.service), ['Paver patio', 'Leaf removal', 'Call-out']);
  // As the Mark Complete form holds them: amounts as text.
  assert.deepStrictEqual(workLines([{ service: 'A', amount: '55.00' }, { service: 'B', amount: '' }, { service: 'C', amount: '-200.00' }]).map((l) => l.service), ['A', 'B']);
  assert.deepStrictEqual(workLines(null), []);
});

test('a team member is sent the work and none of the money', () => {
  const job = {
    id: 'j1', title: 'Patio', default_price: 3000, customer_address: '1 Main St',
    line_items: [
      { service: 'Patio', description: 'Flagstone', quantity: 2, rate: 2000, amount: 4000 },
      { service: 'Less the deposit on invoice #12', description: '', quantity: 1, rate: -1000, amount: -1000 },
    ],
    completion_notes: [
      { date: '2026-12-01', price: 3000, note: 'done', lines: [{ service: 'Patio', quantity: 1, amount: 4000 }, { service: 'Discount', amount: -1000 }] },
      { date: '2026-11-01', price: 50 },
      null,
    ],
    proposal: { id: 'p1', number: 7, takes: '3 days', deposit: { number: 12, amount: 1000 } },
  };
  const sent = jobForTeamMember(job);
  assert.deepEqual(sent.line_items, [{ service: 'Patio', description: 'Flagstone', quantity: 2, rate: null, amount: null }]);
  assert.equal(sent.default_price, null);
  assert.deepEqual(sent.completion_notes[0], { date: '2026-12-01', price: null, note: 'done', lines: [{ service: 'Patio', description: '', quantity: 1, rate: null, amount: null }] });
  assert.deepEqual(sent.completion_notes[1], { date: '2026-11-01', price: null });
  assert.equal(sent.completion_notes[2], null);
  assert.deepEqual(sent.proposal, { id: 'p1', number: 7, takes: '3 days', deposit: null });
  // What is not money is as it was.
  assert.equal(sent.title, 'Patio');
  assert.equal(sent.customer_address, '1 Main St');
  // Nothing in what is sent is a price.
  assert.doesNotMatch(JSON.stringify(sent), /3000|4000|1000|2000|"price":50/);
  // The job itself is not altered: the office is sent every line and price.
  assert.equal(job.default_price, 3000);
  assert.equal(job.line_items.length, 2);
  assert.equal(job.line_items[0].amount, 4000);
  assert.equal(job.completion_notes[0].lines.length, 2);
  assert.equal(job.proposal.deposit.amount, 1000);
  // A job from before lines has a title and, for them, no price.
  assert.deepEqual(jobForTeamMember({ id: 'j2', title: 'Mow', default_price: '40.00', line_items: [] }), { id: 'j2', title: 'Mow', default_price: null, line_items: [] });
  assert.equal(jobForTeamMember(null), null);
});

test('text written before services is shown whole, however long', () => {
  const long = 'Remove the old fence along the back line, '.repeat(12).trim();
  assert.ok(long.length > 400);
  assert.equal(lineLabel({ description: long, quantity: 1, rate: 900, amount: 900 }).main, long);
  assert.equal(lineLabel({ service: 'Fence', description: long }).sub, long);
});

test('a price sent on its own is what the one line comes to', () => {
  const line = { service: 'Mulch', description: 'per yard', quantity: 3, rate: 10, amount: 30 };
  assert.deepEqual(repriceOneLine(line, 45), [{ service: 'Mulch', description: 'per yard', quantity: 3, rate: 15, amount: 45 }]);
  assert.deepEqual(repriceOneLine(line, '30'), [{ service: 'Mulch', description: 'per yard', quantity: 3, rate: 10, amount: 30 }]);
  assert.deepEqual(repriceOneLine({ service: 'Mow', quantity: 1, rate: 40, amount: 40 }, 55)[0].rate, 55);
  // No price is no rate, and no amount.
  assert.deepEqual(repriceOneLine(line, null), [{ service: 'Mulch', description: 'per yard', quantity: 3, rate: null, amount: null }]);
  assert.deepEqual(repriceOneLine(line, ''), [{ service: 'Mulch', description: 'per yard', quantity: 3, rate: null, amount: null }]);
});

test('a quote priced by part of a cent becomes a job at the same total', () => {
  const lines = jobLinesFromQuote([
    { service: 'Sod', description: 'per square foot', quantity: 1000, rate: 0.125, amount: 125 },
    { service: 'Delivery', description: '', quantity: 2, rate: 40, amount: 80 },
    { service: 'Seed', description: '', quantity: 3, rate: 0.335, amount: 1.01 },
  ], 'Lawn');
  assert.deepEqual(lines[0], { service: 'Sod', description: 'per square foot (Quantity 1000)', quantity: 1, rate: 125, amount: 125 });
  assert.deepEqual(lines[1], { service: 'Delivery', description: '', quantity: 2, rate: 40, amount: 80 });
  assert.deepEqual(lines[2], { service: 'Seed', description: 'Quantity 3', quantity: 1, rate: 1.01, amount: 1.01 });
  // Opened in the job form, which works every amount out again, nothing moves.
  assert.equal(linesTotal(normalizeLines(lines)), 206.01);
  assert.equal(linesTotal(lines), 206.01);
});

test('quote and invoice lines are kept as lines, whatever is sent', () => {
  const out = normalizePricedLines([
    { service: '  Mulch ', description: ' Dark ', quantity: '3', rate: '$10.00', amount: '30', key: 'k1', was: '30.00', extra: { a: 1 } },
    { description: 'Old line, no service', quantity: 2, rate: 5, amount: 10 },
    { service: 'Visit', quantity: '<img src=x onerror=alert(1)>', rate: 'x', amount: 'y',
      source: { job_id: 'j1', date: '2026-12-18', title: ' Fall clean up ', other: 'dropped' } },
    { service: '', description: '', amount: 0 },
    { service: 'Credit', quantity: 1, rate: -25, amount: -25 },
    'not a line', null, ['nor', 'this'],
    { service: 'Fraction', quantity: 1000, rate: 0.125, amount: 125 },
  ]);
  assert.deepEqual(out, [
    { service: 'Mulch', description: 'Dark', quantity: 3, rate: 10, amount: 30 },
    { service: 'Old line, no service', description: '', quantity: 2, rate: 5, amount: 10 },
    { service: 'Visit', description: '', quantity: 1, rate: 0, amount: 0, source: { job_id: 'j1', date: '2026-12-18', title: 'Fall clean up' } },
    { service: 'Credit', description: '', quantity: 1, rate: -25, amount: -25 },
    { service: 'Fraction', description: '', quantity: 1000, rate: 0.125, amount: 125 },
  ]);
  // An amount is never worked out again: what a visit was billed at stays.
  assert.equal(normalizePricedLines([{ service: 'Mow', quantity: 2, rate: 40, amount: 75 }])[0].amount, 75);
  // Long text from before services is kept, not cut to a service's length.
  const long = 'x'.repeat(900);
  assert.equal(normalizePricedLines([{ service: long, amount: 1 }])[0].service, long);
  assert.equal(normalizePricedLines(Array.from({ length: MAX_PRICED_LINES + 20 }, () => ({ service: 'A', amount: 1 }))).length, MAX_PRICED_LINES);
  assert.deepEqual(normalizePricedLines('nope'), []);
});

test('a long name from an old quote is kept whole under the job line', () => {
  const long = 'Remove the old fence along the back line and haul it away, '.repeat(4).trim();
  const [line] = jobLinesFromQuote([{ description: long, quantity: 1, rate: 900, amount: 900 }], 'Fence');
  assert.equal(line.service, long.slice(0, 120).trim());
  assert.equal(line.description, long);
  assert.equal(line.amount, 900);
});
