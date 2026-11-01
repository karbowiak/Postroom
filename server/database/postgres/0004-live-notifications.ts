import { liveChannel } from '../../../shared/live'

export const liveNotificationsMigration = {
  id: '0004_live_notifications',
  sql: /*sql*/ `
 CREATE FUNCTION app.notify_live_event() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
   PERFORM pg_notify('${liveChannel}', json_build_object(
     'kind','event','accountId',NEW.account_id,'id',NEW.id)::text);
   RETURN NULL;
 END $$;
 CREATE TRIGGER live_event_notify AFTER INSERT ON app.live_events
 FOR EACH ROW EXECUTE FUNCTION app.notify_live_event();

 CREATE FUNCTION auth.notify_session_change() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
   IF TG_OP='DELETE' THEN
     PERFORM pg_notify('${liveChannel}', json_build_object('kind','session','hash',OLD.token_hash)::text);
   ELSE
     IF OLD.token_hash IS DISTINCT FROM NEW.token_hash THEN
       PERFORM pg_notify('${liveChannel}', json_build_object('kind','session','hash',OLD.token_hash)::text);
     END IF;
     PERFORM pg_notify('${liveChannel}', json_build_object('kind','session','hash',NEW.token_hash)::text);
   END IF;
   RETURN NULL;
 END $$;
 CREATE TRIGGER session_change_notify AFTER DELETE OR UPDATE ON auth.sessions
 FOR EACH ROW EXECUTE FUNCTION auth.notify_session_change();
 `,
} as const
