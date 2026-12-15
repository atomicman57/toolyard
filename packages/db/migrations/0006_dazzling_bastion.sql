CREATE TABLE `tool_risks` (
	`workspace_id` text NOT NULL,
	`server_id` text NOT NULL,
	`name` text NOT NULL,
	`risk` text NOT NULL,
	PRIMARY KEY(`workspace_id`, `server_id`, `name`),
	FOREIGN KEY (`workspace_id`,`server_id`) REFERENCES `servers`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "tool_risk" CHECK("tool_risks"."risk" in ('read','write','destructive','money','message'))
);
