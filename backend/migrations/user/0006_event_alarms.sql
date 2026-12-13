-- The alarm schedule (src/dav/alarms.rs): the event alerts due in the next weeks, one row per
-- occurrence and alert. The schedule is rebuilt when calendars change and as time moves on;
-- `fired_at` keeps an alert from firing twice across rebuilds.
CREATE TABLE event_alarms (
    -- The occurrence's ID and the alert's place in it: `12:2026-12-16T14:30:00#0`.
    key TEXT PRIMARY KEY,
    item_id INTEGER NOT NULL,
    -- When the alert fires and when its occurrence ends, in Unix milliseconds.
    fire_at INTEGER NOT NULL,
    ends_at INTEGER NOT NULL,
    -- The notice it shows: {"title", "body", "url"}.
    notice TEXT NOT NULL CHECK (json_valid(notice)),
    fired_at INTEGER
) WITHOUT ROWID;
CREATE INDEX event_alarms_due ON event_alarms(fire_at) WHERE fired_at IS NULL;

-- What the schedule was built from (the calendars and the time zone), and when.
CREATE TABLE event_alarm_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    fingerprint TEXT NOT NULL,
    built_at INTEGER NOT NULL
);
