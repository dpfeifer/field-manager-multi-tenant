const test = require('node:test');
const assert = require('node:assert/strict');
const { buildLines } = require('../src/utils/draftAppend');
const { invoiceLinesForVisit } = require('../public/shared/lines');

test('a completed visit goes on the draft as its lines, all tagged alike', () => {
  const job = {
    id: 'job-1', title: 'Fall clean up',
    line_items: [
      { service: 'Bed clean out', description: '', quantity: 1, rate: 300, amount: 300 },
      { service: 'Mulch installation', description: 'Per yard', quantity: 3, rate: 110, amount: 330 },
    ],
  };
  const lines = buildLines({ jobTitle: job.title, jobId: job.id, date: '2026-12-18', rate: 630, lines: invoiceLinesForVisit(job, '2026-12-18') });
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((l) => [l.service, l.quantity, l.rate, l.amount]), [['Bed clean out', 1, 300, 300], ['Mulch installation', 3, 110, 330]]);
  for (const l of lines) assert.deepEqual(l.source, { job_id: 'job-1', date: '2026-12-18', title: 'Fall clean up' });
});

test('a caller with only a price gets one line at it', () => {
  assert.deepEqual(buildLines({ jobTitle: 'Weekly mowing', jobId: 'job-2', date: '2026-12-11', rate: '50.00' }), [
    { service: 'Weekly mowing', description: '', quantity: 1, rate: 50, amount: 50, source: { job_id: 'job-2', date: '2026-12-11', title: 'Weekly mowing' } },
  ]);
});
