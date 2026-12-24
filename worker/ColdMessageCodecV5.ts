import type { ArchivedMessageRow } from "./ColdMessageArchiveService";

/**
 * Columnar cold-chunk layout.
 *
 * The logical chunk is `ids || body`. `ids` holds both UUID columns packed to
 * their 122 random bits; random bits cannot be compressed, so the archive keeps
 * them outside Brotli. `body` holds a JSON header line, varint columns and all
 * message texts, which compress far better side by side than row by row.
 *
 * Rows are only built when asked for: a page needs ~100 of a chunk's 2,000.
 */

type Badge = ArchivedMessageRow["badges"][number];
type Badges = ArchivedMessageRow["badges"];
type Emotes = ArchivedMessageRow["native_emotes"];
type Sparse<T> = [fallback: T, exceptions: Array<[row: number, value: T]>];
type PackedProfile = [
  profileId: string | number | null,
  /** A number when the decimal string round-trips through it. */
  senderId: string | number,
  /** 0 when the username is the lowercased display name. */
  username: string | 0,
  displayName: string,
  /** Six hex digits without "#", or the original value boxed in an array. */
  color: string | [string] | null,
];
type PackedBadge = [id: string, info: string, setId: string] | [Badge];

interface Header {
  version: 5;
  count: number;
  channel: [id: string, platform: string, externalId: string, name: string];
  baseTimestamp: number;
  profiles: PackedProfile[];
  badgeSets: PackedBadge[][];
  messageTypes: string[];
  emotes: Array<[id: string, animated: boolean, length: number]>;
  emoteExceptions: Array<[row: number, value: Emotes]>;
  idExceptions: Array<[row: number, value: string]>;
  externalIdExceptions: Array<[row: number, value: string]>;
  textExceptions: Array<[row: number, value: string]>;
  /** Byte lengths of the timestamp, profile, badge and emote columns. */
  columns: [number, number, number, number];
  sparse: {
    imageVersion: Sparse<number | null>;
    messageType: Sparse<number>;
    presence: Sparse<number>;
    extras: Sparse<Record<string, unknown> | null>;
    images: Sparse<string[] | null>;
    hasImagesFlip: Sparse<number>;
    hiddenImages: Sparse<string[] | null>;
    deletedAt: Sparse<number | null>;
    roleFlip: Sparse<number>;
  };
}

export interface ColdChunkReader {
  readonly length: number;
  timestamp(index: number): number;
  id(index: number): string;
  externalId(index: number): string;
  deletedAt(index: number): number | null;
  hasImages(index: number): boolean;
  row(index: number): ArchivedMessageRow;
  rows(): ArchivedMessageRow[];
}

const PACKABLE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ID_BYTES = 14;
const HEX = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, "0"));
const EXTRA_KEYS = [
  [1, "event_notification_id"],
  [2, "gallery_channel_id"],
  [4, "metadata"],
  [8, "created_at"],
] as const;
const HAS_EMOTES = 16;
const HAS_PROFILE_ID = 32;
const NEWLINE = 10;

class ByteWriter {
  private buffer = Buffer.allocUnsafe(4_096);
  private size = 0;

  byte(value: number) {
    if (this.size === this.buffer.length) {
      const grown = Buffer.allocUnsafe(this.buffer.length * 2);
      this.buffer.copy(grown);
      this.buffer = grown;
    }
    this.buffer[this.size++] = value;
  }

