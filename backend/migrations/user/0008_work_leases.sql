-- Running work whose lease ran out, by kind, for a claim to take again (db::work::claim). With
-- work_due for queued work, a claim reads only the rows it takes. Before, its condition on either
-- state read every row of the kind under the write lock: with 70,000 embeddings queued, each claim
-- held up the mailbox's other writes.
CREATE INDEX work_leased ON work(kind, lease_until) WHERE state = 'running';
