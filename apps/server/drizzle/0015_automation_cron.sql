ALTER TABLE `automations` RENAME COLUMN "time" TO "cron";--> statement-breakpoint
-- '09:05' on days [0,6], counted from Monday, becomes '5 9 * * 1,0'.
UPDATE `automations` SET `cron` = CAST(substr(`cron`, 4, 2) AS INTEGER) || ' ' || CAST(substr(`cron`, 1, 2) AS INTEGER) || ' * * ' ||
	(SELECT group_concat((`value` + 1) % 7) FROM json_each(`days`));--> statement-breakpoint
ALTER TABLE `automations` DROP COLUMN `days`;