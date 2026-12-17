-- Customer notices: leaving one customer out of one batch.
--
-- The office reviews a batch before it goes out and can untick a customer:
-- "not this time". That is kept here until the batch runs. When it does, the
-- customer gets no email, and customer_notices gets a row with status
-- 'skipped', so the record shows who was left out and by whom. Their visits
-- are NOT marked as told: they stay under "not told yet", unticked, so the
-- office can still tell them later and nobody is quietly forgotten.
--
-- A customer who never wants notices is customers.notices_opt_out_at. This is
-- the one-time version.
CREATE TABLE IF NOT EXISTS notice_skips (
  organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  batch_key        TEXT NOT NULL,
  customer_id      UUID NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  skipped_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, batch_key, customer_id)
);
