-- Totals for each address and day, kept up to date by every check, so a view
-- of the page reads about 720 rows instead of counting 90 days of checks.
CREATE TABLE days (
  service TEXT NOT NULL,
  day INTEGER NOT NULL,     -- (at + 10800) / 86400: a day in Riyadh time
  n INTEGER NOT NULL,       -- checks that day
  up INTEGER NOT NULL,      -- of them, the ones that worked
  PRIMARY KEY (service, day)
) WITHOUT ROWID;

INSERT INTO days (service, day, n, up)
  SELECT service, (at + 10800) / 86400, COUNT(*), SUM(ok) FROM checks GROUP BY 1, 2;

-- Only the failed checks, for the incidents list.
CREATE INDEX checks_failed ON checks (at) WHERE ok = 0;
