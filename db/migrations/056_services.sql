-- A company's own list of services: what a line on a job, quote, proposal
-- or invoice is picked from. Each is { id, name, description, price }, with
-- price null when it varies. Kept with the settings: it is the company's
-- own, and is saved as a whole.
ALTER TABLE organization_settings
  ADD COLUMN IF NOT EXISTS services JSONB NOT NULL DEFAULT '[]'::jsonb;
