/**
 * Event places: the geocoder results for calendar event locations, one row per normalized location
 * text and user. A row with found=false records that the geocoder has no match, so the same text is
 * never looked up twice. The cache belongs to each user under row-level security: a shared cache
 * would let one user learn from timing which places another user has on a calendar.
 */
export const eventPlacesMigration = {
  id: '0017_event_places',
  sql: /*sql*/ `
 CREATE TABLE app.event_places (
   account_id uuid NOT NULL DEFAULT app.current_account() REFERENCES auth.accounts ON DELETE CASCADE,
   query text NOT NULL,
   found boolean NOT NULL,
   lat double precision,
   lon double precision,
   south double precision,
   north double precision,
   west double precision,
   east double precision,
   created_at bigint NOT NULL,
   PRIMARY KEY (account_id,query),
   CHECK (NOT found OR num_nulls(lat,lon,south,north,west,east)=0)
 );
 ALTER TABLE app.event_places ENABLE ROW LEVEL SECURITY;
 ALTER TABLE app.event_places FORCE ROW LEVEL SECURITY;
 CREATE POLICY account_isolation ON app.event_places
   USING (account_id=(SELECT app.current_account())) WITH CHECK (account_id=(SELECT app.current_account()));
 `,
} as const
