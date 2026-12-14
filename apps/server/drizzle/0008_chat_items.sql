CREATE TABLE `chat_items` (
	`first_seq` integer PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`id` text NOT NULL,
	`seq` integer NOT NULL,
	`at` integer NOT NULL,
	`kind` text NOT NULL,
	`parent` text,
	`pending` integer NOT NULL,
	`brief` text NOT NULL,
	FOREIGN KEY (`chat_id`) REFERENCES `chats`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `chat_items_id` ON `chat_items` (`chat_id`,`id`);--> statement-breakpoint
CREATE INDEX `chat_items_page` ON `chat_items` (`chat_id`,`parent`,`at`);--> statement-breakpoint
CREATE INDEX `chat_items_pending` ON `chat_items` (`chat_id`) WHERE pending = 1;--> statement-breakpoint
CREATE INDEX `chat_items_kind` ON `chat_items` (`chat_id`,`kind`,`parent`,`at`);
--> statement-breakpoint
-- Preserve the event log for OpenCode and keep large output out of list reads.
CREATE VIEW chat_briefs AS
SELECT seq AS first_seq, chat_id, item ->> 'id' AS id, seq, item ->> 'at' AS at,
       item ->> 'kind' AS kind, item ->> 'parent' AS parent,
       CASE WHEN item ->> 'state' IN ('pending','running') OR item ->> '$.ask.state' = 'pending' THEN 1 ELSE 0 END AS pending,
       CASE WHEN item ->> 'kind' = 'tool' AND length(item ->> 'output') > 0
            THEN json_set(item, '$.output', '', '$.hasOutput', json('true')) ELSE item END AS brief
FROM events;
--> statement-breakpoint
INSERT INTO chat_items SELECT * FROM chat_briefs ORDER BY seq
ON CONFLICT(chat_id,id) DO UPDATE SET seq=excluded.seq, at=excluded.at, kind=excluded.kind,
  parent=excluded.parent, pending=excluded.pending, brief=excluded.brief;
--> statement-breakpoint
CREATE TRIGGER chat_item_added AFTER INSERT ON events BEGIN
  INSERT INTO chat_items SELECT * FROM chat_briefs WHERE seq = NEW.seq
  ON CONFLICT(chat_id,id) DO UPDATE SET seq=excluded.seq, at=excluded.at, kind=excluded.kind,
    parent=excluded.parent, pending=excluded.pending, brief=excluded.brief;
END;
--> statement-breakpoint
-- The bot's history table includes command logs and stems English words. The picker searches just
-- messages, with prefix indexes for the first letters someone types.
CREATE VIRTUAL TABLE message_search USING fts5(body, prefix='1 2 3');
--> statement-breakpoint
INSERT INTO message_search(rowid,body)
SELECT first_seq, brief ->> 'text' FROM chat_items WHERE kind='message' AND parent IS NULL;
--> statement-breakpoint
CREATE TRIGGER message_added AFTER INSERT ON chat_items WHEN NEW.kind='message' AND NEW.parent IS NULL BEGIN
  INSERT INTO message_search(rowid,body) VALUES(NEW.first_seq,NEW.brief ->> 'text');
END;
--> statement-breakpoint
CREATE TRIGGER message_changed AFTER UPDATE ON chat_items WHEN OLD.kind='message' OR NEW.kind='message' BEGIN
  DELETE FROM message_search WHERE rowid=OLD.first_seq;
  INSERT INTO message_search(rowid,body) SELECT NEW.first_seq,NEW.brief ->> 'text' WHERE NEW.kind='message' AND NEW.parent IS NULL;
END;
--> statement-breakpoint
CREATE TRIGGER message_deleted AFTER DELETE ON chat_items WHEN OLD.kind='message' BEGIN
  DELETE FROM message_search WHERE rowid=OLD.first_seq;
END;