  unsigned(value: number) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Cold-message column value ${value} is out of range`);
    }
    while (value >= 128) {
      this.byte((value % 128) | 128);
      value = Math.floor(value / 128);
    }
    this.byte(value);
  }

  signed(value: number) {
    this.unsigned(value < 0 ? -2 * value - 1 : 2 * value);
  }

  finish() {
    return this.buffer.subarray(0, this.size);
  }
}

class ByteReader {
  constructor(private readonly buffer: Buffer, public offset: number) {}

  unsigned() {
    let value = 0;
    let scale = 1;
    let byte: number;
    do {
      byte = this.buffer[this.offset++];
      if (byte === undefined) throw new Error("Cold-message column is truncated");
      value += (byte & 127) * scale;
      scale *= 128;
    } while (byte & 128);
    return value;
  }

  signed() {
    const value = this.unsigned();
    return value % 2 ? -(value + 1) / 2 : value / 2;
  }
}

export function encodeColdChunkV5(records: ArchivedMessageRow[]) {
  const first = records[0];
  if (!first) throw new Error("Cannot encode an empty cold-message chunk");
  const channel: Header["channel"] = [
    first.channel_id, first.platform, first.external_channel_id, first.channel_name,
  ];
  const profiles = new Dictionary<[
    string | number | null, string, string, string, string | null,
  ]>();
  const badgeSets = new Dictionary<Badges>();
  const messageTypes = new Dictionary<string>();
  const emotes = new Dictionary<Header["emotes"][number]>();
  const emoteExceptions: Header["emoteExceptions"] = [];
  const textExceptions: Header["textExceptions"] = [];
  const timestamps = new ByteWriter();
  const profileColumn = new ByteWriter();
  const badgeColumn = new ByteWriter();
  const emoteColumn = new ByteWriter();
  const lastBadges = new Map<number, number>();
  const texts: string[] = [];
  let previousTimestamp = first.timestamp;

  records.forEach((record, row) => {
    if (
      record.channel_id !== channel[0] || record.platform !== channel[1] ||
      record.external_channel_id !== channel[2] || record.channel_name !== channel[3]
    ) throw new Error("Cold-message chunks cannot span channels or channel profiles");

    timestamps.signed(record.timestamp - previousTimestamp);
    previousTimestamp = record.timestamp;

    const profile = profiles.index([
      record.sender_profile_id ?? null,
      record.sender_id,
      record.sender_username,
      record.sender_display_name,
      record.user_color,
    ]);
    profileColumn.unsigned(profile);

    // 0 repeats the sender's previous badges, which is nearly always the case.
    const badgeSet = badgeSets.index(record.badges);
    badgeColumn.unsigned(lastBadges.get(profile) === badgeSet ? 0 : badgeSet + 1);
    lastBadges.set(profile, badgeSet);

    const text = record.message_text;
    if (!/\p{Surrogate}/u.test(text)) {
      texts.push(text.replace(/[\\\n]/g, (match) => (match === "\n" ? "\\n" : "\\\\")));
    } else {
      textExceptions.push([row, text]);
      texts.push("");
    }

    // 0 is null, 1 is an exception, otherwise the emote count plus two.
    const native = record.native_emotes ?? null;
    if (native === null) {
      emoteColumn.unsigned(0);
    } else if (!isPackableEmotes(native)) {
      emoteColumn.unsigned(1);
      emoteExceptions.push([row, native]);
    } else {
      emoteColumn.unsigned(native.length + 2);
      let end = 0;
      for (const [start, length, id, animated] of native) {
        emoteColumn.unsigned(emotes.index([id, animated, length]));
        emoteColumn.signed(start - end);
        end = start + length;
      }
    }
  });

  const ids = packUuids(records.map((record) => record.id));
  const externalIds = packUuids(records.map((record) => record.external_message_id));
  const columns = [timestamps, profileColumn, badgeColumn, emoteColumn]
    .map((column) => column.finish());
  const header: Header = {
    version: 5,
    count: records.length,
    channel,
    baseTimestamp: first.timestamp,
    profiles: profiles.values.map(packProfile),
    badgeSets: badgeSets.values.map((badges) => badges.map(packBadge)),
    messageTypes: messageTypes.values,
    emotes: emotes.values,
    emoteExceptions,
    idExceptions: ids.exceptions,
    externalIdExceptions: externalIds.exceptions,
    textExceptions,
    columns: columns.map((column) => column.length) as Header["columns"],
    sparse: {
      imageVersion: toSparse(records.map((record) => record.image_index_version)),
      messageType: toSparse(records.map((record) => messageTypes.index(record.message_type))),
      presence: toSparse(records.map(presenceOf)),
      extras: toSparse(records.map(extrasOf)),
      images: toSparse(records.map((record) => record.image_urls)),
      hasImagesFlip: toSparse(records.map((record) =>
        Number(record.has_images !== (record.image_urls?.length ?? 0) > 0))),
      hiddenImages: toSparse(records.map((record) =>
        record.hidden_image_urls.length > 0 ? record.hidden_image_urls : null)),
      deletedAt: toSparse(records.map((record) => record.deleted_at)),
      roleFlip: toSparse(records.map((record) =>
        roleFlags(record) ^ rolesFromBadges(record.badges))),
    },
  };
  return {
    ids: Buffer.concat([ids.packed, externalIds.packed]),
    body: Buffer.concat([
      Buffer.from(`${JSON.stringify(header)}\n`, "utf8"),
      ...columns,
      Buffer.from(texts.join("\n"), "utf8"),
    ]),
  };
}

export function openColdChunkV5(ids: Buffer, body: Buffer): ColdChunkReader {
  const headerEnd = body.indexOf(NEWLINE);
  const header = JSON.parse(body.toString("utf8", 0, headerEnd)) as Header;
  if (header.version !== 5) throw new Error("Unsupported columnar cold-message codec");
  const { count, channel, messageTypes, sparse } = header;

  const starts: number[] = [];
  let offset = headerEnd + 1;
  for (const length of header.columns) {
    starts.push(offset);
    offset += length;
  }
  const checkEnd = (reader: ByteReader, column: number) => {
    if (reader.offset !== starts[column] + header.columns[column]) {
      throw new Error("Cold-message column length is invalid");
    }
  };

  const timestamps = new Float64Array(count);
  let reader = new ByteReader(body, starts[0]);
  for (let row = 0, timestamp = header.baseTimestamp; row < count; row += 1) {
    timestamp += reader.signed();
    timestamps[row] = timestamp;
  }
  checkEnd(reader, 0);

  const profiles = header.profiles.map(unpackProfile);
  const profileIndexes = new Uint32Array(count);
  reader = new ByteReader(body, starts[1]);
  for (let row = 0; row < count; row += 1) {
    const index = reader.unsigned();
    if (index >= profiles.length) throw new Error("Cold-message dictionary index is invalid");
    profileIndexes[row] = index;
  }
  checkEnd(reader, 1);

  const badgeSets = header.badgeSets.map((badges) => badges.map(unpackBadge));
  const badgeRoles = badgeSets.map(rolesFromBadges);
  const badgeIndexes = new Uint32Array(count);
  const lastBadges = new Uint32Array(profiles.length);
  reader = new ByteReader(body, starts[2]);
  for (let row = 0; row < count; row += 1) {
    const value = reader.unsigned();
    const profile = profileIndexes[row];
    if (value > 0) lastBadges[profile] = value - 1;
    if (lastBadges[profile] >= badgeSets.length) {
      throw new Error("Cold-message dictionary index is invalid");
    }
    badgeIndexes[row] = lastBadges[profile];
  }
  checkEnd(reader, 2);

  const emoteOffsets = new Uint32Array(count);
  reader = new ByteReader(body, starts[3]);
  for (let row = 0; row < count; row += 1) {
    emoteOffsets[row] = reader.offset;
    for (let remaining = reader.unsigned() - 2; remaining > 0; remaining -= 1) {
      reader.unsigned();
      reader.unsigned();
    }
  }
  checkEnd(reader, 3);
  const emoteExceptions = new Map(header.emoteExceptions);
  const emotesAt = (row: number): Emotes => {
    const column = new ByteReader(body, emoteOffsets[row]);
    const marker = column.unsigned();
    if (marker === 0) return null;
    if (marker === 1) return emoteExceptions.get(row);
    const result: NonNullable<Emotes> = [];
    let end = 0;
    for (let index = 0; index < marker - 2; index += 1) {
      const [id, animated, length] = header.emotes[column.unsigned()];
      const start = end + column.signed();
      result.push([start, length, id, animated]);
      end = start + length;
    }
    return result;
  };

  const textBlock = body.toString("utf8", offset);
  const texts = textBlock.split("\n");
  if (texts.length !== count) throw new Error("Cold-message text count is invalid");
  if (textBlock.includes("\\")) {
    texts.forEach((text, row) => {
      if (text.includes("\\")) {
        texts[row] = text.replace(/\\(.)/g, (_, escaped) => (escaped === "n" ? "\n" : "\\"));
      }
    });
  }
  for (const [row, text] of header.textExceptions) texts[row] = text;

  const idBytes = packedLength(count - header.idExceptions.length);
  if (ids.length !== idBytes + packedLength(count - header.externalIdExceptions.length)) {
    throw new Error("Cold-message ID column length is invalid");
  }
  const id = uuidReader(ids.subarray(0, idBytes), count, header.idExceptions);
  const externalId = uuidReader(ids.subarray(idBytes), count, header.externalIdExceptions);
  const imageVersion = sparseReader(sparse.imageVersion);
  const messageType = sparseReader(sparse.messageType);
  const presence = sparseReader(sparse.presence);
  const extras = sparseReader(sparse.extras);
  const images = sparseReader(sparse.images);
  const hasImagesFlip = sparseReader(sparse.hasImagesFlip);
  const hiddenImages = sparseReader(sparse.hiddenImages);
  const deletedAt = sparseReader(sparse.deletedAt);
  const roleFlip = sparseReader(sparse.roleFlip);
  const hasImages = (row: number) =>
    ((images(row)?.length ?? 0) > 0) !== (hasImagesFlip(row) === 1);

  const row = (index: number): ArchivedMessageRow => {
    if (!(index >= 0 && index < count)) throw new Error("Cold-message row is out of range");
    const profile = profiles[profileIndexes[index]];
    const roles = badgeRoles[badgeIndexes[index]] ^ roleFlip(index);
    const present = presence(index);
    const record: ArchivedMessageRow = {
      id: id(index),
      channel_id: channel[0],
      platform: channel[1],
      external_message_id: externalId(index),
      external_channel_id: channel[2],
      channel_name: channel[3],
      sender_id: profile.senderId,
      sender_username: profile.username,
      sender_display_name: profile.displayName,
      message_text: texts[index],
      has_images: hasImages(index),
      // Copied: moderation edits these lists in place, and rows can share them.
      image_urls: images(index)?.slice() ?? null,
      image_index_version: imageVersion(index),
      timestamp: timestamps[index],
      badges: badgeSets[badgeIndexes[index]],
      user_color: profile.color,
      is_broadcaster: (roles & 1) !== 0,
      is_moderator: (roles & 2) !== 0,
      is_subscriber: (roles & 4) !== 0,
      is_vip: (roles & 8) !== 0,
      message_type: messageTypes[messageType(index)],
      hidden_image_urls: hiddenImages(index)?.slice() ?? [],
      deleted_at: deletedAt(index),
    };
    if (present & HAS_EMOTES) record.native_emotes = emotesAt(index);
    if (present & HAS_PROFILE_ID) record.sender_profile_id = profile.profileId!;
    const extra = extras(index);
    if (extra) Object.assign(record, extra);
    return record;
  };
  return {
    length: count,
    timestamp: (index) => timestamps[index],
    id,
    externalId,
    deletedAt,
    hasImages,
    row,
    rows: () => Array.from({ length: count }, (_, index) => row(index)),
  };
}

/** Gives already materialized (v1-v3) records the same interface. */
export function readerFromRecords(records: ArchivedMessageRow[]): ColdChunkReader {
  return {
    length: records.length,
    timestamp: (index) => records[index].timestamp,
    id: (index) => records[index].id,
    externalId: (index) => records[index].external_message_id,
    deletedAt: (index) => records[index].deleted_at,
    hasImages: (index) => records[index].has_images,
    row: (index) => records[index],
    rows: () => records,
  };
}

class Dictionary<T> {
  readonly values: T[] = [];
  private readonly indexes = new Map<string, number>();

  index(value: T) {
    const key = JSON.stringify(value);
    let index = this.indexes.get(key);
    if (index === undefined) {
      index = this.values.length;
      this.values.push(value);
      this.indexes.set(key, index);
    }
    return index;
  }
}

function presenceOf(record: ArchivedMessageRow) {
  let presence = 0;
  for (const [bit, key] of EXTRA_KEYS) if (Object.hasOwn(record, key)) presence |= bit;
  if (Object.hasOwn(record, "native_emotes")) presence |= HAS_EMOTES;
  if (Object.hasOwn(record, "sender_profile_id")) presence |= HAS_PROFILE_ID;
  return presence;
}

function extrasOf(record: ArchivedMessageRow) {
  const extras: Record<string, unknown> = {};
  for (const [, key] of EXTRA_KEYS) if (Object.hasOwn(record, key)) extras[key] = record[key];
  return Object.keys(extras).length > 0 ? extras : null;
}

function roleFlags(record: ArchivedMessageRow) {
  return (record.is_broadcaster ? 1 : 0) | (record.is_moderator ? 2 : 0) |
    (record.is_subscriber ? 4 : 0) | (record.is_vip ? 8 : 0);
}

/** Predicts role flags; `roleFlip` stores where the prediction is wrong. */
function rolesFromBadges(badges: Badges) {
  let roles = 0;
  for (const { setId } of badges) {
    if (setId === "broadcaster") roles |= 1;
    else if (setId === "moderator") roles |= 2;
    else if (setId === "subscriber" || setId === "founder") roles |= 4;
    else if (setId === "vip") roles |= 8;
  }
  return roles;
}

function packProfile(
  [profileId, senderId, username, displayName, color]:
    [string | number | null, string, string, string, string | null],
): PackedProfile {
  return [
    profileId,
    /^[1-9]\d{0,14}$/.test(senderId) ? Number(senderId) : senderId,
    displayName.toLowerCase() === username ? 0 : username,
    displayName,
    color === null ? null : /^#[0-9A-F]{6}$/.test(color) ? color.slice(1) : [color],
  ];
}

function unpackProfile([profileId, senderId, username, displayName, color]: PackedProfile) {
  return {
    profileId,
    senderId: String(senderId),
    username: username === 0 ? displayName.toLowerCase() : username,
    displayName,
    color: color === null ? null : Array.isArray(color) ? color[0] : `#${color}`,
  };
}

