CREATE TABLE `critical_attention_coverage` (
	`member_id` integer NOT NULL,
	`coverage_key` text NOT NULL,
	`notification_event_id` integer NOT NULL,
	`covered_at` text NOT NULL,
	PRIMARY KEY(`member_id`, `coverage_key`),
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`notification_event_id`) REFERENCES `notification_events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `critical_attention_coverage_event_idx` ON `critical_attention_coverage` (`notification_event_id`);--> statement-breakpoint
CREATE TABLE `member_foreground_presence` (
	`member_id` integer PRIMARY KEY NOT NULL,
	`last_foreground_at` text NOT NULL,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade
);
