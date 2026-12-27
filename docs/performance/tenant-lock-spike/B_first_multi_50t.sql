\set t random(1,50)
\set k random(1,100000)
\set r 1+(:k-1)/5
BEGIN;
\sleep 500 us
SELECT 1 FROM tenant_runtime WHERE id=:t FOR UPDATE;
\sleep 500 us
UPDATE runs SET seq=seq+1,done=done+1 WHERE id=:r RETURNING seq AS s \gset
\sleep 500 us
UPDATE tasks SET fence=fence+1,updated_at=clock_timestamp() WHERE id=:k;
\sleep 500 us
INSERT INTO events(run_id,seq,type,payload) VALUES(:r,:s,'TASK_SUCCEEDED','{"v":1}');
\sleep 500 us
UPDATE tenant_runtime SET active=active+1 WHERE id=:t;
\sleep 500 us
COMMIT;