function packBadge(badge: Badge): PackedBadge {
  return Object.keys(badge).join() === "id,info,setId" &&
      typeof badge.id === "string" && typeof badge.info === "string" &&
      typeof badge.setId === "string"
    ? [badge.id, badge.info, badge.setId]
    : [badge];
}

function unpackBadge(badge: PackedBadge): Badge {
  return badge.length === 3 ? { id: badge[0], info: badge[1], setId: badge[2] } : badge[0];
}

function isPackableEmotes(emotes: unknown): emotes is NonNullable<Emotes> {
  return Array.isArray(emotes) && emotes.every((emote) =>
    Array.isArray(emote) && emote.length === 4 &&
    Number.isSafeInteger(emote[0]) && emote[0] >= 0 &&
    Number.isSafeInteger(emote[1]) && emote[1] >= 0 &&
    typeof emote[2] === "string" && typeof emote[3] === "boolean");
}

/** Stores the most common value once and lists the rows that differ. */
function toSparse<T>(values: T[]): Sparse<T> {
  const keys = values.map((value) => JSON.stringify(value));
  const counts = new Map<string, number>();
  let common = 0;
  keys.forEach((key, row) => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > counts.get(keys[common])!) common = row;
  });
  const exceptions: Sparse<T>[1] = [];
  values.forEach((value, row) => {
    if (keys[row] !== keys[common]) exceptions.push([row, value]);
  });
  return [values[common], exceptions];
}

