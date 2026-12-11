-- Custom SQL migration file, put your code below! --
-- Books from before unfinished downloads (0009) are already in the library.
UPDATE "audiobook" SET "published" = true;
