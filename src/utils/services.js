/**
 * A company's services: the list a line on a job, quote, proposal or
 * invoice is picked from. Each has a name, the description usually written
 * under it, and the usual price, which is left empty when it varies.
 */

const MAX_SERVICES = 200;

function text(value, max) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';
}

// A price as typed: "110", "110.5", "$1,250.00". Empty, or anything that is
// not a number, is no usual price.
function price(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : parseFloat(String(value).replace(/[$,\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.min(Math.round(n * 100) / 100, 9999999.99);
}

function newId() {
  return 'svc_' + Math.random().toString(36).slice(2, 10);
}

/**
 * The list as it is kept: nameless rows dropped, a name kept once (the
 * first of two that differ only in capitals wins), in the order given.
 */
function normalizeServices(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const ids = new Set();
  const out = [];
  for (const s of value) {
    if (!s || typeof s !== 'object') continue;
    const name = text(s.name, 120);
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let id = typeof s.id === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(s.id) ? s.id : newId();
    while (ids.has(id)) id = newId();
    ids.add(id);
    out.push({ id, name, description: text(s.description, 300), price: price(s.price) });
    if (out.length >= MAX_SERVICES) break;
  }
  return out;
}

module.exports = { normalizeServices, price, MAX_SERVICES };
