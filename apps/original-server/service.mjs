import http from 'node:http';
import path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { WebSocket, WebSocketServer } from 'ws';
import { createTelemetry, readPlayerIdentity, createRemoteAddressResolver } from './telemetry.mjs';
import { advanceOriginalFrameDeadline } from './frame-pacer.mjs';
import {
  ACTION_MASK, CHECKPOINT_CHUNK_BYTES, CHECKPOINT_WIRE_BYTES, COMPLETIONS,
  DIRECTORY_LIMIT, FRAME_MS_BY_SPEED, HASH, MAP, MAX_LIVE_BUFFERED_BYTES,
  MAX_SEQUENCE, ROOM_ID, buildPrepareMessage, currentHostTransfer, exactKeys,
  matchesReplayAck, readSettings, sameToken, validCheckpointChunk,
  validCheckpointHeader, validRoomName, validateServerConfig,
} from './protocol.mjs';
import {
  createStaticHttpHandler, isAllowedUpgradeOrigin, rejectUpgrade, reply, within,
} from './http-static.mjs';
import { clearLiveInput, clearSlotInput, sampleInput } from './input-sampler.mjs';

// A missing ACK is not an agreement. Keep every ACK already received so a
// later host ACK is still compared before the corresponding frame retires.
const DEPARTED_ACK = Object.freeze({ departed: true });

/**
 * Coordinates client-executed original-SWF lockstep. This service does not
 * execute a world simulation or establish that a client digest is truthful.
 */
