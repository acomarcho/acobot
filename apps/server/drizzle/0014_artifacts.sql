CREATE TABLE `artifacts` (
	`id` text PRIMARY KEY NOT NULL,
	`chat_id` text NOT NULL,
	`path` text NOT NULL,
	`title` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`hash` text NOT NULL,
	`comments` text DEFAULT '[]' NOT NULL,
	FOREIGN KEY (`chat_id`) REFERENCES `chats`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `artifacts_path` ON `artifacts` (`chat_id`,`path`);