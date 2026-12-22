-- 12/22/26 his ask: a "Complete" pill on Invoicing. A marked ticket sits in the Complete column (the old Needs pictures column).
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS complete_pill_at DATE;
