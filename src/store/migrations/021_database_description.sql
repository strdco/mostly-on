-- What a database is, in a person's own words (its customer, say), for names
-- that do not tell. Shown on its page, and as a tooltip next to its name.
ALTER TABLE databases ADD COLUMN description text NULL;
