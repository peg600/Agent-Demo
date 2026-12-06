ALTER TABLE "app"."auctions" DROP CONSTRAINT "auctions_category";--> statement-breakpoint
ALTER TABLE "app"."auction_events" ALTER COLUMN "preview_starts_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."auction_events" ALTER COLUMN "preview_ends_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."auctions" ALTER COLUMN "hall" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."auctions" ALTER COLUMN "lot_count" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "app"."auctions" ADD CONSTRAINT "auctions_category" CHECK ("app"."auctions"."category" in ('painting', 'porcelain', 'jewelry', 'wine', 'books', 'contemporary', 'other'));