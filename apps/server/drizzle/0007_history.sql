-- `history` makes past chats searchable (see history.ts): the newest copy of each item, as words, under the seq of
-- the event that holds it. The triggers keep it that way as `events` grows; the INSERT fills it from what is there.
-- Finds the copy of an item saved before, so the triggers do not read a whole chat each time.
CREATE INDEX `events_item` ON `events` (`chat_id`, json_extract(`item`, '$.id'));--> statement-breakpoint
-- Words match their other forms too (restart, restarted).
CREATE VIRTUAL TABLE `history` USING fts5(`chat_id` UNINDEXED, `text`, tokenize = 'porter unicode61');--> statement-breakpoint
-- What of an item is searched: what a message, notice or error says; a tool's name, what it worked on, and its output.
CREATE VIEW `event_text` AS SELECT `seq`, `chat_id`, `item`,
  CASE json_extract(`item`, '$.kind')
    WHEN 'tool' THEN concat_ws(char(10), json_extract(`item`, '$.name'), json_extract(`item`, '$.detail'), json_extract(`item`, '$.output'))
    ELSE json_extract(`item`, '$.text')
  END AS `text`
FROM `events`;--> statement-breakpoint
CREATE TRIGGER `history_add` AFTER INSERT ON `events` BEGIN
  DELETE FROM `history` WHERE rowid = (
    SELECT `seq` FROM `events`
    WHERE `chat_id` = new.`chat_id` AND json_extract(`item`, '$.id') = json_extract(new.`item`, '$.id') AND `seq` < new.`seq`
    ORDER BY `seq` DESC LIMIT 1
  );
  INSERT INTO `history` (rowid, `chat_id`, `text`)
    SELECT `seq`, `chat_id`, `text` FROM `event_text` WHERE `seq` = new.`seq` AND `text` <> '';
END;--> statement-breakpoint
CREATE TRIGGER `history_remove` AFTER DELETE ON `events` BEGIN
  DELETE FROM `history` WHERE rowid = old.`seq`;
END;--> statement-breakpoint
INSERT INTO `history` (rowid, `chat_id`, `text`)
  SELECT `seq`, `chat_id`, `text` FROM (
    SELECT `seq`, `chat_id`, `text`,
      row_number() OVER (PARTITION BY `chat_id`, json_extract(`item`, '$.id') ORDER BY `seq` DESC) AS `newest`
    FROM `event_text`
  )
  WHERE `newest` = 1 AND `text` <> '';
