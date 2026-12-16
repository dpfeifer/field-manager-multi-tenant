-- Customer notices: emails to customers about their own visits.
--
-- Two kinds share this: the advance notice ("your work is scheduled for the
-- 14th"), sent in batches on days the company chooses, and the missed-work
-- notice ("we did not get to you today; we will be there Thursday").

-- The company's settings: whether advance notices are on, which days go out
-- when, and the wording. One JSON value, shaped and checked in
-- src/utils/notices.js, like the booking form's.
ALTER TABLE organization_settings
  ADD COLUMN IF NOT EXISTS notice_config JSONB NOT NULL DEFAULT '{}'::jsonb;

-- A customer who has asked not to get them (from the link in any notice, or
-- set by the office).
ALTER TABLE customers
  ADD COLUMN IF NOT EXISTS notices_opt_out_at TIMESTAMPTZ;

-- Every notice, one row per email: who, about which visits, whether it went.
-- This is the answer to "did we tell them?".
CREATE TABLE IF NOT EXISTS customer_notices (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL,                       -- 'advance' | 'missed'
  batch_key        TEXT,                                -- the batch it went out with, if any
  to_email         TEXT,
  subject          TEXT,
  visits           JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{ job_id, date, title }]
  status           TEXT NOT NULL,                       -- 'sent' | 'failed'
  detail           TEXT,                                -- why it failed
  sent_by          UUID REFERENCES users(id) ON DELETE SET NULL,  -- NULL: sent by the schedule
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS customer_notices_org_idx
  ON customer_notices (organization_id, created_at DESC);

-- Which visits a customer has been told about. A visit is a job on a date;
-- one row per kind is what stops a second email about the same visit, and
-- its absence is what puts a visit on the "not told yet" list.
CREATE TABLE IF NOT EXISTS notice_visits (
  organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  job_id           UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  visit_date       DATE NOT NULL,
  kind             TEXT NOT NULL,
  notice_id        UUID REFERENCES customer_notices(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (job_id, visit_date, kind)
);
CREATE INDEX IF NOT EXISTS notice_visits_org_idx
  ON notice_visits (organization_id, visit_date);

-- A batch goes out once. The row is written before any email is sent, so a
-- restart in the middle cannot start the same batch again; whatever it had
-- not reached shows up as "not told yet".
CREATE TABLE IF NOT EXISTS notice_runs (
  organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  batch_key        TEXT NOT NULL,
  ran_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  visits_count     INTEGER NOT NULL DEFAULT 0,
  sent_count       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, batch_key)
);
