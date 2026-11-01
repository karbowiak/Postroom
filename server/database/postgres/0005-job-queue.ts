/**
 * One durable queue for background work. Jobs are infrastructure, not account data, so the table
 * sits outside the row-level-security `app` schema; payloads carry ids, never mail or credentials.
 */
export const jobQueueMigration = {
  id: '0005_job_queue',
  sql: /*sql*/ `
 CREATE SCHEMA IF NOT EXISTS queue;
 CREATE TABLE queue.jobs (
   id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
   name text NOT NULL,
   account_id uuid REFERENCES auth.accounts ON DELETE CASCADE,
   singleton_key text,
   payload jsonb NOT NULL DEFAULT '{}'::jsonb,
   priority integer NOT NULL DEFAULT 0,
   state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','done','failed','cancelled')),
   attempts integer NOT NULL DEFAULT 0,
   max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts > 0),
   run_at bigint NOT NULL,
   locked_until bigint,
   locked_by text,
   result jsonb,
   error text,
   created_at bigint NOT NULL,
   started_at bigint,
   finished_at bigint
 );
 -- At most one waiting copy per key; a running copy may coexist so new work is never lost.
 CREATE UNIQUE INDEX jobs_singleton_queued ON queue.jobs(singleton_key)
   WHERE state='queued' AND singleton_key IS NOT NULL;
 CREATE INDEX jobs_ready ON queue.jobs(priority DESC,run_at,id) WHERE state='queued';
 CREATE INDEX jobs_running_key ON queue.jobs(singleton_key) WHERE state='running';
 CREATE INDEX jobs_running_account ON queue.jobs(account_id) WHERE state='running';
 CREATE INDEX jobs_history ON queue.jobs(singleton_key,finished_at DESC) WHERE state IN ('done','failed');
 CREATE INDEX jobs_finished ON queue.jobs(finished_at) WHERE finished_at IS NOT NULL;

 CREATE FUNCTION queue.notify_jobs() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
   PERFORM pg_notify('postroom_queue','');
   RETURN NULL;
 END $$;
 CREATE TRIGGER jobs_notify AFTER INSERT OR UPDATE OF run_at ON queue.jobs
 FOR EACH STATEMENT EXECUTE FUNCTION queue.notify_jobs();
 `,
} as const