function sparseReader<T>([fallback, exceptions]: Sparse<T>) {
  if (exceptions.length === 0) return () => fallback;
  const values = new Map(exceptions);
  return (row: number) => values.has(row) ? values.get(row) as T : fallback;
}

function packedLength(count: number) {
  return count * ID_BYTES + Math.ceil((count * 10) / 8);
}

/**
 * Splits each v4 UUID into its 14 fully random bytes and the 10 random bits
 * that share bytes 6 and 8 with the fixed version and variant bits.
 */
function packUuids(values: string[]) {
  const exceptions: Array<[number, string]> = [];
  const packable = values.filter((value, row) => {
    if (PACKABLE_UUID.test(value)) return true;
    exceptions.push([row, value]);
    return false;
  });
  const packed = Buffer.alloc(packedLength(packable.length));
  const bitsStart = packable.length * ID_BYTES;
  packable.forEach((value, index) => {
    const bytes = Buffer.from(value.replaceAll("-", ""), "hex");
    const target = index * ID_BYTES;
    bytes.copy(packed, target, 0, 6);
    packed[target + 6] = bytes[7];
    bytes.copy(packed, target + 7, 9, 16);
    const bits = ((bytes[6] & 15) << 6) | (bytes[8] & 63);
    const position = index * 10;
    const byte = bitsStart + (position >> 3);
    const shifted = bits << (6 - (position & 7));
    packed[byte] |= shifted >> 8;
    packed[byte + 1] |= shifted & 255;
  });
  return { packed, exceptions };
}

