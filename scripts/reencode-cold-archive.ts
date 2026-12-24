import "dotenv/config";
import { createHash } from "node:crypto";
import {
  ColdMessageArchiveService,
  verifyColdMessageChunk,
} from "../worker/ColdMessageArchiveService";
import { PostgresDatabase } from "../worker/database";

/**
 * Converts every cold chunk to the current codec. Each chunk is one transaction
 * that commits only if the payload PostgreSQL stored decodes to the original
 * records, so the first problem stops the run and leaves that chunk unchanged.
 * Afterwards the whole archive is compared with fingerprints taken beforehand.
 */
const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error("DATABASE_URL is required");
const database = new PostgresDatabase(databaseUrl);

async function fingerprintArchive() {
  const chunks = await database.query<{ id: string }>(
    "SELECT id FROM chat_message_cold_chunks ORDER BY period_start, first_timestamp, id",
  );
  const fingerprints = new Map<string, string>();
  let messages = 0;
  let bytes = 0;
  for (const { id } of chunks.rows) {
    const result = await database.query<{
      codec: string;
      sha256: string;
      message_count: string;
      uncompressed_bytes: string;
      payload: Buffer;
    }>(`
      SELECT codec, sha256, message_count, uncompressed_bytes, payload
      FROM chat_message_cold_chunks WHERE id = $1
    `, [id]);
    const chunk = result.rows[0];
    const records = await verifyColdMessageChunk(chunk.payload, {
      codec: chunk.codec,
      sha256: chunk.sha256,
      messageCount: Number(chunk.message_count),
      uncompressedBytes: Number(chunk.uncompressed_bytes),
    });
    fingerprints.set(id, createHash("sha256").update(JSON.stringify(records)).digest("hex"));
    messages += records.length;
    bytes += chunk.payload.length;
  }
  return { fingerprints, messages, bytes };
}

try {
  const before = await fingerprintArchive();
  console.log(`Before: ${before.fingerprints.size} chunks, ${before.messages} messages, ${before.bytes} bytes`);

  const service = new ColdMessageArchiveService(database);
  const total = await service.countReencodeCandidates();
  const converted = await service.reencodeChunks({
    onProgress: async (processed) => {
      if (processed % 100 === 0 || processed === total) {
        console.log(`Converted and verified ${processed}/${total}`);
      }
    },
  });

  const after = await fingerprintArchive();
  const changed = [...before.fingerprints].filter(
    ([id, fingerprint]) => after.fingerprints.get(id) !== fingerprint,
  );
  if (changed.length > 0) {
    throw new Error(
      `${changed.length} chunks differ from before the conversion: ` +
      changed.slice(0, 5).map(([id]) => id).join(", "),
    );
  }
  console.log(`After: ${after.fingerprints.size} chunks, ${after.messages} messages, ${after.bytes} bytes`);
  console.log(`${converted} chunks converted; every message is identical.`);
} finally {
  await database.close();
}
