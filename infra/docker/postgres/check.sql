-- Reads what pgBackRest says about its backups, and writes one line for each problem.
-- Needed because `pgbackrest verify` ends with success whatever it finds, and says nothing about a
-- file of the log that is missing. Called by relay-backup, which fills the variables.
\set ON_ERROR_STOP 1
\set info `cat "$WORK/info"`
\set files `cat "$WORK/files"`
\set report `cat "$WORK/report"`
WITH backups AS (
  SELECT b ->> 'label' AS label, (b ->> 'error')::boolean AS error,
    b #>> '{archive,start}' AS first_file
  FROM jsonb_array_elements(:'info'::jsonb) s CROSS JOIN jsonb_array_elements(s -> 'backup') b
), reported AS (
  SELECT m[1] AS label, m[2] AS status
  FROM regexp_matches(:'report', 'backup: (\S+), status: ([^,\n]+)', 'g') m
), files AS (
  -- The name is the timeline and the number of the file, each part in hexadecimal. 256 files make
  -- one `log`, because each has 16 MB.
  SELECT DISTINCT ('x' || left(name, 8))::bit(32)::bigint AS timeline,
    ('x' || substr(name, 9, 8))::bit(32)::bigint * 256
      + ('x' || substr(name, 17, 8))::bit(32)::bigint AS number
  FROM regexp_matches(:'files', '([0-9A-F]{24})-[0-9a-f]{40}', 'g') m CROSS JOIN LATERAL (SELECT m[1] AS name) n
), ordered AS (
  SELECT timeline, number, lag(number) OVER (ORDER BY timeline, number) AS before,
    lag(timeline) OVER (ORDER BY timeline, number) AS timeline_before
  FROM files
  WHERE number >= (SELECT min(('x' || substr(first_file, 9, 8))::bit(32)::bigint * 256
      + ('x' || substr(first_file, 17, 8))::bit(32)::bigint) FROM backups)
)
SELECT 'backup ' || b.label || ': ' || coalesce(r.status, 'not checked')
FROM backups b LEFT JOIN reported r USING (label) WHERE r.status IS DISTINCT FROM 'valid'
UNION ALL
SELECT 'backup ' || label || ': the database had damaged pages' FROM backups WHERE error
UNION ALL
SELECT 'backup ' || label || ': its first file of the log is missing' FROM backups
WHERE NOT EXISTS (
  SELECT 1 FROM regexp_matches(:'files', first_file || '-[0-9a-f]{40}'))
UNION ALL
-- A restore starts a new timeline at the file where the old one was left, so there is no gap.
SELECT (number - before - 1) || ' file(s) of the log are missing on timeline ' || timeline
FROM ordered WHERE number > before + 1
UNION ALL
SELECT 'the log: ' || btrim(line)
FROM regexp_split_to_table(:'report', '\n') line WHERE line ~ '(missing|invalid|other): [1-9]'
UNION ALL
SELECT 'pgBackRest reports: ' || btrim(line)
FROM regexp_split_to_table(:'report', '\n') line WHERE line ~ 'status: error|No usable';
