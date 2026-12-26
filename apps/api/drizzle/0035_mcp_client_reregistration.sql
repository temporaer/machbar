ALTER TABLE `mcp_agents` ADD `iat_not_before` integer;--> statement-breakpoint
ALTER TABLE `mcp_client_reservations` ADD `owner_member_id` integer;--> statement-breakpoint
UPDATE `mcp_client_reservations`
SET `owner_member_id` = (
	SELECT `member_id`
	FROM `mcp_agents`
	WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
		AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
		AND `mcp_agents`.`credential_type` = 'pocket_id'
	ORDER BY `id`
	LIMIT 1
)
WHERE EXISTS (
	SELECT 1
	FROM `mcp_agents`
	WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
		AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
		AND `mcp_agents`.`credential_type` = 'pocket_id'
);