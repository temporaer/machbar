CREATE TABLE `mcp_client_reservations` (
	`issuer_url` text NOT NULL,
	`client_id` text NOT NULL,
	PRIMARY KEY(`issuer_url`, `client_id`)
);
--> statement-breakpoint
INSERT INTO `mcp_client_reservations` (`issuer_url`, `client_id`)
SELECT DISTINCT `issuer_url`, `client_id` FROM `mcp_agents`
WHERE `credential_type` = 'pocket_id' AND `issuer_url` IS NOT NULL AND `client_id` IS NOT NULL;
--> statement-breakpoint
UPDATE `mcp_agents` SET `revoked_at` = strftime('%Y-%m-%dT%H:%M:%fZ','now')
WHERE `credential_type` = 'pocket_id' AND `revoked_at` IS NULL AND EXISTS (
  SELECT 1 FROM `mcp_agents` AS `previous`
  WHERE `previous`.`credential_type` = 'pocket_id'
    AND `previous`.`issuer_url` = `mcp_agents`.`issuer_url`
    AND `previous`.`client_id` = `mcp_agents`.`client_id`
    AND `previous`.`id` <> `mcp_agents`.`id`
);
