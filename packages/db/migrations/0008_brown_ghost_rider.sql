CREATE TABLE `oauth_connections` (
	`workspace_id` text NOT NULL,
	`server_id` text NOT NULL,
	`issuer` text NOT NULL,
	`token_endpoint` text NOT NULL,
	`token_auth_method` text NOT NULL,
	`client_id` text NOT NULL,
	`registration` text NOT NULL,
	`resource` text,
	`scope` text,
	`connected_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `server_id`),
	FOREIGN KEY (`workspace_id`,`server_id`) REFERENCES `servers`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "oauth_connection_method" CHECK("oauth_connections"."token_auth_method" in ('none','client_secret_basic','client_secret_post')),
	CONSTRAINT "oauth_connection_registration" CHECK("oauth_connections"."registration" in ('static','metadata','dynamic')),
	CONSTRAINT "oauth_connection_https" CHECK("oauth_connections"."issuer" like 'https://%' and "oauth_connections"."token_endpoint" like 'https://%')
);
