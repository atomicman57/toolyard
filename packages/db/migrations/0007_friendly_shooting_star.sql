CREATE TABLE `owner_sessions` (
	`workspace_id` text NOT NULL,
	`id_hash` text NOT NULL,
	`credential_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `id_hash`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "owner_session_hash" CHECK(length("owner_sessions"."id_hash") = 64 and "owner_sessions"."id_hash" not glob '*[^0-9a-f]*')
);
