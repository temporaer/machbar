ALTER TABLE `mcp_client_reservations` ADD `last_observed_at` integer;--> statement-breakpoint
ALTER TABLE `mcp_client_reservations` ADD `last_accepted_iat` integer;--> statement-breakpoint
UPDATE `mcp_client_reservations`
SET `last_observed_at` = (
	SELECT MAX(`observed_at`)
	FROM (
		SELECT CAST(strftime('%s', `created_at`) AS INTEGER) AS `observed_at`
		FROM `mcp_agents`
		WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
			AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
		UNION ALL
		SELECT CAST(strftime('%s', `last_used_at`) AS INTEGER)
		FROM `mcp_agents`
		WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
			AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
			AND `last_used_at` IS NOT NULL
		UNION ALL
		SELECT CAST(strftime('%s', `revoked_at`) AS INTEGER)
		FROM `mcp_agents`
		WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
			AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
			AND `revoked_at` IS NOT NULL
	)
);--> statement-breakpoint
UPDATE `mcp_client_reservations`
SET `last_accepted_iat` = (
	SELECT MAX(`issued_at_ceiling`)
	FROM (
		SELECT MAX(
			COALESCE(CAST(strftime('%s', `last_used_at`) AS INTEGER) + 60, 0),
			COALESCE(`iat_not_before`, 0)
		) AS `issued_at_ceiling`
		FROM `mcp_agents`
		WHERE `mcp_agents`.`issuer_url` = `mcp_client_reservations`.`issuer_url`
			AND `mcp_agents`.`client_id` = `mcp_client_reservations`.`client_id`
	)
);