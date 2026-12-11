-- Custom SQL migration file, put your code below! --
-- Parts from before source positions (0012) take their current reading order as their source order.
UPDATE "audiobook_part" AS "part"
SET "source_position" = CASE
	WHEN "book"."part_order" = 'reversed'
		THEN (SELECT count(*) FROM "audiobook_part" AS "other" WHERE "other"."book_id" = "part"."book_id") + 1 - "part"."position"
	ELSE "part"."position"
END
FROM "audiobook" AS "book"
WHERE "book"."id" = "part"."book_id";
