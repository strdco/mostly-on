-- Pinned FULL backups: retention never deletes them, and the database page
-- offers to restore each one (engine/ops/pitr.js startPinnedRestore()).
-- pinned_at NULL: not pinned. pin_name: what it is, in a person's own words
-- ("Before release 4.2"), or NULL.
ALTER TABLE backup_files ADD COLUMN pinned_at text NULL;
ALTER TABLE backup_files ADD COLUMN pinned_by text NULL;
ALTER TABLE backup_files ADD COLUMN pin_name text NULL;
