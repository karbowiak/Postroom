export const tagPriorityMigration = {
  id: '0021_tag_priority',
  sql: /*sql*/ `
 ALTER TABLE app.mail_tags ADD COLUMN IF NOT EXISTS priority integer;

 DO $priority$
 DECLARE
   owner_id uuid;
   previous_account text := current_setting('postroom.account_id', true);
 BEGIN
   FOR owner_id IN SELECT id FROM auth.accounts LOOP
     PERFORM set_config('postroom.account_id', owner_id::text, true);
     UPDATE app.mail_tags AS tag
     SET priority = preset.priority
     FROM (VALUES
       ('action needed',220), ('security',210), ('bills',200), ('deliveries',190),
       ('government',180), ('health',170), ('travel',160), ('events',150),
       ('contracts',140), ('jobs',130), ('home',120), ('education',110),
       ('personal',100), ('work',90), ('subscriptions',80), ('purchases',70),
       ('finance',60), ('developer',50), ('notifications',40), ('social',30),
       ('newsletters',20), ('promotions',10)
     ) AS preset(name,priority)
     WHERE tag.account_id=owner_id AND tag.priority IS NULL AND lower(tag.name::text)=preset.name;

     WITH custom AS (
       SELECT id, -(row_number() OVER (ORDER BY id)-1)*10 AS priority
       FROM app.mail_tags WHERE account_id=owner_id AND priority IS NULL
     )
     UPDATE app.mail_tags AS tag SET priority=custom.priority FROM custom
     WHERE tag.account_id=owner_id AND tag.id=custom.id AND tag.priority IS NULL;

     IF EXISTS (SELECT 1 FROM app.mail_tags WHERE account_id=owner_id AND priority IS NULL) THEN
       RAISE EXCEPTION 'Tag priority backfill incomplete for account %', owner_id;
     END IF;
   END LOOP;
   PERFORM set_config('postroom.account_id', coalesce(previous_account,''), true);
 END
 $priority$;

 ALTER TABLE app.mail_tags ALTER COLUMN priority SET DEFAULT 0, ALTER COLUMN priority SET NOT NULL;
 `,
} as const
