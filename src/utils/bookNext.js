// Booking the next visit while marking a one-time job complete. Works out what
// is being asked for; the route saves it in the same step as the completion,
// so the two are never half done.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;

function isRealDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// asked: { date, start_time } from the form, or nothing.
// Returns null when nothing was asked for, { error } or { date, start_time }.
function nextVisit(job, completedOn, asked) {
  if (asked === undefined || asked === null) return null;
  if (typeof asked !== 'object') return { error: 'Choose a day for the next one' };
  if (job.type !== 'single') return { error: 'A recurring job already has its next visit on the schedule' };
  if (!isRealDate(asked.date)) return { error: 'Choose a day for the next one' };
  if (asked.date <= completedOn) return { error: 'The next one has to be after the day this was completed' };
  const time = asked.start_time || null;
  if (time !== null && !TIME_RE.test(time)) return { error: 'That start time is not valid' };
  return { date: asked.date, start_time: time };
}

module.exports = { nextVisit };
