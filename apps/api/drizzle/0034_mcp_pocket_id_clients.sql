CREATE TABLE `mcp_agent_audit` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`member_id` integer NOT NULL,
	`agent_id` integer,
	`client_id` text,
	`credential_type` text NOT NULL,
	`scope` text NOT NULL,
	`tool_name` text NOT NULL,
	`succeeded` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `mcp_agent_audit_created_at_idx` ON `mcp_agent_audit` (`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `mcp_agent_audit_member_idx` ON `mcp_agent_audit` (`member_id`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `mcp_agent_audit_agent_idx` ON `mcp_agent_audit` (`agent_id`,`created_at`,`id`);--> statement-breakpoint
CREATE TABLE `mcp_client_reservations` (
	`issuer_url` text NOT NULL,
	`client_id` text NOT NULL,
	PRIMARY KEY(`issuer_url`, `client_id`)
);
--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_mcp_agents` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`member_id` integer NOT NULL,
	`scope` text NOT NULL,
	`credential_type` text DEFAULT 'bearer' NOT NULL,
	`token_hash` text,
	`issuer_url` text,
	`client_id` text,
	`can_read` integer DEFAULT true NOT NULL,
	`can_write` integer DEFAULT true NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')) NOT NULL,
	`last_used_at` text,
	`revoked_at` text,
	FOREIGN KEY (`member_id`) REFERENCES `members`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_mcp_agents`("id", "name", "member_id", "scope", "credential_type", "token_hash", "can_read", "can_write", "created_at", "last_used_at", "revoked_at") SELECT "id", "name", "member_id", "scope", 'bearer', "token_hash", 1, 1, "created_at", "last_used_at", "revoked_at" FROM `mcp_agents`;--> statement-breakpoint
DROP TABLE `mcp_agents`;--> statement-breakpoint
ALTER TABLE `__new_mcp_agents` RENAME TO `mcp_agents`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_agents_token_hash_unique` ON `mcp_agents` (`token_hash`);--> statement-breakpoint
CREATE INDEX `mcp_agents_member_idx` ON `mcp_agents` (`member_id`);--> statement-breakpoint
CREATE INDEX `mcp_agents_active_idx` ON `mcp_agents` (`revoked_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `mcp_agents_active_client_idx` ON `mcp_agents` (`issuer_url`,`client_id`) WHERE credential_type = 'pocket_id' AND revoked_at IS NULL;