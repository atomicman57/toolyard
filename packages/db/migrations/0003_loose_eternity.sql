-- D1 keeps foreign keys enabled. Back up children without an FK before rebuilding
-- their parent; otherwise DROP servers cascades and destroys vault envelopes.
CREATE TABLE `__secrets_backup` AS SELECT * FROM `secrets`;--> statement-breakpoint
DROP TABLE `secrets`;--> statement-breakpoint
CREATE TABLE `__new_servers` (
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
	CONSTRAINT "servers_transport" CHECK("__new_servers"."transport" in ('http','connector')),
	CONSTRAINT "servers_auth_kind" CHECK("__new_servers"."auth_kind" in ('none','bearer','header','oauth')),
	CONSTRAINT "servers_https" CHECK("__new_servers"."url" is null or "__new_servers"."url" like 'https://%'),
	CONSTRAINT "servers_enabled" CHECK("__new_servers"."enabled" in (0,1)),
	CONSTRAINT "servers_endpoint" CHECK(("__new_servers"."transport" = 'http' and "__new_servers"."url" is not null and "__new_servers"."connector_id" is null) or ("__new_servers"."transport" = 'connector' and "__new_servers"."url" is null and "__new_servers"."connector_id" is not null))
);
--> statement-breakpoint
INSERT INTO `__new_servers`("workspace_id", "id", "slug", "display_name", "transport", "url", "connector_id", "auth_kind", "enabled", "created_at") SELECT "workspace_id", "id", "slug", "display_name", "transport", "url", "connector_id", "auth_kind", "enabled", "created_at" FROM `servers`;--> statement-breakpoint
DROP TABLE `servers`;--> statement-breakpoint
ALTER TABLE `__new_servers` RENAME TO `servers`;--> statement-breakpoint
CREATE UNIQUE INDEX `servers_workspace_id_slug_unique` ON `servers` (`workspace_id`,`slug`);
--> statement-breakpoint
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
	`rotated_at` integer,
	PRIMARY KEY(`workspace_id`, `server_id`, `field`),
	FOREIGN KEY (`workspace_id`,`server_id`) REFERENCES `servers`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "secrets_ciphertext_blob" CHECK(typeof("secrets"."ciphertext") = 'blob'),
	CONSTRAINT "secrets_key_version" CHECK("secrets"."key_version" > 0),
	CONSTRAINT "secrets_iv_length" CHECK(typeof("secrets"."iv") = 'blob' and length("secrets"."iv") = 12),
	CONSTRAINT "secrets_wrap_iv_length" CHECK(typeof("secrets"."wrap_iv") = 'blob' and length("secrets"."wrap_iv") = 12),
	CONSTRAINT "secrets_wrapped_dek_length" CHECK(typeof("secrets"."wrapped_dek") = 'blob' and length("secrets"."wrapped_dek") = 48)
);
--> statement-breakpoint
INSERT INTO `secrets`("workspace_id", "server_id", "field", "ciphertext", "iv", "wrapped_dek", "wrap_iv", "key_version", "expires_at", "updated_at", "rotated_at") SELECT "workspace_id", "server_id", "field", "ciphertext", "iv", "wrapped_dek", "wrap_iv", "key_version", "expires_at", "updated_at", "rotated_at" FROM `__secrets_backup`;--> statement-breakpoint
DROP TABLE `__secrets_backup`;
