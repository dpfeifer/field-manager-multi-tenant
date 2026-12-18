const test = require('node:test');
const assert = require('node:assert');
const { normalizeLines, linesTotal, jobLines, visitLines, MAX_LINES } = require('../public/shared/lines');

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
