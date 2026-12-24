-- Every external ID already lives in its chunk's payload. Duplicate checks find
-- the chunks around a message's timestamp, so this second copy and its GIN
-- index (nearly as large as the chunks themselves) are no longer read.
DROP FUNCTION IF EXISTS find_cold_message_chunk(uuid);
DROP FUNCTION IF EXISTS find_cold_message_chunks(uuid[]);
DROP TABLE IF EXISTS chat_message_cold_chunk_keys;
