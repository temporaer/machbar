CREATE TABLE `responsibility_handoffs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`work_item_id` integer NOT NULL,
	`entity_type` text NOT NULL,
	`requester_member_id` integer NOT NULL,
	`recipient_member_id` integer NOT NULL,
	`status` text NOT NULL,
	`requested_at` text NOT NULL,
	`resolved_at` text,
	`resolved_by_member_id` integer,
	`revision_at_request` integer NOT NULL,
	`overdue_push_covered_at` text,
	`attention_acknowledged_at` text,
	FOREIGN KEY (`requester_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`recipient_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`resolved_by_member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `responsibility_handoffs_recipient_idx` ON `responsibility_handoffs` (`recipient_member_id`,`status`,`requested_at`);--> statement-breakpoint
CREATE INDEX `responsibility_handoffs_requester_idx` ON `responsibility_handoffs` (`requester_member_id`,`status`,`requested_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `responsibility_handoffs_one_pending_per_item` ON `responsibility_handoffs` (`work_item_id`) WHERE "responsibility_handoffs"."status" = 'pending';