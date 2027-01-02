CREATE TABLE `context_notification_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`notification_event_id` integer NOT NULL,
	`push_subscription_id` integer NOT NULL,
	`delivered_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	FOREIGN KEY (`notification_event_id`) REFERENCES `notification_events`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `context_notification_deliveries_event_subscription_idx` ON `context_notification_deliveries` (`notification_event_id`,`push_subscription_id`);--> statement-breakpoint
ALTER TABLE `notification_events` ADD `context_retired_at` text;--> statement-breakpoint
ALTER TABLE `push_subscriptions` ADD `context_event_cutoff` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
INSERT INTO `context_notification_deliveries` (`id`, `notification_event_id`, `push_subscription_id`, `delivered_at`)
SELECT d.`id`, d.`notification_event_id`, d.`push_subscription_id`, d.`delivered_at`
FROM `notification_deliveries` d JOIN `notification_events` e ON e.`id` = d.`notification_event_id`
WHERE e.`kind` = 'context_entered';--> statement-breakpoint
DELETE FROM `notification_deliveries` WHERE `notification_event_id` IN (
  SELECT `id` FROM `notification_events` WHERE `kind` = 'context_entered'
);