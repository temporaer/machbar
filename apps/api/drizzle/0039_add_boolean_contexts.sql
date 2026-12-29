ALTER TABLE `physical_contexts` ADD `kind` text DEFAULT 'zone' NOT NULL;--> statement-breakpoint
ALTER TABLE `physical_contexts` ADD `applicability` text DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE `physical_contexts` ADD `person_external_id` text;--> statement-breakpoint
ALTER TABLE `physical_contexts` ADD `notify_on_available` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `physical_contexts` ADD `state` text DEFAULT 'unknown' NOT NULL;--> statement-breakpoint
ALTER TABLE `physical_contexts` ADD `observed_at` text;--> statement-breakpoint
UPDATE `physical_contexts` SET `notify_on_available` = false WHERE `external_id` = 'zone.home' AND `kind` = 'zone';