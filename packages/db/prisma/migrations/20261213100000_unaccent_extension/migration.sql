-- The event search (events.list `q`) matches event and venue names regardless of accents, so
-- "szinhaz" finds "Színház". `unaccent` ships with Postgres (contrib) and Neon, and is a trusted
-- extension: the database owner can create it without superuser rights.
CREATE EXTENSION IF NOT EXISTS unaccent;
