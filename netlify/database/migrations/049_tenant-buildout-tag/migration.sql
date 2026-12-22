-- 12/22/26 his ask: let a ticket be tagged TB (tenant build out). Bills exactly like a UC. Existing rows stay as they are.
ALTER TABLE jobs DROP CONSTRAINT jobs_tag_check;
ALTER TABLE jobs ADD CONSTRAINT jobs_tag_check CHECK (tag IN ('BID','R','WT','TC','CO','UC','TB','JC','W'));
