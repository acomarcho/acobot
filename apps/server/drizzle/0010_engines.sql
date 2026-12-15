ALTER TABLE `automations` ADD `engine` text DEFAULT 'opencode' NOT NULL;--> statement-breakpoint
ALTER TABLE `chats` ADD `brief` text;--> statement-breakpoint
ALTER TABLE `chats` ADD `pending` text;--> statement-breakpoint
ALTER TABLE `chats` ADD `engine` text DEFAULT 'opencode' NOT NULL;