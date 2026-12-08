import { timingSafeEqual } from 'node:crypto';

export const FRAME_MS_BY_SPEED = [80, 40, 20];
export const DEFAULT_SETTINGS = Object.freeze({ difficulty: 0, speed: 1, devils: 1, collisions: 1, damage: 1, gameAmount: 1 });
export const SETTING_MAXIMUM = { difficulty: 3, speed: 2, devils: 1, collisions: 1, damage: 1, gameAmount: 3 };
export const COMPLETIONS = new Set(['player dead', 'player1 wins', 'player2 wins', 'quit']);
export const ACTION_BITS = [16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536];
export const ACTION_MASK = ACTION_BITS.reduce((mask, bit) => mask | bit, 0);
export const MAX_SEQUENCE = 2147483647;
export const HASH = /^[a-fA-F0-9]{64}$/;
export const ROOM_ID = /^[A-Za-z0-9_-]{12}$/;
export const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const MAP = /^[A-Za-z0-9][A-Za-z0-9_ -]{0,63}$/;
export const DIRECTORY_LIMIT = 128;
export const CHECKPOINT_CHUNK_BYTES = 32768;
export const MAX_CHECKPOINT_BYTES = 4 * 1024 * 1024;
export const MAX_CHECKPOINT_RAW_BYTES = 16 * 1024 * 1024;
export const CHECKPOINT_WIRE_BYTES = 65536;
export const MAX_LIVE_BUFFERED_BYTES = 65536;

export const DEFAULT_SERVER_CONFIG = Object.freeze({
  host: '0.0.0.0',
  port: 7777,
  webRoot: 'dist/original-web',
  maxRooms: 32,
  maxConnections: 128,
  maxPayloadBytes: 1024,
  messagesPerSecond: 140,
  messageBurst: 200,
  authenticationTimeoutMs: 10000,
  lobbyTtlMs: 300000,
  roomTtlMs: 14400000,
  readyTimeoutMs: 195000,
  ackTimeoutMs: 5000,
  ackRecoveryTimeoutMs: 30000,
  initialReplayAckTimeoutMs: 30000,
  maxInFlightFrames: 2,
  maxReplayInFlightFrames: 128,
  maxReplayBatchFrames: 64,
  maxHistoryFrames: 120000,
  maxCatchupBarrierMs: 1500,
  maxCatchupMs: 180000,
  maxCheckpointMs: 30000,
  minCheckpointHistoryTicks: 250,
  inputTimeoutMs: 600,
  heartbeatMs: 15000,
  housekeepingMs: 1000,
  shutdownGraceMs: 1000,
  metricsIntervalMs: 30000,
  trustedProxyIPs: [],
});

const POSITIVE_INT_CONFIG_KEYS = [
  'maxRooms', 'maxConnections', 'maxPayloadBytes', 'messagesPerSecond',
  'messageBurst', 'authenticationTimeoutMs', 'lobbyTtlMs', 'roomTtlMs',
  'readyTimeoutMs', 'ackTimeoutMs', 'ackRecoveryTimeoutMs', 'initialReplayAckTimeoutMs',
  'heartbeatMs', 'housekeepingMs', 'shutdownGraceMs', 'maxInFlightFrames',
  'maxReplayInFlightFrames', 'maxReplayBatchFrames', 'maxHistoryFrames', 'inputTimeoutMs',
  'maxCatchupBarrierMs', 'maxCatchupMs', 'maxCheckpointMs', 'minCheckpointHistoryTicks',
];

const CONFIG_UPPER_BOUNDS = [
  ['maxInFlightFrames', 32],
  ['maxReplayInFlightFrames', 128],
  ['maxReplayBatchFrames', 64],
  ['maxCatchupMs', 180000],
  ['maxCatchupBarrierMs', 5000],
  ['maxCheckpointMs', 30000],
  ['ackRecoveryTimeoutMs', 60000],
  ['initialReplayAckTimeoutMs', 60000],
];

export function validateServerConfig(options = {}) {
  const config = { ...DEFAULT_SERVER_CONFIG, ...options };
  if (typeof config.host !== 'string' || !config.host || config.host.includes('\u0000')) {
    throw new TypeError('Invalid host');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new TypeError('Invalid port');
  }
  if (typeof config.webRoot !== 'string' || !config.webRoot) {
    throw new TypeError('Invalid web root');
  }
  for (const key of POSITIVE_INT_CONFIG_KEYS) {
    if (!Number.isSafeInteger(config[key]) || config[key] < 1 || config[key] > MAX_SEQUENCE) {
      throw new TypeError(`Invalid ${key}`);
    }
  }
  for (const [key, maximum] of CONFIG_UPPER_BOUNDS) {
    if (config[key] > maximum) throw new TypeError(`Invalid ${key}`);
  }
  return config;
}

