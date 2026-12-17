-- 12/17/26 his ask: a "Sent" pill on tickets he already sent. A marked ticket stays on Invoicing, in the Sent column.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS sent_pill_at DATE;
