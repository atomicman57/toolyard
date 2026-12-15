CREATE TABLE `agent_profiles` (
	`workspace_id` text NOT NULL,
	`agent_id` text NOT NULL,
	`profile_id` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `agent_id`, `profile_id`),
	FOREIGN KEY (`workspace_id`,`agent_id`) REFERENCES `agents`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`,`profile_id`) REFERENCES `profiles`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `profile_rules` (
	`workspace_id` text NOT NULL,
	`profile_id` text NOT NULL,
	`id` text NOT NULL,
	`server_glob` text NOT NULL,
	`tool_glob` text NOT NULL,
	`effect` text NOT NULL,
	`priority` integer NOT NULL,
	PRIMARY KEY(`workspace_id`, `profile_id`, `id`),
	FOREIGN KEY (`workspace_id`,`profile_id`) REFERENCES `profiles`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "rule_effect" CHECK("profile_rules"."effect" in ('allow','deny','approve')),
	CONSTRAINT "rule_priority" CHECK("profile_rules"."priority" between 0 and 1000 and typeof("profile_rules"."priority") = 'integer')
);
--> statement-breakpoint
CREATE TABLE `profiles` (
	`workspace_id` text NOT NULL,
	`id` text NOT NULL,
	`name` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `id`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action
);
