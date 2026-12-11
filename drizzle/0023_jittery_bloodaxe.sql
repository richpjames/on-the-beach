CREATE TABLE `music_item_notes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`music_item_id` integer NOT NULL,
	`position` integer NOT NULL,
	`kind` text NOT NULL,
	`text` text NOT NULL,
	`source_display_name` text,
	`source_url` text,
	`added_at` integer NOT NULL,
	FOREIGN KEY (`music_item_id`) REFERENCES `music_items`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_music_item_notes_music_item_id` ON `music_item_notes` (`music_item_id`,`position`);
--> statement-breakpoint
-- Existing composed blobs become a single 'user' entry — never guess-split
-- historical prose into its voices. Position 0 (the only entry); the item's
-- own creation time stands in for when the note was written.
INSERT INTO `music_item_notes` (`music_item_id`, `position`, `kind`, `text`, `added_at`)
SELECT `id`, 0, 'user', `notes`, `created_at`
FROM `music_items`
WHERE `notes` IS NOT NULL AND `notes` != '';