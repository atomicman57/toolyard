CREATE TABLE `secrets` (
	`workspace_id` text NOT NULL,
	`server_id` text NOT NULL,
	`field` text NOT NULL,
	`ciphertext` blob NOT NULL,
	`iv` blob NOT NULL,
	`wrapped_dek` blob NOT NULL,
	`wrap_iv` blob NOT NULL,
	`key_version` integer NOT NULL,
	`expires_at` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `server_id`, `field`),
	FOREIGN KEY (`workspace_id`,`server_id`) REFERENCES `servers`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "secrets_key_version" CHECK("secrets"."key_version" > 0)
);
--> statement-breakpoint
CREATE TABLE `servers` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`slug` text NOT NULL,
	`display_name` text NOT NULL,
	`transport` text NOT NULL,
	`url` text,
	`connector_id` text,
	`auth_kind` text NOT NULL,
	`enabled` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "servers_transport" CHECK("servers"."transport" in ('http','connector')),
	CONSTRAINT "servers_auth_kind" CHECK("servers"."auth_kind" in ('none','bearer','header','oauth')),
	CONSTRAINT "servers_enabled" CHECK("servers"."enabled" in (0,1)),
	CONSTRAINT "servers_endpoint" CHECK(("servers"."transport" = 'http' and "servers"."url" is not null and "servers"."connector_id" is null) or ("servers"."transport" = 'connector' and "servers"."url" is null and "servers"."connector_id" is not null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `servers_workspace_id_slug_unique` ON `servers` (`workspace_id`,`slug`);--> statement-breakpoint
CREATE TABLE `workspaces` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL
);
