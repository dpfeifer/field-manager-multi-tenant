-- Customer notices: the reason typed on a missed-work notice ("heavy rain on
-- Thursday kept the crews in"). Kept with the record of each email, so the
-- office can see later what a customer was told, not only that they were.
ALTER TABLE customer_notices
  ADD COLUMN IF NOT EXISTS reason TEXT;
