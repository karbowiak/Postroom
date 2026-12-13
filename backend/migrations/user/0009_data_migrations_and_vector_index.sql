-- Data migrations: work over a mailbox's existing data that runs when Postroom starts, before it
-- serves (src/upgrade.rs). Each step runs once; a step that was interrupted runs again.
CREATE TABLE data_migrations (
    name TEXT PRIMARY KEY NOT NULL,
    completed_at INTEGER NOT NULL
) WITHOUT ROWID;

-- The vector index of semantic search (src/search_ai/vectors.rs): the embedding generation and
-- width that the sqlite-vec table `embedding_bits` covers. The table and its triggers are made
-- at run time, as their width is the embedding model's.
CREATE TABLE embedding_index (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    generation INTEGER NOT NULL,
    dims INTEGER NOT NULL CHECK (dims > 0 AND dims % 8 = 0)
);

-- A mailbox without stored embeddings (every new one) has nothing to add to the index: its first
-- embedding makes it, and the triggers fill it from there.
INSERT INTO data_migrations(name, completed_at)
    SELECT 'vector-index', unixepoch() WHERE NOT EXISTS (SELECT 1 FROM embeddings);
