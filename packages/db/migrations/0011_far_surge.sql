CREATE TABLE `owner_challenges` (
	`workspace_id` text NOT NULL,
	`id_hash` text NOT NULL,
	`credential_id` text NOT NULL,
	`challenge` text NOT NULL,
	`purpose` text NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `id_hash`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "challenge_purpose" CHECK("owner_challenges"."purpose" in ('registration','authentication'))
);
--> statement-breakpoint
CREATE TABLE `owner_passkeys` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`credential_id` text NOT NULL,
	`public_key` blob NOT NULL,
	`counter` integer NOT NULL,
	`transports` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
