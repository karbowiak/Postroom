#!/bin/sh
set -eu

psql --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 \
  --set app_password="$POSTROOM_DATABASE_PASSWORD" <<'SQL'
BEGIN;
SET LOCAL pg_stat_statements.track_utility=off;
SELECT set_config('postroom.application_password', :'app_password', true) AS private_value \gset
\i /usr/local/share/postroom/access.sql
COMMIT;
SQL
