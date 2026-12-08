import { ACTION_BITS, ACTION_MASK } from './protocol.mjs';

export function clearLiveInput(room) {
  room.masks.fill(0);
  room.pressed.fill(0);
  room.released.fill(0);
  room.applied.fill(0);
  room.neutral.fill(false);
}

export function clearSlotInput(room, slotIndex) {
  room.masks[slotIndex] = 0;
  room.pressed[slotIndex] = 0;
  room.released[slotIndex] = 0;
  room.applied[slotIndex] = 0;
  room.neutral[slotIndex] = false;
}

export function sampleInput(room, slot, now, inputTimeoutMs) {
  if (now - room.inputAt[slot] > inputTimeoutMs) {
    room.masks[slot] = room.pressed[slot] = room.released[slot] = 0;
    room.neutral[slot] = true;
  }
  if (room.neutral[slot]) {
    room.neutral[slot] = false;
    room.applied[slot] = 0;
    return 0;
  }
  let sampled = room.masks[slot] & ~ACTION_MASK;
  for (const bit of ACTION_BITS) {
    if ((room.applied[slot] & bit) && (room.released[slot] & bit)) {
      // A release is observable before a repeated press, including when both
      // arrived between network frames. At most one pending edge per action
      // is retained: rapid repeated taps coalesce instead of building a queue.
      room.released[slot] &= ~bit;
    } else if (!(room.applied[slot] & bit) && (room.pressed[slot] & bit)) {
      sampled |= bit;
      room.pressed[slot] &= ~bit;
    } else {
      sampled |= room.masks[slot] & bit;
      if (!(sampled & bit)) room.released[slot] &= ~bit;
    }
  }
  room.applied[slot] = sampled & ACTION_MASK;
  return sampled;
}
