const { query } = require('../config/db');

const FREE_LIMITS = {
  customers: 5,
  jobs: 20,
};

const PRO_ONLY = new Set(['reports', 'team']);

function computePlan(org) {
  if (!org) return 'free';
  if (org.subscription_status === 'active') return 'pro';
  if (org.subscription_status === 'free') return 'pro'; // staff-comped
  if (org.subscription_status === 'trialing') {
    const ends = org.trial_ends_at ? new Date(org.trial_ends_at) : null;
    if (ends && ends > new Date()) return 'pro';
  }
  return 'free';
}

// Field workers should never be blocked from recording completed work.
const ALWAYS_ALLOWED_PATTERNS = [
  /^\/api\/jobs\/[^/]+\/complete$/,
  /^\/api\/jobs\/[^/]+\/completions\/[^/]+$/,
];

function isFieldWorkerWrite(method, originalPath) {
  if (!originalPath) return false;
  if (method === 'GET' || method === 'OPTIONS' || method === 'HEAD') return false;
  return ALWAYS_ALLOWED_PATTERNS.some((re) => re.test(originalPath));
}

// Refuse mutations when the org is locked (past_due) — keeps the field crew
// unblocked, blocks invoicing/scheduling for the admin until billing is fixed.
async function blockPastDue(req, res, next) {
  if (req.method === 'GET' || req.method === 'OPTIONS' || req.method === 'HEAD') return next();
  if (isFieldWorkerWrite(req.method, req.originalUrl.split('?')[0])) return next();
  try {
    const { rows } = await query(
      'SELECT subscription_status FROM organizations WHERE id = $1 LIMIT 1',
      [req.organization.id]
    );
    if (rows[0] && rows[0].subscription_status === 'past_due') {
      return res.status(402).json({
        error: 'Payment is past due. Update your payment method to keep editing.',
        billing_status: 'past_due',
      });
    }
    next();
  } catch (err) { next(err); }
}

function requirePro(feature) {
  return async function (req, res, next) {
    if (req.method === 'GET' || req.method === 'OPTIONS' || req.method === 'HEAD') return next();
    try {
      const { rows } = await query(
        'SELECT subscription_status, trial_ends_at FROM organizations WHERE id = $1 LIMIT 1',
        [req.organization.id]
      );
      const plan = computePlan(rows[0]);
      if (plan === 'pro') return next();
      return res.status(402).json({
        error: `${labelFor(feature)} is a Pro feature. Upgrade to unlock.`,
        billing_status: 'free_tier',
        locked_feature: feature,
      });
    } catch (err) { next(err); }
  };
}

// What the Free plan limits is adding more of something: one at a time or by
// import. Marking a job complete or adding a note to a customer is also a
// POST under the same path, and must go through however many there are.
const CREATE_PATHS = new Set(['/', '/import']);

function enforceLimit(resource) {
  return async function (req, res, next) {
    if (req.method !== 'POST' || !CREATE_PATHS.has(req.path.replace(/(.)\/$/, '$1'))) return next();
    try {
      const { rows: orgRows } = await query(
        'SELECT subscription_status, trial_ends_at FROM organizations WHERE id = $1 LIMIT 1',
        [req.organization.id]
      );
      const plan = computePlan(orgRows[0]);
      if (plan === 'pro') return next();

      const limit = FREE_LIMITS[resource];
      if (!limit) return next();

      const table = resource === 'customers' ? 'customers' : 'jobs';
      const { rows } = await query(
        `SELECT COUNT(*)::int AS n FROM ${table} WHERE organization_id = $1 AND deleted_at IS NULL`,
        [req.organization.id]
      );
      const used = rows[0].n;
      if (used >= limit) {
        return res.status(402).json({
          error: `Free plan limit reached: ${limit} ${resource} max. Upgrade to Pro for unlimited.`,
          billing_status: 'plan_limit',
          locked_feature: resource,
          limit,
          used,
        });
      }
      next();
    } catch (err) { next(err); }
  };
}

// For a job made along the way rather than by posting one (the next visit,
// booked while marking one complete): why it cannot be made, or null. The
// completion itself is never blocked, so the message says how to go on.
async function newJobBlock(orgId) {
  const { rows } = await query(
    `SELECT o.subscription_status, o.trial_ends_at,
            (SELECT COUNT(*)::int FROM jobs j WHERE j.organization_id = o.id AND j.deleted_at IS NULL) AS used
     FROM organizations o WHERE o.id = $1 LIMIT 1`,
    [orgId]
  );
  const org = rows[0];
  if (org && org.subscription_status === 'past_due') {
    return 'Payment is past due, so the next one cannot be booked yet. You can still mark this complete without it.';
  }
  if (computePlan(org) === 'pro' || !org || org.used < FREE_LIMITS.jobs) return null;
  return `The Free plan holds ${FREE_LIMITS.jobs} jobs, so the next one cannot be booked. Upgrade to Pro, or mark this complete without it.`;
}

function labelFor(feature) {
  if (feature === 'invoices') return 'Invoicing';
  if (feature === 'reports') return 'Reports';
  if (feature === 'team') return 'Team members';
  return feature;
}

module.exports = {
  computePlan,
  blockPastDue,
  requirePro,
  enforceLimit,
  newJobBlock,
  FREE_LIMITS,
  PRO_ONLY,
};
