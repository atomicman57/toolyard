CREATE TABLE `audit_events` (
	`workspace_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`id` text NOT NULL,
	`payload` text NOT NULL,
	`previous_hash` text NOT NULL,
	`hash` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `sequence`),
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "audit_positive_sequence" CHECK("audit_events"."sequence" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `audit_events_workspace_id_id_unique` ON `audit_events` (`workspace_id`,`id`);