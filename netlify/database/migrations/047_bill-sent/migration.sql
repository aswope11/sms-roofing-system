-- 12/14/26 his order: Invoicing is just a holding place. One Sent button per finished ticket takes it off Invoicing
-- and leaves it filed on the customer page. Existing rows stay as they are.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS bill_sent_at DATE;
