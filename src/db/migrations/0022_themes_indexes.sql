CREATE INDEX `idx_themes_community_id` ON `themes` (`community_id`);--> statement-breakpoint
CREATE INDEX `idx_themes_active` ON `themes` (`active`);--> statement-breakpoint
CREATE INDEX `idx_themes_name` ON `themes` (`name`);--> statement-breakpoint
CREATE INDEX `idx_themes_community_active` ON `themes` (`community_id`,`active`);