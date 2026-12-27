CREATE TABLE `member_foreground_presence` (
	`member_id` integer PRIMARY KEY NOT NULL,
	`last_foreground_at` text NOT NULL,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade
);
