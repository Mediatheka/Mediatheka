-- Custom SQL migration file, put your code below! --
-- Deleting a channel used to leave its download queue rows behind. Ignored rows without a channel are those leftovers;
-- pending rows without one wait for a channel that is not indexed yet and stay.
DELETE FROM "download" WHERE "status" = 'ignore' AND NOT EXISTS (SELECT 1 FROM "channel" WHERE "channel"."id" = "download"."channel_id");
