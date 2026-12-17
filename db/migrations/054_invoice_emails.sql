-- A line for each invoice emailed to a customer. Every company's email comes
-- out of one daily allowance, and this is how the server knows how much of it
-- invoices have used.
CREATE TABLE IF NOT EXISTS invoice_emails (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  invoice_id       UUID NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  to_email         TEXT NOT NULL,
  sent_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS invoice_emails_created_idx ON invoice_emails (created_at);
CREATE INDEX IF NOT EXISTS invoice_emails_org_idx ON invoice_emails (organization_id, created_at);
