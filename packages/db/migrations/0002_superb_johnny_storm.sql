CREATE TABLE `agents` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	`key_hash` text NOT NULL,
	`key_prefix` text NOT NULL,
	`created_at` integer NOT NULL,
	`revoked_at` integer,
	PRIMARY KEY(`workspace_id`, `id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agents_prefix" CHECK(length("agents"."key_prefix") = 12),
	CONSTRAINT "agents_hash" CHECK(length("agents"."key_hash") = 64 and "agents"."key_hash" not glob '*[^0-9a-f]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `agents_workspace_id_key_hash_unique` ON `agents` (`workspace_id`,`key_hash`);