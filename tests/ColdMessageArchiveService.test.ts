import { createHash } from "node:crypto";
import { brotliCompress } from "node:zlib";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  ColdMessageArchiveService,
  encodeColdMessageChunk,
  verifyColdMessageChunk,
  type ArchivedMessageRow,
} from "../worker/ColdMessageArchiveService";
import { readerFromRecords, type ColdChunkReader } from "../worker/ColdMessageCodecV5";

const compress = promisify(brotliCompress);
const previousCacheChunks = process.env.COLD_ARCHIVE_CACHE_MAX_CHUNKS;

afterEach(() => {
  if (previousCacheChunks === undefined) delete process.env.COLD_ARCHIVE_CACHE_MAX_CHUNKS;
  else process.env.COLD_ARCHIVE_CACHE_MAX_CHUNKS = previousCacheChunks;
});

const record: ArchivedMessageRow = {
  id: "08f60902-e148-41c7-93e1-11a2f868c097",
  channel_id: "a143bc00-cf84-4b12-9bc1-f72b89fab131",
  platform: "twitch",
  external_message_id: "95125038-6137-4222-8920-3dbd8a7dce30",
  event_notification_id: "2c497447-cf8a-47bc-b5b4-f9fc23bfed5d",
  external_channel_id: "100",
  channel_name: "channel",
  sender_id: "200",
  sender_username: "viewer",
  sender_display_name: "Viewer",
  message_text: "hello archive",
  has_images: false,
  image_urls: [],
  image_index_version: 1,
  gallery_channel_id: null,
  timestamp: 1_700_000_000_000,
  badges: [],
  user_color: null,
  is_broadcaster: false,
  is_moderator: false,
  is_subscriber: false,
  is_vip: false,
  message_type: "text",
  metadata: { fragments: [{ type: "text", text: "hello archive" }] },
  hidden_image_urls: [],
  deleted_at: null,
  created_at: 1_700_000_000_010,
};

describe("cold canonical message archives", () => {
  it("round-trips every canonical field through a verified chunk", async () => {
    const encoded = await encodeColdMessageChunk([record, {
      ...record,
      id: "58ac5380-00e3-4f9a-818b-e01a560fa79a",
      external_message_id: "b097dcb5-03ac-4f59-9975-928f9310a32f",
      message_text: "second message",
    }]);

    await expect(verifyColdMessageChunk(encoded.payload, {
      codec: encoded.codec,
      sha256: encoded.sha256,
      messageCount: 2,
      uncompressedBytes: encoded.uncompressedBytes,
    })).resolves.toEqual([
      record,
      expect.objectContaining({ message_text: "second message" }),
    ]);
    expect(encoded.compressedBytes).toBeLessThan(encoded.uncompressedBytes);
  });

  it("rejects corrupted canonical archive manifests", async () => {
    const encoded = await encodeColdMessageChunk([record]);

    await expect(verifyColdMessageChunk(encoded.payload, {
      codec: encoded.codec,
      sha256: "f".repeat(64),
      messageCount: 1,
      uncompressedBytes: encoded.uncompressedBytes,
    })).rejects.toThrow("checksum");
  });

  it("continues to decode legacy newline-delimited v1/v2 chunks", async () => {
    const uncompressed = Buffer.from(JSON.stringify(record));
    const payload = await compress(uncompressed);

    await expect(verifyColdMessageChunk(payload, {
      codec: "brotli-canonical-v2",
      sha256: createHash("sha256").update(uncompressed).digest("hex"),
      messageCount: 1,
      uncompressedBytes: uncompressed.length,
    })).resolves.toEqual([record]);
  });

  it("evicts least-recently-used decoded chunks at the configured bound", () => {
    process.env.COLD_ARCHIVE_CACHE_MAX_CHUNKS = "2";
    const service = new ColdMessageArchiveService({} as never);
    const cacheChunk = (service as unknown as {
      cacheChunk: (id: string, chunk: ColdChunkReader, bytes: number) => void;
    }).cacheChunk.bind(service);

    cacheChunk("one", readerFromRecords([record]), 1);
    cacheChunk("two", readerFromRecords([record]), 1);
    cacheChunk("three", readerFromRecords([record]), 1);

    expect(service.getCacheMetrics()).toMatchObject({ chunks: 2, evictions: 1 });
  });
});

