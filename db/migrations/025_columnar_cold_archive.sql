-- Allow the columnar v5 codec. Existing v3 chunks stay valid and readable; the
-- re-encode job converts them one at a time, each verified before it commits.
ALTER TABLE chat_message_cold_chunks
  DROP CONSTRAINT chat_message_cold_chunks_codec_check;
ALTER TABLE chat_message_cold_chunks
  ADD CONSTRAINT chat_message_cold_chunks_codec_check CHECK (codec IN (
    'brotli-canonical-v1', 'brotli-canonical-v2', 'brotli-positional-v3',
    'brotli-columnar-v5'
  ));

-- Payloads are already compressed: skip PostgreSQL's own attempt on new values.
ALTER TABLE chat_message_cold_chunks ALTER COLUMN payload SET STORAGE EXTERNAL;
