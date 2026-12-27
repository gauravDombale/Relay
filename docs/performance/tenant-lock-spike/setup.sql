CREATE TABLE tenant_runtime(id int primary key, active int not null default 0) WITH (fillfactor=50);
CREATE TABLE runs(id int primary key, tenant_id int, seq bigint not null default 0, done int not null default 0) WITH (fillfactor=70);
CREATE TABLE tasks(id int primary key, run_id int, state text, fence bigint not null default 0, payload jsonb, updated_at timestamptz) WITH (fillfactor=70);
CREATE INDEX ON tasks(run_id);
CREATE TABLE events(run_id int, seq bigint, type text, payload jsonb, at timestamptz default clock_timestamp(), primary key(run_id,seq));
INSERT INTO tenant_runtime SELECT g,0 FROM generate_series(1,50) g;
INSERT INTO runs(id,tenant_id) SELECT g,1+g%50 FROM generate_series(1,20000) g;
INSERT INTO tasks SELECT g,1+(g-1)/5,'RUNNING',0,'{"a":1}',now() FROM generate_series(1,100000) g;
CREATE FUNCTION complete_first(t int, k int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r int := 1+(k-1)/5; s bigint; BEGIN
 PERFORM 1 FROM tenant_runtime WHERE id=t FOR UPDATE;
 UPDATE runs SET seq=seq+1,done=done+1 WHERE id=r RETURNING seq INTO s;
 UPDATE tasks SET fence=fence+1,updated_at=clock_timestamp() WHERE id=k;
 INSERT INTO events(run_id,seq,type,payload) VALUES(r,s,'TASK_SUCCEEDED','{"v":1}');
 UPDATE tenant_runtime SET active=active+1 WHERE id=t; END $$;
CREATE FUNCTION complete_last(t int, k int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE r int := 1+(k-1)/5; s bigint; BEGIN
 UPDATE runs SET seq=seq+1,done=done+1 WHERE id=r RETURNING seq INTO s;
 UPDATE tasks SET fence=fence+1,updated_at=clock_timestamp() WHERE id=k;
 INSERT INTO events(run_id,seq,type,payload) VALUES(r,s,'TASK_SUCCEEDED','{"v":1}');
 UPDATE tenant_runtime SET active=active+1 WHERE id=t; END $$;
CREATE FUNCTION complete_batch(t int, k0 int, n int) RETURNS void LANGUAGE plpgsql AS $$
DECLARE i int; r int; s bigint; BEGIN
 PERFORM 1 FROM tenant_runtime WHERE id=t FOR UPDATE;
 FOR i IN 0..n-1 LOOP r := 1+(k0-1)/5+i;
  UPDATE runs SET seq=seq+1,done=done+1 WHERE id=r RETURNING seq INTO s;
  UPDATE tasks SET fence=fence+1,updated_at=clock_timestamp() WHERE id=k0+i*5;
  INSERT INTO events(run_id,seq,type,payload) VALUES(r,s,'TASK_SUCCEEDED','{"v":1}');
 END LOOP;
 UPDATE tenant_runtime SET active=active+n WHERE id=t; END $$;
VACUUM ANALYZE;