export function createOriginalServer(options = {}) {
  const config = validateServerConfig(options);
  const remoteAddress = createRemoteAddressResolver(config.trustedProxyIPs);

  const rooms = new Map();
  const peers = new Set();
  const telemetry = createTelemetry({ rooms, peers, intervalMs: config.metricsIntervalMs, write: config.logger });
  const catchupCounters = {
    started: 0, completed: 0, failed: 0, verifiedReplayFrames: 0,
    historyCapped: 0, barriers: 0, maximumBarrierMs: 0,
    checkpointRequests: 0, restoredCheckpoints: 0, checkpointBytes: 0, checkpointFallbacks: 0,
  };
  let canonicalRoot;
  let ready = false;
  let started = false;
  let stopping = false;
  let closePromise;
  let directoryQueued = false;
  let housekeeping;
  let heartbeat;

  function closePeerGracefully(peer, closeCode, reason, { retire = false, markRejected = false } = {}) {
    if (retire) peer.retiredClosing = true;
    if (markRejected) peer.rejected = true;
    clearTimeout(peer.closeTimer);
    peer.closeTimer = undefined;
    if (peer.ws.readyState === WebSocket.OPEN) peer.ws.close(closeCode, reason);
    if (peer.ws.readyState !== WebSocket.CLOSED) {
      peer.closeTimer = setTimeout(() => peer.ws.terminate(), config.shutdownGraceMs);
      peer.closeTimer.unref();
    }
  }

  function resetPeerMembership(peer, { completed = false, resetLastAck = true } = {}) {
    peer.catchingUp = false;
    peer.catchupReady = false;
    peer.catchupSentTick = 0;
    peer.replayBatch = 0;
    peer.replayBatchMax = 0;
    peer.checkpointVersion = 0;
    peer.retiredCheckpoints.length = 0;
    peer.room = null;
    peer.slot = 0;
    peer.lastSequence = -1;
    if (resetLastAck) peer.lastAckTick = 0;
    peer.completed = completed;
    peer.unboundSince = performance.now();
  }

  function send(peer, message) {
    if (!peer || peer.ws.readyState !== WebSocket.OPEN) return;
    if (peer.ws.bufferedAmount > MAX_LIVE_BUFFERED_BYTES) {
      failPeer(peer, 'backpressure');
      peer.ws.terminate();
      return;
    }
    try {
      peer.ws.send(JSON.stringify(message), (error) => {
        if (error) {
          failPeer(peer, 'send_failed');
          peer.ws.terminate();
        }
      });
    } catch {
      failPeer(peer, 'send_failed');
      peer.ws.terminate();
    }
  }

  function expirationReason(room, now) {
    if (now - room.createdAt >= config.roomTtlMs) return 'room_expired';
    if (room.phase === 'lobby' && now - room.lastActivity >= config.lobbyTtlMs) return 'lobby_timeout';
    return null;
  }

  function canJoinRoom(room, now) {
    const joinablePhase = room.phase === 'lobby'
      || (room.phase === 'playing' && room.dropIn && room.activePlayers === 1
        && room.historyAvailable && !room.leavePending && room.terminalTick === null);
    return joinablePhase && !room.networkRecovery && !room.players[1]
      && room.players[0]?.ws.readyState === WebSocket.OPEN && !room.players[0].rejected
      && !expirationReason(room, now);
  }

  function openRoom(room, now) {
    return room.listed && canJoinRoom(room, now);
  }

  function sendRooms(peer, now = performance.now()) {
    if (!peer.browseHash || peer.room || peer.rejected || stopping) return;
    const listed = [];
    for (const room of rooms.values()) {
      if (room.swfHash !== peer.browseHash || !openRoom(room, now)) continue;
      // Copy only public display fields. Invitation secrets never enter a list.
      listed.push({ room: room.id, name: room.name, mode: room.mode, map: room.map, players: 1, capacity: 2 });
      if (listed.length === DIRECTORY_LIMIT) break;
    }
    send(peer, { type: 'rooms', rooms: listed });
  }

  function refreshDirectory() {
    if (directoryQueued || stopping) return;
    directoryQueued = true;
    // Coalesce synchronous membership changes; a send failure can retire a room
    // without recursively broadcasting or sending a list after a successful join.
    queueMicrotask(() => {
      directoryQueued = false;
      const now = performance.now();
      for (const peer of peers) sendRooms(peer, now);
    });
  }

  function browse(peer, swfHash, now) {
    peer.browseHash = swfHash.toLowerCase();
    peer.browseUntil = now + config.lobbyTtlMs;
    peer.completed = false;
  }

  function finishJoinBarrier(room) {
    const previous = { tick: room.joinBarrierTick, announced: room.joinSyncAnnounced };
    if (room.joinBarrierAt !== null) {
      catchupCounters.maximumBarrierMs = Math.max(
        catchupCounters.maximumBarrierMs, performance.now() - room.joinBarrierAt,
      );
      room.joinBarrierAt = null;
    }
    room.joinBarrierTick = null;
    room.joinBarrierDeadline = null;
    room.joinSyncAnnounced = false;
    return previous;
  }

  function clearCatchupTimers(peer) {
    for (const key of ['catchupTimer', 'catchupBarrierTimer', 'catchupAbsoluteTimer']) {
      clearTimeout(peer[key]);
      peer[key] = undefined;
    }
  }

  function clearCheckpoint(peer) {
    const transfer = peer.checkpoint;
    if (!transfer) return;
    clearTimeout(transfer.timer);
    peer.checkpoint = null;
    const host = peer.room?.players[0];
    if (host) {
      host.retiredCheckpoints.push(transfer.id);
      if (host.retiredCheckpoints.length > 4) host.retiredCheckpoints.shift();
      send(host, { type: 'checkpoint_cancel', id: transfer.id });
    }
  }

  function startCheckpoint(room, peer) {
    const id = randomBytes(12).toString('base64url');
    peer.checkpoint = {
      id, minimumTick: room.tick, header: null, parts: [], received: 0, relaying: false, forwarded: false,
      timer: setTimeout(() => {
        if (peer.room === room && peer.catchingUp && peer.checkpoint?.id === id) cancelCatchup(room, 'checkpoint_timeout');
      }, config.maxCheckpointMs),
    };
    armCatchupTimeout(peer, config.maxCheckpointMs);
    catchupCounters.checkpointRequests++;
    send(peer, { type: 'checkpoint_wait', id, timeoutMs: config.maxCheckpointMs });
    if (peer.catchingUp && peer.room === room) {
      send(room.players[0], { type: 'checkpoint_request', id, minimumTick: peer.checkpoint.minimumTick });
    }
  }

  function checkpointFallback(room, peer) {
    const id = peer.checkpoint?.id;
    if (!id) return;
    clearCheckpoint(peer);
    catchupCounters.checkpointFallbacks++;
    send(peer, { type: 'checkpoint_fallback', id });
    armCatchupTimeout(peer, peer.lastAckTick === 0 ? config.initialReplayAckTimeoutMs : config.ackTimeoutMs);
    pumpCatchup(room);
  }

  function beginJoinBarrier(room, peer, now) {
    if (room.joinBarrierAt !== null) return true;
    const remaining = Math.min(config.maxCatchupBarrierMs, Math.ceil(peer.catchupDeadline - now));
    if (remaining <= 0) {
      cancelCatchup(room, 'catchup_deadline');
      return false;
    }
    room.joinBarrierAt = now;
    room.joinBarrierTick = room.tick;
    room.joinBarrierDeadline = now + remaining;
    clearTimeout(room.frameTimer);
    room.frameTimer = undefined;
    peer.catchupBarrierTimer = setTimeout(() => {
      if (peer.catchingUp && peer.room === room) cancelCatchup(room, 'catchup_barrier_timeout');
    }, remaining);
    clearLiveInput(room);
    catchupCounters.barriers += 1;
    peer.lastSyncProgressAt = now;
    const message = {
      type: 'join_sync', state: 'paused', tick: room.joinBarrierTick,
      verified: peer.lastAckTick, timeoutMs: remaining,
    };
    // Notify the host first, so every subsequent guest-cancellation path can
    // explicitly release the host's bounded synchronization state.
    room.joinSyncAnnounced = true;
    send(room.players[0], message);
    if (room.phase !== 'playing' || !peer.catchingUp) return false;
    send(peer, message);
    return room.phase === 'playing' && peer.catchingUp;
  }

  function reportJoinProgress(room, peer, final = false) {
    if (room.joinBarrierAt === null || !room.joinSyncAnnounced) return;
    const now = performance.now();
    if (!final && now - peer.lastSyncProgressAt < 500) return;
    peer.lastSyncProgressAt = now;
    const message = {
      type: 'join_sync', state: 'progress', tick: room.joinBarrierTick,
      verified: peer.lastAckTick,
    };
    send(room.players[0], message);
    if (room.phase === 'playing' && peer.catchingUp) send(peer, message);
  }

  function cancelCatchup(room, reason) {
    const peer = room?.players[1];
    if (!peer?.catchingUp || room.activePlayers !== 1) return;
    telemetry.roomEvent('catchup_failed', room, reason);
    telemetry.left(peer, reason);
    clearCatchupTimers(peer);
    clearCheckpoint(peer);
    const pausedTick = peer.lastAckTick;
    room.players[1] = null;
    room.ready[1] = false;
    clearSlotInput(room, 1);
    resetPeerMembership(peer);
    const barrier = finishJoinBarrier(room);
    if (barrier.announced) clearLiveInput(room);
    catchupCounters.failed += 1;
    send(peer, { type: 'paused', reason, tick: pausedTick, p1: 0, p2: 0 });
    if (barrier.announced) send(room.players[0], { type: 'join_sync', state: 'resumed', tick: barrier.tick, joined: false });
    if (room.listed) refreshDirectory();
    scheduleFrame(room);
  }

  function failPeer(peer, reason) {
    if (!peer?.room) return;
    if (peer.catchingUp && peer.room.activePlayers === 1) cancelCatchup(peer.room, reason);
    else if (peer.slot === 2 && peer.room.phase === 'playing' && peer.room.membershipVersion > 0) {
      departGuest(peer, reason);
    } else endRoom(peer.room, reason);
  }

  function departGuest(peer, reason = 'peer_disconnected') {
    const room = peer.room;
    if (!room || room.players[1] !== peer || room.activePlayers !== 2) return endRoom(room, 'peer_disconnected');
    telemetry.left(peer, reason);
    room.players[1] = null;
    room.activePlayers = 1;
    room.ready[1] = false;
    clearSlotInput(room, 1);
    resetPeerMembership(peer, { resetLastAck: false });
    for (const pending of room.pending.values()) {
      if (pending.acks.length === 2 && pending.acks[1] === null) pending.acks[1] = DEPARTED_ACK;
    }
    if (room.nextJoin) room.nextJoin = null; // No spawn frame was issued.
    else {
      room.nextLeave = { slot: 2 };
      room.leavePending = true;
    }
    send(room.players[0], { type: 'peer', slot: 2, connected: false });
    if (room.phase !== 'playing') return;
    drainAcknowledgedFrames(room);
    if (room.listed) refreshDirectory();
  }

  function armCatchupTimeout(peer, milliseconds) {
    clearTimeout(peer.catchupTimer);
    peer.catchupTimer = setTimeout(() => {
      if (peer.catchingUp) cancelCatchup(peer.room, 'catchup_timeout');
    }, milliseconds);
  }

  function pumpCatchup(room) {
    const peer = room.players[1];
    if (room.phase !== 'playing' || room.networkRecovery || !peer?.catchingUp || !peer.catchupReady) return;
    if (peer.checkpoint) return;
    if (!room.historyAvailable) return cancelCatchup(room, 'history_limit');
    const now = performance.now();
    if (now >= peer.catchupDeadline) return cancelCatchup(room, 'catchup_deadline');
    if (room.joinBarrierDeadline !== null && now >= room.joinBarrierDeadline) {
      return cancelCatchup(room, 'catchup_barrier_timeout');
    }
    // A distant replay never freezes live play. Only the final bounded gap is
    // drained at a fixed issued tick; a guest that cannot catch the moving
    // host expires independently without delaying or resetting the solo world.
    // A wider transport window must never widen the final eight-frame gap.
    if (room.terminalTick === null && room.joinBarrierAt === null
      && room.tick - peer.lastAckTick <= Math.min(config.maxReplayInFlightFrames, 8)) {
      if (!beginJoinBarrier(room, peer, now)) return;
    }
    while (peer.catchupSentTick < room.verifiedTick) {
      const credits = config.maxReplayInFlightFrames - (peer.catchupSentTick - peer.lastAckTick);
      const available = room.verifiedTick - peer.catchupSentTick;
      const selected = peer.replayBatch || 1;
      // A distant backlog refills a whole negotiated group. Near the moving
      // verified tip, groups of at most eight prevent an intermediate gap from
      // waiting forever for a full negotiated packet. Neither path emits one
      // refill per ACK; all issued history remains bounded by the same window.
      const group = available >= selected ? selected : Math.min(selected, 8);
      if (credits < group) break;
      if (available < group && (room.joinBarrierTick === null || room.verifiedTick !== room.joinBarrierTick)) break;
      // A smaller-than-group tail still requires the fully host-verified fixed
      // final target and a full group's credits. The final gap remains <= 8.
      const length = Math.min(group, available);
      const frames = [];
      for (let index = 0; index < length; index += 1) {
        const entry = room.history[peer.catchupSentTick + index];
        if (!entry || entry.frame.tick !== peer.catchupSentTick + index + 1) return endRoom(room, 'history_corrupt');
        frames.push(entry.frame);
      }
      peer.catchupSentTick += length;
      send(peer, peer.replayBatch ? { type: 'replay_frames', frames } : frames[0]);
      if (!peer.catchingUp || room.phase !== 'playing') return;
    }
    if (room.terminalTick !== null) return;
    reportJoinProgress(room, peer, room.joinBarrierAt !== null && peer.lastAckTick === room.joinBarrierTick);
    if (room.phase !== 'playing' || !peer.catchingUp) return;
    if (room.joinBarrierAt !== null && room.pending.size === 0
      && peer.lastAckTick === room.joinBarrierTick && peer.catchupSentTick === room.joinBarrierTick) {
      const barrier = finishJoinBarrier(room);
      clearCatchupTimers(peer);
      clearLiveInput(room);
      peer.catchingUp = false;
      peer.catchupReady = false;
      peer.replayBatch = peer.replayBatchMax = 0;
      room.activePlayers = 2;
      room.nextJoin = { slot: 2, character: peer.character };
      room.everJoined = true;
      room.inputAt[1] = performance.now();
      catchupCounters.completed += 1;
      send(peer, { type: 'caught_up', tick: room.tick });
      if (room.phase !== 'playing') return;
      if (barrier.announced) send(room.players[0], { type: 'join_sync', state: 'resumed', tick: barrier.tick, joined: true });
      if (room.phase !== 'playing') return;
      send(room.players[0], { type: 'peer', slot: 2, connected: true });
      scheduleFrame(room);
    }
  }

  function joinRoom(peer, room, now, character = room.characters[1]) {
    // No await or callback boundary between checking and assigning the free slot.
    // The first processed join claims it before another socket can enter here.
    room.players[1] = peer;
    room.lastActivity = now;
    peer.room = room;
    peer.slot = 2;
    peer.lastSequence = -1;
    peer.lastAckTick = 0;
    peer.completed = false;
    peer.browseHash = null;
    peer.character = character;
    peer.catchingUp = room.phase === 'playing';
    peer.catchupReady = false;
    peer.catchupSentTick = 0;
    peer.replayBatchMax = peer.catchingUp ? Math.min(config.maxReplayBatchFrames, config.maxReplayInFlightFrames) : 0;
    peer.replayBatch = 0;
    peer.catchupDeadline = null;
    peer.lastSyncProgressAt = -Infinity;
    peer.checkpointVersion = 0;
    peer.retiredCheckpoints.length = 0;
    if (!peer.catchingUp) room.characters[1] = character;
    telemetry.joined(peer, room);
    send(peer, { type: 'joined', room: room.id, slot: 2, token: room.token });
    if (peer.catchingUp && peer.room === room) {
      catchupCounters.started += 1;
      armCatchupTimeout(peer, config.readyTimeoutMs);
      send(peer, buildPrepareMessage(room, config, true));
    } else if (room.phase === 'lobby') send(room.players[0], { type: 'peer', slot: 2, connected: true });
    if (room.listed) refreshDirectory();
  }

  function retireRoom(room, phase, reason) {
    if (!room || !rooms.has(room.id)) return [];
    telemetry.roomEvent(phase === 'completed' ? 'room_completed' : 'room_ended', room, reason);
    room.phase = phase;
    clearTimeout(room.frameTimer);
    clearTimeout(room.phaseTimer);
    clearTimeout(room.ackTimer);
    room.networkRecovery = null;
    finishJoinBarrier(room);
    room.frameTimer = room.phaseTimer = room.ackTimer = undefined;
    clearLiveInput(room);
    room.pending.clear();
    room.history = [];
    rooms.delete(room.id);
    if (room.listed) refreshDirectory();
    const members = room.players.filter(Boolean);
    // Cancel active checkpoints while peer.room still links guest -> host.
    for (const peer of members) clearCheckpoint(peer);
    for (const peer of members) {
      telemetry.left(peer, reason);
      clearCatchupTimers(peer);
      resetPeerMembership(peer, { completed: phase === 'completed' });
    }
    return members;
  }

  function endRoom(room, reason, tick = room?.tick) {
    const members = retireRoom(room, 'paused', reason);
    for (const peer of members) {
      send(peer, { type: 'paused', reason, tick, p1: 0, p2: 0 });
      if (['peer_disconnected', 'ack_timeout'].includes(reason) && !peer.rejected && peer.ws.readyState === WebSocket.OPEN) {
        // The room has been irreversibly retired. Another browser can still
        // have a native ACK or key-release input in flight while receiving
        // paused. Close this session normally and discard only its remaining
        // transport data; no late message is accepted as verified gameplay.
        closePeerGracefully(peer, 1000, reason, { retire: true });
      }
    }
  }

  function completeRoom(room, tick, complete) {
    const catching = new Set(room.players.filter((peer) => peer?.catchingUp));
    const members = retireRoom(room, 'completed', complete);
    for (const peer of members) {
      if (catching.has(peer)) {
        catchupCounters.failed += 1;
        send(peer, { type: 'paused', reason: 'room_completed', tick, p1: 0, p2: 0 });
      } else send(peer, { type: 'completed', tick, complete });
    }
  }

  function reject(peer, code, closeCode = 1008, reason = 'protocol_error') {
    if (peer.rejected) return;
    peer.rejected = true;
    telemetry.rejected(peer, code);
    send(peer, { type: 'error', code });
    failPeer(peer, reason);
    closePeerGracefully(peer, closeCode, code);
  }

  function armAckTimeout(room) {
    clearTimeout(room.ackTimer);
    room.ackTimer = undefined;
    const oldest = room.pending.values().next().value;
    if (!oldest || room.phase !== 'playing') return;
    if (room.networkRecovery) {
      const remaining = room.networkRecovery.deadline - performance.now();
      room.ackTimer = setTimeout(() => expireNetworkRecovery(room), Math.max(1, Math.ceil(remaining)));
      return;
    }
    const remaining = oldest.sentAt + config.ackTimeoutMs - performance.now();
    room.ackTimer = setTimeout(() => beginNetworkRecovery(room), Math.max(1, Math.ceil(remaining)));
  }

  function missingAckSlots(room) {
    const missing = new Set();
    for (const pending of room.pending.values()) {
      for (let index = 0; index < pending.acks.length; index++) {
        if (pending.acks[index] === null) missing.add(index + 1);
      }
    }
    return [...missing].sort();
  }

  function beginNetworkRecovery(room) {
    if (room.phase !== 'playing' || room.networkRecovery || !room.pending.size) return;
    const initialOldest = room.pending.values().next().value;
    if (performance.now() < initialOldest.sentAt + config.ackTimeoutMs) return armAckTimeout(room);
    // Keep the join barrier and the transport recovery barrier independent.
    // Cancel only the unspawned guest, resuming any announced join pause first.
    if (room.players[1]?.catchingUp) cancelCatchup(room, 'host_ack_delayed');
    if (room.phase !== 'playing' || room.networkRecovery || !room.pending.size) return;
    const oldest = room.pending.values().next().value;
    const slots = missingAckSlots(room);
    if (!slots.length) return drainAcknowledgedFrames(room);
    const now = performance.now();
    const deadline = oldest.sentAt + config.ackTimeoutMs + config.ackRecoveryTimeoutMs;
    room.networkRecovery = { throughTick: room.tick, deadline, startedAt: now };
    clearTimeout(room.frameTimer);
    room.frameTimer = undefined;
    telemetry.roomEvent('network_wait_started', room, 'ack_delayed', {
      verified_tick: room.verifiedTick, pending_frames: room.pending.size, missing_slots: slots,
      oldest_pending_tick: oldest.frame.tick, oldest_age_ms: Math.round(now - oldest.sentAt),
    });
    const message = {
      type: 'network_status', state: 'waiting', tick: room.verifiedTick,
      timeoutMs: Math.min(config.ackRecoveryTimeoutMs, Math.max(1, Math.ceil(deadline - now))), slots,
    };
    for (const member of room.players.slice(0, room.activePlayers)) {
      if (room.phase !== 'playing') break;
      send(member, message);
    }
    if (room.phase !== 'playing') return;
    if (room.listed) refreshDirectory();
    armAckTimeout(room);
  }

  function expireNetworkRecovery(room) {
    if (room.phase !== 'playing' || !room.networkRecovery) return;
    if (performance.now() < room.networkRecovery.deadline) return armAckTimeout(room);
    const slots = missingAckSlots(room);
    telemetry.roomEvent('network_wait_expired', room, 'ack_timeout', {
      verified_tick: room.verifiedTick, pending_frames: room.pending.size, missing_slots: slots,
    });
    // An absent guest does not invalidate the host's already verified work.
    // The existing membership leave path compares every ACK already received.
    const guest = room.players[1];
    if (slots.length === 1 && slots[0] === 2 && guest && room.membershipVersion > 0) {
      failPeer(guest, 'ack_timeout');
      guest.retiredClosing = true;
      send(guest, { type: 'paused', reason: 'ack_timeout', tick: room.verifiedTick, p1: 0, p2: 0 });
      closePeerGracefully(guest, 1000, 'ack_timeout', { retire: true });
      return;
    }
    endRoom(room, 'ack_timeout');
  }

  function finishNetworkRecovery(room) {
    const recovery = room.networkRecovery;
    if (!recovery || room.verifiedTick < recovery.throughTick) return;
    room.networkRecovery = null;
    telemetry.roomEvent('network_wait_finished', room, undefined, {
      verified_tick: room.verifiedTick, duration_ms: Math.round(performance.now() - recovery.startedAt),
    });
    const message = { type: 'network_status', state: 'resumed', tick: room.verifiedTick };
    for (const member of room.players.slice(0, room.activePlayers)) {
      if (room.phase !== 'playing') break;
      send(member, message);
    }
    if (room.phase === 'playing' && room.listed) refreshDirectory();
  }

  function drainAcknowledgedFrames(room) {
    for (const [tick, pending] of room.pending) {
      if (pending.acks.some((ack) => ack === null)) break;
      const [first, second] = pending.acks;
      if (second && second !== DEPARTED_ACK && first.digest !== second.digest) return endRoom(room, 'digest_mismatch', tick);
      if (second && second !== DEPARTED_ACK && first.complete !== second.complete) return endRoom(room, 'completion_mismatch', tick);
      room.verifiedTick = tick;
      for (const member of room.players.slice(0, pending.acks.length)) {
        if (member) telemetry.played(member, room, tick);
      }
      if (room.historyAvailable) {
        if (room.history.length >= config.maxHistoryFrames) {
          room.historyAvailable = false;
          room.history = [];
          catchupCounters.historyCapped += 1;
          cancelCatchup(room, 'history_limit');
          if (room.listed) refreshDirectory();
        } else room.history.push({ frame: pending.frame, ack: first });
      }
      room.pending.delete(tick);
      if (pending.frame.leave) {
        room.leavePending = false;
        if (room.listed) refreshDirectory();
      }
      if (first.complete !== null) return completeRoom(room, tick, first.complete);
    }
    finishNetworkRecovery(room);
    if (room.phase !== 'playing') return;
    armAckTimeout(room);
    pumpCatchup(room);
    scheduleFrame(room);
  }

  function scheduleFrame(room) {
    if (room.phase !== 'playing' || room.terminalTick !== null || room.frameTimer
      || room.joinBarrierAt !== null || room.networkRecovery
      || room.pending.size >= config.maxInFlightFrames) return;
    const emit = () => {
      room.frameTimer = undefined;
      if (room.phase !== 'playing' || room.terminalTick !== null
        || room.joinBarrierAt !== null || room.networkRecovery
        || room.pending.size >= config.maxInFlightFrames) return;
      const remaining = room.nextFrameDue === null ? 0 : room.nextFrameDue - performance.now();
      if (remaining > 0) {
        room.frameTimer = setTimeout(emit, Math.ceil(remaining));
        return;
      }
      if (room.tick === MAX_SEQUENCE) {
        endRoom(room, 'tick_limit');
        return;
      }
      room.tick += 1;
      room.lastFrameAt = performance.now();
      room.nextFrameDue = advanceOriginalFrameDeadline(room.nextFrameDue, room.lastFrameAt, room.frameMs);
      const sampled = [
        sampleInput(room, 0, room.lastFrameAt, config.inputTimeoutMs),
        room.activePlayers === 2 ? sampleInput(room, 1, room.lastFrameAt, config.inputTimeoutMs) : 0,
      ];
      const frame = { type: 'frame', tick: room.tick, p1: sampled[0], p2: sampled[1] };
      if (room.nextJoin) {
        frame.join = room.nextJoin;
        room.nextJoin = null;
      }
      if (room.nextLeave) {
        frame.leave = room.nextLeave;
        room.nextLeave = null;
      }
      room.pending.set(room.tick, {
        acks: Array(room.activePlayers).fill(null), sentAt: room.lastFrameAt, frame,
      });
      if (room.pending.size === 1) armAckTimeout(room);
      for (const peer of room.players.slice(0, room.activePlayers)) {
        if (room.phase !== 'playing') break;
        send(peer, frame);
      }
      scheduleFrame(room);
    };
    room.frameTimer = setTimeout(emit, room.nextFrameDue === null
      ? 0 : Math.max(0, Math.ceil(room.nextFrameDue - performance.now())));
  }

  function relayCheckpointToGuest(room, guest, transfer) {
    transfer.relaying = true;
    send(guest, transfer.header);
    // One chunk at a time keeps the original 64-KiB live send guard intact
    // even when a receiving browser or LAN socket drains slowly.
    const relay = (index) => {
      if (guest.room !== room || !guest.catchingUp || guest.checkpoint !== transfer) return;
      if (index === transfer.parts.length) {
        transfer.forwarded = true;
        transfer.parts = [];
        send(guest, { type: 'checkpoint_end', id: transfer.id });
        return;
      }
      if (guest.ws.readyState !== WebSocket.OPEN || guest.ws.bufferedAmount > MAX_LIVE_BUFFERED_BYTES) {
        cancelCatchup(room, 'checkpoint_send_failed');
        return;
      }
      const chunk = JSON.stringify({
        type: 'checkpoint_chunk', id: transfer.id, index,
        data: transfer.parts[index].toString('base64'),
      });
      try {
        guest.ws.send(chunk, (error) => {
          if (guest.checkpoint !== transfer) return;
          if (error) cancelCatchup(room, 'checkpoint_send_failed');
          else relay(index + 1);
        });
      } catch { cancelCatchup(room, 'checkpoint_send_failed'); }
    };
    relay(0);
  }

  function handleIdentify(peer, message) {
    const identity = readPlayerIdentity(message);
    if (!identity) return reject(peer, 'invalid_identity');
    if (peer.room || !telemetry.identify(peer, identity)) return reject(peer, 'identity_locked');
  }

  function handleCheckpointMessage(peer, message, checkpointChunk) {
    if (peer.slot === 1 && peer.retiredCheckpoints.includes(message.id)) return;
    const active = currentHostTransfer(peer, message);
    if (!active) return reject(peer, 'unexpected_checkpoint');
    const { room, guest, transfer } = active;
    if (message.type === 'checkpoint_unavailable') {
      if (!exactKeys(message, ['type', 'id']) || transfer.relaying || transfer.forwarded) {
        return cancelCatchup(room, 'invalid_checkpoint');
      }
      return checkpointFallback(room, guest);
    }
    if (message.type === 'checkpoint_begin') {
      if (transfer.header || !validCheckpointHeader(message, transfer, room)) {
        return cancelCatchup(room, 'invalid_checkpoint_header');
      }
      transfer.header = message;
      send(peer, { type: 'checkpoint_credit', id: transfer.id, index: 0 });
      return;
    }
    if (message.type === 'checkpoint_chunk') {
      if (!checkpointChunk) return cancelCatchup(room, 'invalid_checkpoint_chunk');
      const bytes = Buffer.from(message.data, 'base64');
      const expected = Math.min(CHECKPOINT_CHUNK_BYTES, transfer.header.bytes - transfer.received);
      if (bytes.length !== expected || bytes.toString('base64') !== message.data) {
        return cancelCatchup(room, 'invalid_checkpoint_chunk');
      }
      transfer.parts.push(bytes);
      transfer.received += bytes.length;
      send(peer, { type: 'checkpoint_credit', id: transfer.id, index: transfer.parts.length });
      return;
    }
    if (!exactKeys(message, ['type', 'id']) || !transfer.header || transfer.relaying || transfer.forwarded
      || transfer.received !== transfer.header.bytes || transfer.parts.length !== transfer.header.chunks
      || createHash('sha256').update(Buffer.concat(transfer.parts)).digest('hex') !== transfer.header.sha256) {
      return cancelCatchup(room, 'invalid_checkpoint_end');
    }
    relayCheckpointToGuest(room, guest, transfer);
  }

  function handleCheckpointApplied(peer, message) {
    const room = peer.room;
    const transfer = peer.checkpoint;
    const header = transfer?.header;
    if (!room || peer.slot !== 2 || !peer.catchingUp || !peer.catchupReady || !transfer?.forwarded || !header
      || !exactKeys(message, ['type', 'id', 'tick', 'digest', 'sha256']) || message.id !== transfer.id
      || message.tick !== header.tick || message.digest !== header.digest || message.sha256 !== header.sha256
      || room.history[message.tick - 1]?.ack.digest !== message.digest || peer.lastAckTick !== 0 || peer.catchupSentTick !== 0) {
      return reject(peer, 'invalid_checkpoint_attestation', 1008, 'checkpoint_state_mismatch');
    }
    peer.lastAckTick = header.tick;
    peer.catchupSentTick = header.tick;
    catchupCounters.restoredCheckpoints++;
    catchupCounters.checkpointBytes += header.bytes;
    clearCheckpoint(peer);
    armCatchupTimeout(peer, config.ackTimeoutMs);
    pumpCatchup(room);
  }

  function handleList(peer, message, now) {
    if (!exactKeys(message, ['type', 'swfHash'])) return reject(peer, 'invalid_message');
    if (peer.room) return reject(peer, 'already_joined');
    if (typeof message.swfHash !== 'string' || !HASH.test(message.swfHash)) return reject(peer, 'invalid_list');
    browse(peer, message.swfHash, now);
    sendRooms(peer, now);
  }

  function handleCreate(peer, message, now) {
    if (!exactKeys(message, ['type', 'swfHash', 'mode', 'map', 'characters',
      ...['settings', 'name', 'listed', 'dropIn'].filter((key) => Object.hasOwn(message, key))])) {
      return reject(peer, 'invalid_message');
    }
    if (peer.room) return reject(peer, 'already_joined');
    const settings = readSettings(message.settings);
    if (!settings || typeof message.swfHash !== 'string' || !HASH.test(message.swfHash)
      || !['Coop', 'DeathMatch'].includes(message.mode)
      || typeof message.map !== 'string' || !MAP.test(message.map)
      || !Array.isArray(message.characters) || message.characters.length !== 2
      || !message.characters.every((value) => Number.isInteger(value) && value >= 0 && value <= 3)
      || (Object.hasOwn(message, 'name') && !validRoomName(message.name))
      || (Object.hasOwn(message, 'listed') && typeof message.listed !== 'boolean')
      || (Object.hasOwn(message, 'dropIn') && typeof message.dropIn !== 'boolean')) {
      return reject(peer, 'invalid_create');
    }
    if (rooms.size >= config.maxRooms) return reject(peer, 'room_capacity');
    let id;
    do { id = randomBytes(9).toString('base64url'); } while (rooms.has(id));
    const room = {
      id,
      token: randomBytes(32).toString('base64url'),
      name: message.name ?? `Boxhead ${message.mode}`,
      listed: message.listed === true,
      dropIn: message.dropIn === true,
      swfHash: message.swfHash.toLowerCase(),
      mode: message.mode,
      map: message.map,
      characters: [...message.characters],
      settings,
      frameMs: FRAME_MS_BY_SPEED[settings.speed],
      seed: null,
      phase: 'lobby',
      players: [peer, null],
      initialPlayers: 2,
      activePlayers: 1,
      history: [],
      historyAvailable: message.dropIn === true,
      nextJoin: null,
      nextLeave: null,
      leavePending: false,
      everJoined: false,
      membershipVersion: 0,
      joinBarrierAt: null,
      joinBarrierTick: null,
      joinBarrierDeadline: null,
      joinSyncAnnounced: false,
      networkRecovery: null,
      ready: [false, false],
      masks: [0, 0],
      pressed: [0, 0],
      released: [0, 0],
      applied: [0, 0],
      neutral: [false, false],
      inputAt: [now, now],
      pending: new Map(),
      terminalTick: null,
      verifiedTick: 0,
      tick: 0,
      lastFrameAt: -Infinity,
      nextFrameDue: null,
      createdAt: now,
      lastActivity: now,
      frameTimer: undefined,
      phaseTimer: undefined,
      ackTimer: undefined,
    };
    rooms.set(id, room);
    peer.room = room;
    peer.slot = 1;
    peer.lastSequence = -1;
    peer.lastAckTick = 0;
    peer.completed = false;
    peer.browseHash = null;
    peer.checkpointVersion = 0;
    peer.retiredCheckpoints.length = 0;
    telemetry.roomEvent('room_created', room);
    telemetry.joined(peer, room);
    send(peer, { type: 'joined', room: id, slot: 1, token: room.token });
    if (room.listed) refreshDirectory();
  }

  function handleJoin(peer, message, now) {
    if (!exactKeys(message, ['type', 'room', 'token', 'swfHash',
      ...(Object.hasOwn(message, 'character') ? ['character'] : [])])) return reject(peer, 'invalid_message');
    if (peer.room) return reject(peer, 'already_joined');
    if (Object.hasOwn(message, 'character')
      && (!Number.isInteger(message.character) || message.character < 0 || message.character > 3)) {
      return reject(peer, 'invalid_join');
    }
    const room = typeof message.room === 'string' && ROOM_ID.test(message.room) ? rooms.get(message.room) : null;
    if (!room || !sameToken(room.token, message.token)) return reject(peer, 'join_denied');
    const expired = expirationReason(room, now);
    if (expired) {
      endRoom(room, expired);
      return reject(peer, 'join_denied');
    }
    if (typeof message.swfHash !== 'string' || !HASH.test(message.swfHash)
      || message.swfHash.toLowerCase() !== room.swfHash) return reject(peer, 'swf_mismatch');
    if (!canJoinRoom(room, now)) return reject(peer, 'room_full');
    joinRoom(peer, room, now, message.character);
  }

  function handleJoinOpen(peer, message, now) {
    if (!exactKeys(message, ['type', 'room', 'swfHash',
      ...(Object.hasOwn(message, 'character') ? ['character'] : [])])) return reject(peer, 'invalid_message');
    if (peer.room) return reject(peer, 'already_joined');
    if (typeof message.room !== 'string' || !ROOM_ID.test(message.room)
      || typeof message.swfHash !== 'string' || !HASH.test(message.swfHash)
      || (Object.hasOwn(message, 'character')
        && (!Number.isInteger(message.character) || message.character < 0 || message.character > 3))) {
      return reject(peer, 'invalid_join');
    }
    const room = rooms.get(message.room);
    const expired = room && expirationReason(room, now);
    if (expired) endRoom(room, expired);
    const available = room && !expired && openRoom(room, now);
    const compatible = available && room.swfHash === message.swfHash.toLowerCase();
    if (!compatible) {
      // A room can fill or disappear between display and click. Keep this
      // connection browsing so the user can choose another current room.
      browse(peer, message.swfHash, now);
      send(peer, { type: 'join_failed', room: message.room, code: available ? 'swf_mismatch' : 'unavailable' });
      sendRooms(peer, now);
      return;
    }
    joinRoom(peer, room, now, message.character);
  }

  function handleStart(peer, message, now) {
    if (!exactKeys(message, ['type'])) return reject(peer, 'invalid_message');
    const room = peer.room;
    if (!room || peer.slot !== 1 || room.phase !== 'lobby') return reject(peer, 'invalid_start');
    if (!room.players[1] && !room.dropIn) {
      send(peer, { type: 'error', code: 'not_paired' });
      return;
    }
    room.phase = 'preparing';
    room.initialPlayers = room.players[1] ? 2 : 1;
    room.activePlayers = room.initialPlayers;
    room.membershipVersion = room.dropIn ? (room.initialPlayers === 1 && room.mode === 'Coop' ? 1 : 2) : 0;
    room.historyAvailable = room.dropIn;
    room.everJoined = room.initialPlayers === 2;
    if (room.listed) refreshDirectory();
    room.seed = randomInt(1, 2147483647);
    clearLiveInput(room);
    room.lastActivity = now;
    room.phaseTimer = setTimeout(() => endRoom(room, 'ready_timeout'), config.readyTimeoutMs);
    const prepare = buildPrepareMessage(room, config);
    for (const member of room.players.slice(0, room.activePlayers)) {
      if (room.phase !== 'preparing') break;
      send(member, prepare);
    }
  }

  function handleReady(peer, message, now) {
    const batching = Object.hasOwn(message, 'replayBatch');
    const checkpoint = Object.hasOwn(message, 'checkpointVersion');
    if (!exactKeys(message, ['type', ...(batching ? ['replayBatch'] : []), ...(checkpoint ? ['checkpointVersion'] : [])])
      || (checkpoint && message.checkpointVersion !== 1 && message.checkpointVersion !== 2)) return reject(peer, 'invalid_message');
    const room = peer.room;
    if (room?.phase === 'playing' && peer.catchingUp) {
      if (peer.catchupReady) return reject(peer, 'invalid_ready');
      if (batching && (!Number.isInteger(message.replayBatch) || message.replayBatch < 1
        || message.replayBatch > peer.replayBatchMax || message.replayBatch > 64)) return reject(peer, 'invalid_ready');
      peer.replayBatch = batching ? message.replayBatch : 0;
      peer.catchupReady = true;
      peer.checkpointVersion = checkpoint ? message.checkpointVersion : 0;
      peer.catchupDeadline = now + config.maxCatchupMs;
      // This deadline is never renewed by ACKs or progress notifications.
      peer.catchupAbsoluteTimer = setTimeout(() => {
        if (peer.catchingUp) cancelCatchup(peer.room, 'catchup_deadline');
      }, config.maxCatchupMs);
      // Replaying a short verified prefix avoids the synchronous capture
      // and fresh-world restore cost when a match has only just started.
      if (checkpoint && !room.everJoined && room.players[0]?.checkpointVersion === peer.checkpointVersion
        && room.verifiedTick >= config.minCheckpointHistoryTicks) startCheckpoint(room, peer);
      else { armCatchupTimeout(peer, config.initialReplayAckTimeoutMs); pumpCatchup(room); }
      return;
    }
    if (batching || !room || room.phase !== 'preparing' || room.ready[peer.slot - 1]) return reject(peer, 'invalid_ready');
    room.ready[peer.slot - 1] = true;
    peer.checkpointVersion = checkpoint ? message.checkpointVersion : 0;
    room.lastActivity = now;
    if (room.ready.slice(0, room.activePlayers).every(Boolean)) {
      clearTimeout(room.phaseTimer);
      room.phaseTimer = undefined;
      room.phase = 'playing';
      telemetry.roomEvent('room_started', room);
      if (room.listed) refreshDirectory();
      scheduleFrame(room);
    }
  }

  function handleInput(peer, message, now) {
    if (!exactKeys(message, ['type', 'seq', 'mask',
      ...(Object.hasOwn(message, 'clear') ? ['clear'] : [])])) return reject(peer, 'invalid_message');
    const room = peer.room;
    if (!room || peer.catchingUp || !Number.isInteger(message.seq) || message.seq < 0 || message.seq > MAX_SEQUENCE
      || message.seq <= peer.lastSequence || !Number.isInteger(message.mask) || message.mask < 0 || message.mask > 131071
      || (Object.hasOwn(message, 'clear') && (message.clear !== true || message.mask !== 0))) {
      return reject(peer, 'invalid_input');
    }
    peer.lastSequence = message.seq;
    const slot = peer.slot - 1;
    if (room.joinBarrierAt !== null) {
      // Keep sequence validation, but taps/held masks received while the
      // host is frozen must not become stale actions after resumption.
      room.inputAt[slot] = now;
      room.lastActivity = now;
      return;
    }
    if (message.clear) {
      room.pressed[slot] = room.released[slot] = 0;
      room.neutral[slot] = true;
    } else {
      room.pressed[slot] |= message.mask & ~room.masks[slot] & ACTION_MASK;
      room.released[slot] |= room.masks[slot] & ~message.mask & ACTION_MASK;
    }
    room.masks[slot] = message.mask;
    room.inputAt[slot] = now;
    room.lastActivity = now;
  }

  function handleAck(peer, message, now, replayAck) {
    if (!exactKeys(message, ['type', 'tick', 'digest',
      ...(Object.hasOwn(message, 'complete') ? ['complete'] : [])])) return reject(peer, 'invalid_message');
    const room = peer.room;
    if (peer.catchingUp && room?.phase === 'playing') {
      if (!replayAck) {
        return reject(peer, 'invalid_replay_ack', 1008, 'replay_digest_mismatch');
      }
      peer.lastAckTick = message.tick;
      catchupCounters.verifiedReplayFrames += 1;
      armCatchupTimeout(peer, config.ackTimeoutMs);
      pumpCatchup(room);
      return;
    }
    const frame = room?.pending.get(message.tick);
    if (!room || room.phase !== 'playing' || !frame
      || !Number.isInteger(message.tick) || message.tick !== peer.lastAckTick + 1
      || frame.acks[peer.slot - 1] !== null
      || typeof message.digest !== 'string' || message.digest.length < 1 || message.digest.length > 256
      || !/^[!-~]+$/.test(message.digest)
      || (Object.hasOwn(message, 'complete') && !COMPLETIONS.has(message.complete))) return reject(peer, 'invalid_ack');
    peer.lastAckTick = message.tick;
    frame.acks[peer.slot - 1] = { digest: message.digest, complete: message.complete ?? null };
    telemetry.acknowledge(peer, frame.sentAt, now);
    room.lastActivity = now;
    if (message.complete !== undefined) {
      room.terminalTick = room.terminalTick === null ? message.tick : Math.min(room.terminalTick, message.tick);
      clearTimeout(room.frameTimer);
      room.frameTimer = undefined;
    }
    // A replaying spectator is checked separately against the retained
    // host native digest and never delays the live host.
    drainAcknowledgedFrames(room);
  }

  function handleMessage(peer, data, binary) {
    if (peer.rejected || peer.retiredClosing || stopping) return;
    const now = performance.now();
    peer.rateTokens = Math.min(
      config.messageBurst,
      peer.rateTokens + (now - peer.rateAt) * config.messagesPerSecond / 1000,
    );
    peer.rateAt = now;
    let message;
    let invalidJson = false;
    if (!binary && data.length <= Math.max(config.maxPayloadBytes, CHECKPOINT_WIRE_BYTES)) {
      try { message = JSON.parse(data.toString('utf8')); }
      catch { invalidJson = true; }
    }
    // A valid replay ACK consumes one server-issued, strictly ordered credit.
    // It cannot exceed the bounded replay window or be reused, and should not
    // be throttled by the live/control message budget during fast native replay.
    // Everything else, including malformed or forged ACKs, still spends a token.
    const replayAck = matchesReplayAck(peer, message);
    const checkpointChunk = validCheckpointChunk(peer, message);
    if (!replayAck && !checkpointChunk) {
      if (peer.rateTokens < 1) return reject(peer, 'rate_limited');
      peer.rateTokens -= 1;
    }
    if (binary) return reject(peer, 'binary_not_allowed', 1003);
    if (data.length > config.maxPayloadBytes && !checkpointChunk
      && !(peer.slot === 1 && peer.retiredCheckpoints.includes(message?.id) && message?.type === 'checkpoint_chunk')) {
      return reject(peer, 'message_too_large', 1009);
    }
    if (invalidJson) return reject(peer, 'invalid_json');
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') {
      return reject(peer, 'invalid_message');
    }
    peer.lastActivity = now;

    switch (message.type) {
      case 'identify': return handleIdentify(peer, message);
      case 'checkpoint_begin':
      case 'checkpoint_chunk':
      case 'checkpoint_end':
      case 'checkpoint_unavailable': return handleCheckpointMessage(peer, message, checkpointChunk);
      case 'checkpoint_applied': return handleCheckpointApplied(peer, message);
      case 'list': return handleList(peer, message, now);
      case 'create': return handleCreate(peer, message, now);
      case 'join': return handleJoin(peer, message, now);
      case 'join_open': return handleJoinOpen(peer, message, now);
      case 'start': return handleStart(peer, message, now);
      case 'ready': return handleReady(peer, message, now);
      case 'input': return handleInput(peer, message, now);
      case 'ack': return handleAck(peer, message, now, replayAck);
      default: return reject(peer, 'unknown_message');
    }
  }

  const handleHttp = createStaticHttpHandler({
    getCanonicalRoot: () => canonicalRoot,
    isReady: () => ready,
    isStopping: () => stopping,
  });

  const httpServer = http.createServer({ maxHeaderSize: 8192 }, (request, response) => {
    handleHttp(request, response).catch(() => {
      if (response.headersSent || response.destroyed) response.destroy();
      else reply(response, 500, 'internal_error', request.method === 'HEAD');
    });
  });
  httpServer.headersTimeout = 10000;
  httpServer.requestTimeout = 15000;
  httpServer.keepAliveTimeout = 5000;
  httpServer.maxRequestsPerSocket = 1000;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: Math.max(config.maxPayloadBytes, CHECKPOINT_WIRE_BYTES),
    perMessageDeflate: false,
  });

  httpServer.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    if (stopping || !ready) return rejectUpgrade(socket, 503, 'Unavailable');
    if (request.url !== '/original-ws') return rejectUpgrade(socket, 404, 'Not Found');
    if (!isAllowedUpgradeOrigin(request.headers.origin, request.headers.host)) {
      return rejectUpgrade(socket, 403, 'Forbidden');
    }
    if (peers.size >= config.maxConnections) return rejectUpgrade(socket, 429, 'Too Many Requests');
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  });

  wss.on('connection', (ws, request) => {
    const now = performance.now();
    const peer = {
      ws, remoteAddress: remoteAddress(request), room: null, slot: 0, lastSequence: -1, lastAckTick: 0,
      completed: false, rejected: false, retiredClosing: false,
      catchingUp: false, catchupReady: false, catchupSentTick: 0, catchupTimer: undefined,
      replayBatchMax: 0, replayBatch: 0,
      catchupBarrierTimer: undefined, catchupAbsoluteTimer: undefined,
      catchupDeadline: null, lastSyncProgressAt: -Infinity,
      checkpointVersion: 0, checkpoint: null, retiredCheckpoints: [],
      browseHash: null, browseUntil: 0,
      lastActivity: now, unboundSince: now, rateAt: now,
      rateTokens: config.messageBurst, alive: true, closeTimer: undefined,
    };
    peers.add(peer);
    telemetry.connected(peer);
    ws.on('message', (data, binary) => handleMessage(peer, data, binary));
    ws.on('pong', (data) => {
      peer.alive = true;
      peer.lastActivity = performance.now();
      telemetry.pong(peer, data);
    });
    ws.on('error', () => failPeer(peer, 'protocol_error'));
    ws.on('close', (code) => {
      clearTimeout(peer.closeTimer);
      peer.closeTimer = undefined;
      clearCatchupTimers(peer);
      peers.delete(peer);
      failPeer(peer, 'peer_disconnected');
      telemetry.closed(peer, code);
    });
    pingPeer(peer);
  });

  function pingPeer(peer) {
    const failed = () => { failPeer(peer, 'ping_failed'); peer.ws.terminate(); };
    try { peer.ws.ping(telemetry.ping(peer), (error) => { if (error) failed(); }); }
    catch { failed(); }
  }

  function runHousekeeping() {
    const now = performance.now();
    for (const room of rooms.values()) {
      const expired = expirationReason(room, now);
      if (expired) endRoom(room, expired);
    }
    for (const peer of peers) {
      if (peer.retiredClosing) continue;
      if (!peer.room && peer.browseHash) {
        if (now >= peer.browseUntil && peer.ws.readyState === WebSocket.OPEN) {
          closePeerGracefully(peer, 1000, 'list_timeout', { markRejected: true });
        }
        continue;
      }
      if (!peer.room && peer.completed) {
        if (now - peer.unboundSince >= config.lobbyTtlMs && peer.ws.readyState === WebSocket.OPEN) {
          closePeerGracefully(peer, 1000, 'completed', { retire: true });
        }
        continue;
      }
      if (!peer.room && !peer.rejected && now - peer.unboundSince >= config.authenticationTimeoutMs) {
        reject(peer, 'authentication_timeout');
      }
    }
  }

  function runHeartbeat() {
    for (const peer of peers) {
      if (peer.rejected || peer.ws.readyState !== WebSocket.OPEN) continue;
      if (!peer.alive) {
        reject(peer, 'heartbeat_timeout', 1008, 'heartbeat_timeout');
        continue;
      }
      peer.alive = false;
      pingPeer(peer);
    }
  }

  async function listen() {
    if (started || stopping) throw new Error('Server already started or closed');
    started = true;
    canonicalRoot = await realpath(path.resolve(config.webRoot));
    if (!(await stat(canonicalRoot)).isDirectory()) throw new Error('Web root is not a directory');
    const index = await realpath(path.join(canonicalRoot, 'index.html'));
    if (!within(canonicalRoot, index) || !(await stat(index)).isFile()) throw new Error('Web root needs a local index.html');
    await new Promise((resolve, rejectListen) => {
      const onError = (error) => { httpServer.off('listening', onListening); rejectListen(error); };
      const onListening = () => { httpServer.off('error', onError); ready = true; resolve(); };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen({ host: config.host, port: config.port });
    });
    housekeeping = setInterval(runHousekeeping, config.housekeepingMs);
    housekeeping.unref();
    heartbeat = setInterval(runHeartbeat, config.heartbeatMs);
    heartbeat.unref();
    telemetry.start(httpServer.address());
    return httpServer.address();
  }

  function close() {
    if (closePromise) return closePromise;
    stopping = true;
    ready = false;
    clearInterval(housekeeping);
    clearInterval(heartbeat);
    housekeeping = undefined;
    heartbeat = undefined;
    for (const room of rooms.values()) endRoom(room, 'server_shutdown');
    closePromise = (async () => {
      const wsClosed = new Promise((resolve) => wss.close(() => resolve()));
      for (const peer of peers) {
        if (peer.ws.readyState === WebSocket.OPEN) peer.ws.close(1001, 'server_shutdown');
      }
      const httpClosed = new Promise((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections();
      });
      const force = setTimeout(() => {
        for (const peer of peers) peer.ws.terminate();
        httpServer.closeAllConnections();
      }, config.shutdownGraceMs);
      await Promise.all([wsClosed, httpClosed]);
      clearTimeout(force);
      telemetry.stop();
    })();
    return closePromise;
  }

  return {
    listen,
    close,
    address: () => httpServer.address(),
    stats: () => ({ rooms: rooms.size, connections: peers.size, closing: stopping }),
    catchupStats: () => ({ ...catchupCounters }),
    consoleCommand: (command) => telemetry.report(command),
    recordDroppedLogs: (count) => telemetry.recordDrop(count),
  };
}
