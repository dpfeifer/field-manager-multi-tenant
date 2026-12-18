-- A job's lines: what is to be done, each a service with a description, a
-- quantity, a rate and the amount they come to:
--   [{ service, description, quantity, rate, amount }]
-- A job saved before this has none, and reads as one line: its title for the
-- service and its price for the amount. default_price stays, as the total.
ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS line_items JSONB NOT NULL DEFAULT '[]'::jsonb;
