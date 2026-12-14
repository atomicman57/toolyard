PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_secrets` (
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
	CONSTRAINT "secrets_key_version" CHECK("__new_secrets"."key_version" > 0),
	CONSTRAINT "secrets_iv_length" CHECK(length("__new_secrets"."iv") = 12),
	CONSTRAINT "secrets_wrap_iv_length" CHECK(length("__new_secrets"."wrap_iv") = 12),
	CONSTRAINT "secrets_wrapped_dek_length" CHECK(length("__new_secrets"."wrapped_dek") = 48)
);
--> statement-breakpoint
INSERT INTO `__new_secrets`("workspace_id", "server_id", "field", "ciphertext", "iv", "wrapped_dek", "wrap_iv", "key_version", "expires_at", "updated_at", "rotated_at") SELECT "workspace_id", "server_id", "field", "ciphertext", "iv", "wrapped_dek", "wrap_iv", "key_version", "expires_at", "updated_at", NULL FROM `secrets`;--> statement-breakpoint
DROP TABLE `secrets`;--> statement-breakpoint
ALTER TABLE `__new_secrets` RENAME TO `secrets`;--> statement-breakpoint
PRAGMA foreign_keys=ON;