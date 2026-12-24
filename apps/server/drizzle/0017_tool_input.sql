-- Keep long commands out of list reads too, the way large output already is.
DROP VIEW chat_briefs;
--> statement-breakpoint
CREATE VIEW chat_briefs AS
SELECT seq AS first_seq, chat_id, item ->> 'id' AS id, seq, item ->> 'at' AS at,
       item ->> 'kind' AS kind, item ->> 'parent' AS parent,
       CASE WHEN item ->> 'state' IN ('pending','running') OR item ->> '$.ask.state' = 'pending' THEN 1 ELSE 0 END AS pending,
       CASE WHEN item ->> 'kind' = 'tool' THEN json_patch(item, json_object(
              'input', NULL,
              'hasInput', CASE WHEN item ->> 'input' IS NOT NULL THEN json('true') END,
              'output', '',
              'hasOutput', CASE WHEN length(item ->> 'output') > 0 THEN json('true') END))
            ELSE item END AS brief
FROM events;
