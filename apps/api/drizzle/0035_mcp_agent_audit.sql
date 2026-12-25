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
CREATE INDEX `mcp_agent_audit_agent_idx` ON `mcp_agent_audit` (`agent_id`,`created_at`,`id`);