function uuidReader(
  packed: Buffer,
  count: number,
  exceptions: Array<[row: number, value: string]>,
) {
  const values = new Map(exceptions);
  const rows = exceptions.map(([row]) => row);
  const bitsStart = (count - exceptions.length) * ID_BYTES;
  return (row: number) => {
    let index = row;
    if (rows.length > 0) {
      const exception = values.get(row);
      if (exception !== undefined) return exception;
      let low = 0;
      let high = rows.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (rows[middle] < row) low = middle + 1;
        else high = middle;
      }
      index -= low;
    }
    const at = index * ID_BYTES;
    const position = index * 10;
    const byte = bitsStart + (position >> 3);
    const bits = (((packed[byte] << 8) | packed[byte + 1]) >> (6 - (position & 7))) & 1_023;
    return `${HEX[packed[at]]}${HEX[packed[at + 1]]}${HEX[packed[at + 2]]}${HEX[packed[at + 3]]}-` +
      `${HEX[packed[at + 4]]}${HEX[packed[at + 5]]}-` +
      `${HEX[0x40 | (bits >> 6)]}${HEX[packed[at + 6]]}-` +
      `${HEX[0x80 | (bits & 63)]}${HEX[packed[at + 7]]}-` +
      `${HEX[packed[at + 8]]}${HEX[packed[at + 9]]}${HEX[packed[at + 10]]}` +
      `${HEX[packed[at + 11]]}${HEX[packed[at + 12]]}${HEX[packed[at + 13]]}`;
  };
}