describe("columnar cold-message codec", () => {
  const verify = async (records: ArchivedMessageRow[]) => {
    const encoded = await encodeColdMessageChunk(records);
    return verifyColdMessageChunk(encoded.payload, {
      codec: encoded.codec,
      sha256: encoded.sha256,
      messageCount: records.length,
      uncompressedBytes: encoded.uncompressedBytes,
    });
  };
  const variations: Array<Partial<ArchivedMessageRow>> = [
    { message_text: "line one\nline \\n two \\ \r\n\u2028 end\\" },
    { message_text: "" },
    { message_text: "lone surrogate \ud83d here", id: "legacy-convex-id" },
    { message_text: "\ufeffemoji 😀 日本語", external_message_id: "95125038-6137-1222-8920-3dbd8a7dce30" },
    { external_message_id: "95125038-6137-4222-8920-3DBD8A7DCE30" },
    { sender_id: "007", sender_username: "ünïcode", sender_display_name: "表示名" },
    { sender_id: "12345678901234567890", user_color: "#ff00aa" },
    { user_color: "#FF00AA", is_moderator: true, badges: [{ setId: "vip", id: "1", info: "" }] },
    { badges: [{ id: "12", info: "14", setId: "subscriber" }], is_subscriber: true },
    { badges: [], is_subscriber: true, sender_profile_id: 42 },
    { native_emotes: [[0, 5, "25", false], [12, 3, "emotesv2_a", true]] },
    { native_emotes: [[9, 5, "25", false], [0, 5, "25", false]] },
    { native_emotes: [] },
    { native_emotes: null },
    { native_emotes: [[0, 5, "25"]] as never },
    { image_urls: ["https://a.example/1.png"], has_images: true, deleted_at: 1_700_000_500_000 },
    { image_urls: null, has_images: true, image_index_version: null },
    { image_urls: ["https://a.example/1.png"], has_images: false },
    { hidden_image_urls: ["https://a.example/2.png"], timestamp: record.timestamp - 5_000 },
  ];

  it("preserves unusual values in every column", async () => {
    // More than eight rows also covers every bit offset of the packed ID column.
    const records = variations.map((variation, index) => ({
      ...record,
      id: `08f60902-e148-4${(index * 211 % 4_096).toString(16).padStart(3, "0")}-` +
        `${"89ab"[index % 4]}3e1-11a2f868c0${index.toString(16).padStart(2, "0")}`,
      timestamp: record.timestamp + index * 1_000,
      ...variation,
    }));

    await expect(verify(records)).resolves.toStrictEqual(records);
    for (const single of records) await expect(verify([single])).resolves.toStrictEqual([single]);
  });

  it("gives rows their own image lists so moderating one leaves others alone", async () => {
    const shared = { ...record, image_urls: ["https://a.example/1.png"], has_images: true };
    const [first, second] = await verify([shared, shared]);

    first.image_urls!.pop();
    first.hidden_image_urls.push("https://a.example/1.png");

    expect(second).toStrictEqual(shared);
  });

  it("rejects a chunk whose stored IDs were altered", async () => {
    const encoded = await encodeColdMessageChunk([record]);
    encoded.payload[6] ^= 1;

    await expect(verifyColdMessageChunk(encoded.payload, {
      codec: encoded.codec,
      sha256: encoded.sha256,
      messageCount: 1,
      uncompressedBytes: encoded.uncompressedBytes,
    })).rejects.toThrow("checksum");
  });
});

describe("ColdMessageArchiveService.drain", () => {
  it("repeats runs until nothing is archived and reports running totals", async () => {
    const service = new ColdMessageArchiveService({} as never);
    const runs = [
      { enabled: true, chunksCreated: 10, chunksMigrated: 0, messagesArchived: 500 },
      { enabled: true, chunksCreated: 0, chunksMigrated: 0, messagesArchived: 0, busy: true },
      { enabled: true, chunksCreated: 3, chunksMigrated: 0, messagesArchived: 120 },
      { enabled: true, chunksCreated: 0, chunksMigrated: 0, messagesArchived: 0 },
    ];
    service.runOnce = async () => runs.shift()!;
    const progress: number[] = [];
    const total = await service.drain({
      isCancelled: async () => false,
      onProgress: async (count) => void progress.push(count),
    });
    expect(total).toBe(620);
    expect(progress).toEqual([500, 620, 620]);
    expect(runs).toHaveLength(0);
  });
});
