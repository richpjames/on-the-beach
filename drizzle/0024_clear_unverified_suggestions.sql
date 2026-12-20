-- Pending suggestions were picked by a lookup that only ever saw the first
-- 25 releases of an artist's discography, read every release as an album
-- (an artist lookup nests no release-group in its releases), and never
-- checked that the record could be heard anywhere. The fixed prefetch
-- browses the full discography, drops singles under the "longer" preference,
-- and gates every pick on a listening link — so the rows stored under the
-- old rules are cleared for it to re-pick, exactly what changing the
-- release-length preference does (app/settings.ts). Accepted and dismissed
-- rows are history and stay: their titles remain excluded from future picks.
DELETE FROM `item_suggestions` WHERE `status` = 'pending';