export function exactKeys(value, keys) {
  return Object.keys(value).length === keys.length
    && keys.every((key) => Object.hasOwn(value, key));
}

export function readSettings(value) {
  if (value === undefined) return { ...DEFAULT_SETTINGS };
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !exactKeys(value, Object.keys(DEFAULT_SETTINGS))
    || !Object.entries(SETTING_MAXIMUM).every(([key, maximum]) =>
      Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= maximum)) return null;
  return { ...value };
}

export function validRoomName(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 48
    && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

export function sameToken(expected, supplied) {
  return typeof supplied === 'string'
    && TOKEN.test(supplied)
    && timingSafeEqual(Buffer.from(expected, 'ascii'), Buffer.from(supplied, 'ascii'));
}

export function buildPrepareMessage(room, config, replay = false) {
  const replayBatchMax = Math.min(config.maxReplayBatchFrames, config.maxReplayInFlightFrames);
  return {
    type: 'prepare', seed: room.seed, mode: room.mode, map: room.map,
    characters: [...room.characters], swfHash: room.swfHash,
    settings: { ...room.settings }, frameMs: room.frameMs,
    initialPlayers: room.initialPlayers, replay, personalProgression: room.dropIn,
    ...(room.membershipVersion ? { membershipVersion: room.membershipVersion } : {}),
    // Existing clients validate this known field against their eight-frame cap.
    // They ignore the optional extension and can still select their old size.
    ...(replay ? {
      replayBatchMax: Math.min(8, replayBatchMax),
      ...(replayBatchMax > 8 ? { replayBatchExtendedMax: replayBatchMax } : {}),
    } : {}),
    ...(replay && !room.everJoined && room.players[0]?.checkpointVersion
      ? { checkpointVersion: room.players[0].checkpointVersion } : {}),
  };
}

export function currentHostTransfer(peer, message) {
  const room = peer.room;
  const guest = room?.players[1];
  if (peer.slot !== 1 || room?.phase !== 'playing' || room.activePlayers !== 1
    || !guest?.catchingUp || !guest.checkpoint || guest.checkpoint.id !== message.id) return null;
  return { room, guest, transfer: guest.checkpoint };
}

export function validCheckpointHeader(value, transfer, room) {
  const entry = room.history[value.tick - 1];
  return exactKeys(value, ['type', 'id', 'version', 'tick', 'digest', 'encoding', 'bytes', 'uncompressedBytes', 'sha256', 'chunks'])
    && value.version === 1 && Number.isSafeInteger(value.tick) && value.tick >= Math.max(25, transfer.minimumTick)
    && value.tick % 25 === 0 && value.tick <= room.verifiedTick && entry?.ack.complete === null
    && value.digest === entry?.ack.digest && (value.encoding === 'deflate' || value.encoding === 'plain')
    && Number.isSafeInteger(value.bytes) && value.bytes > 0 && value.bytes <= MAX_CHECKPOINT_BYTES
    && Number.isSafeInteger(value.uncompressedBytes) && value.uncompressedBytes > 0
    && value.uncompressedBytes <= MAX_CHECKPOINT_RAW_BYTES
    && (value.encoding !== 'plain' || value.bytes === value.uncompressedBytes)
    && typeof value.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.sha256)
    && value.chunks === Math.ceil(value.bytes / CHECKPOINT_CHUNK_BYTES);
}

export function validCheckpointChunk(peer, message) {
  if (!message || message.type !== 'checkpoint_chunk') return false;
  const active = currentHostTransfer(peer, message);
  const transfer = active?.transfer;
  return !!transfer?.header && !transfer.relaying && !transfer.forwarded && exactKeys(message, ['type', 'id', 'index', 'data'])
    && message.index === transfer.parts.length && message.index < transfer.header.chunks
    && typeof message.data === 'string' && message.data.length > 0 && message.data.length <= 43692
    && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(message.data);
}

export function matchesReplayAck(peer, message) {
  const room = peer.room;
  if (!peer.catchingUp || !peer.catchupReady || room?.phase !== 'playing'
    || !message || typeof message !== 'object' || Array.isArray(message)
    || message.type !== 'ack'
    || !exactKeys(message, ['type', 'tick', 'digest',
      ...(Object.hasOwn(message, 'complete') ? ['complete'] : [])])
    || !Number.isInteger(message.tick) || message.tick !== peer.lastAckTick + 1
    || message.tick > peer.catchupSentTick
    || typeof message.digest !== 'string' || message.digest.length < 1
    || message.digest.length > 256 || !/^[!-~]+$/.test(message.digest)
    || (Object.hasOwn(message, 'complete') && !COMPLETIONS.has(message.complete))) return false;
  const entry = room.history[message.tick - 1];
  return !!entry && message.digest === entry.ack.digest
    && (message.complete ?? null) === entry.ack.complete;
}
