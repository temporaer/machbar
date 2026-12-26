ALTER TABLE `mcp_agents` ADD `iat_not_before` integer;--> statement-breakpoint
ALTER TABLE `mcp_client_reservations` ADD `owner_member_id` integer;--> statement-breakpoint
UPDATE `mcp_client_reservations`
SET `owner_member_id` = (
	SELECT MIN(`member_id`)
	FROM `mcp_agents`
	WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
		AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
		AND `mcp_agents`.`credential_type` = 'pocket_id'
)
WHERE EXISTS (
	SELECT 1
	FROM `mcp_agents`
	WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
		AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
		AND `mcp_agents`.`credential_type` = 'pocket_id'
	GROUP BY `issuer_url`, `client_id`
	HAVING COUNT(DISTINCT `member_id`) = 1
);