CREATE TABLE `server_health` (
	`workspace_id` text NOT NULL,
	`server_id` text NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`status` text NOT NULL,
	`checked_at` integer NOT NULL,
	`open_until` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`workspace_id`, `server_id`),
	FOREIGN KEY (`workspace_id`,`server_id`) REFERENCES `servers`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "health_status" CHECK("server_health"."status" in ('up','degraded','down')),
	CONSTRAINT "health_failures" CHECK("server_health"."failures" >= 0)
);
--> statement-breakpoint
CREATE TABLE `tool_catalog` (
	`workspace_id` text NOT NULL,
	`server_id` text NOT NULL,
	`name` text NOT NULL,
	`fingerprint` text NOT NULL,
	`definition` text NOT NULL,
	`approved_fingerprint` text,
	`approved_definition` text,
	`present` integer DEFAULT 1 NOT NULL,
	PRIMARY KEY(`workspace_id`, `server_id`, `name`),
	FOREIGN KEY (`workspace_id`,`server_id`) REFERENCES `servers`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "catalog_presence" CHECK("tool_catalog"."present" in (0,1))
);
--> statement-breakpoint
CREATE TABLE `tool_versions` (
	`workspace_id` text NOT NULL,
	`server_id` text NOT NULL,
	`name` text NOT NULL,
	`fingerprint` text NOT NULL,
	`definition` text NOT NULL,
	`observed_at` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `server_id`, `name`, `fingerprint`),
	FOREIGN KEY (`workspace_id`,`server_id`) REFERENCES `servers`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
