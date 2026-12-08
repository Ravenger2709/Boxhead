// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OriginalInput } from '../../apps/original-web/src/input';
import { OriginalSession } from '../../apps/original-web/src/session';
import { OriginalRuffleHost } from '../../apps/original-web/src/ruffle';
import { mountFullscreen } from '../../apps/original-web/src/fullscreen';
import { mountPlayerIdentity } from '../../apps/original-web/src/player-identity';
import { parseServerMessage } from '../../apps/original-web/src/protocol';
import type { LockstepBridge, StepResult } from '../../apps/original-web/src/bridge';

const HASH = 'a'.repeat(64);
const SETUP = { mode: 'Coop' as const, map: 'ROOM_Single_0001', characters: [0, 1] as [number, number] };
const stepResult = (tick: number, complete?: string): StepResult => ({
  tick,
  digest: `native-audit-${tick}`,
  players: [{ slot: 1, id: 1, x: 1, y: 0, z: 0, angle: 0, life: 200, flags: 9, state: 'State_PlayerControl', weapon: 'pistol', ammo: 999999 }],
  ...(complete ? { complete } : {}),
});

let activeInput: OriginalInput | undefined;
const cleanups: (() => void)[] = [];

afterEach(() => {
  activeInput?.destroy();
  activeInput = undefined;
  for (const cleanup of cleanups.splice(0)) cleanup();
  document.body.replaceChildren();
  localStorage.clear();
});

describe('keyboard shortcut handling in online mode', () => {
  it('does not convert modifier combos or browser function keys into game movement or swallow preventDefault', () => {
    const stage = document.createElement('div');
    stage.tabIndex = 0;
    document.body.append(stage);
    stage.focus();
    const send = vi.fn();
    activeInput = new OriginalInput(stage, send);
    activeInput.setSlot(1);
    activeInput.setEnabled(true);
    send.mockClear();

    const ctrlW = new KeyboardEvent('keydown', { code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true, composed: true });
    stage.dispatchEvent(ctrlW);
    expect(ctrlW.defaultPrevented).toBe(false);
    expect(send).not.toHaveBeenCalled();

    const f11 = new KeyboardEvent('keydown', { code: 'F11', bubbles: true, cancelable: true, composed: true });
    stage.dispatchEvent(f11);
    expect(f11.defaultPrevented).toBe(false);

    const esc = new KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true, composed: true });
    stage.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(false);

    // Normal gameplay key still prevents default and sends mask; releasing with Ctrl held still releases.
    const downW = new KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true, composed: true });
    stage.dispatchEvent(downW);
    expect(downW.defaultPrevented).toBe(true);
    expect(send).toHaveBeenLastCalledWith(1);

    const upW = new KeyboardEvent('keyup', { code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true, composed: true });
    stage.dispatchEvent(upW);
    expect(send).toHaveBeenLastCalledWith(0);
  });
});

describe('session lifecycle and parsed message handling', () => {
  it('supports receiveParsed identically, rejects active-game rooms, and ignores checkTimeout after terminal states', async () => {
    let now = 0;
    const sent: Record<string, unknown>[] = [];
    const events = {
      joined: vi.fn(), preparing: vi.fn(), prepared: vi.fn(), running: vi.fn(),
      stepped: vi.fn(), completed: vi.fn(), failed: vi.fn(),
    };
    const bridge: LockstepBridge = {
      prepare: vi.fn(async () => {}),
      step: vi.fn((tick) => stepResult(tick, tick === 2 ? 'player dead' : undefined)),
    };
    const session = new OriginalSession(
      { type: 'create', setup: SETUP, dropIn: true }, HASH, bridge,
      { send: (m) => { sent.push(m); }, close: vi.fn() }, events, () => now, () => now, async () => {},
    );
    cleanups.push(() => session.close());

    await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'joined', room: 'AuditRoom001', slot: 1, token: 'tok' })));
    await session.receiveParsed(parseServerMessage(JSON.stringify({
      type: 'prepare', ...SETUP, seed: 5, swfHash: HASH, initialPlayers: 1, membershipVersion: 1, personalProgression: true,
    })));
    await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'frame', tick: 1, p1: 0, p2: 0 })));
    await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'frame', tick: 2, p1: 0, p2: 0 })));
    await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'completed', tick: 2, complete: 'player dead' })));
    expect(session.phase).toBe('completed');

    // Advancing clock arbitrarily after completion must never trigger failure.
    now = 999_999;
    session.checkTimeout();
    expect(session.phase).toBe('completed');
    expect(events.failed).not.toHaveBeenCalled();
    expect(sent.filter((m) => m.type === 'ack')).toHaveLength(2);
  });

  it('rejects an unexpected rooms update received via receiveParsed during active gameplay', async () => {
    const events = {
      joined: vi.fn(), preparing: vi.fn(), prepared: vi.fn(), running: vi.fn(),
      stepped: vi.fn(), failed: vi.fn(),
    };
    const bridge: LockstepBridge = { prepare: vi.fn(async () => {}), step: vi.fn((tick) => stepResult(tick)) };
    const session = new OriginalSession(
      { type: 'create', setup: SETUP }, HASH, bridge,
      { send: vi.fn(), close: vi.fn() }, events, () => 0, () => 0, async () => {},
    );
    cleanups.push(() => session.close());
    await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'joined', room: 'AuditRoom002', slot: 1, token: 'tok' })));
    await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'rooms', rooms: [] })));
    expect(session.phase).toBe('failed');
    expect(events.failed).toHaveBeenCalledWith('A room list arrived during an active game.');
  });

  it('fails cleanly when synchronous checkpoint_unavailable transport send throws', async () => {
    let failSend = false;
    const events = {
      joined: vi.fn(), preparing: vi.fn(), prepared: vi.fn(), running: vi.fn(),
      stepped: vi.fn(), failed: vi.fn(),
    };
    const bridge: LockstepBridge = {
      prepare: vi.fn(async () => {}),
      step: vi.fn((tick) => stepResult(tick)),
      supportsCheckpoint: () => true,
      exportCheckpoint: () => { throw new Error('export failed'); },
    };
    const session = new OriginalSession(
      { type: 'create', setup: SETUP, dropIn: true }, HASH, bridge,
      {
        send: (msg) => { if (failSend && msg.type === 'checkpoint_unavailable') throw new Error('socket closed'); },
        close: vi.fn(),
      },
      events, () => 0, () => 0, async () => {},
    );
    cleanups.push(() => session.close());
    await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'joined', room: 'AuditRoom003', slot: 1, token: 'tok' })));
    await session.receiveParsed(parseServerMessage(JSON.stringify({
      type: 'prepare', ...SETUP, seed: 5, swfHash: HASH, initialPlayers: 1, membershipVersion: 1, personalProgression: true,
    })));
    for (let t = 1; t <= 25; t++) {
      await session.receiveParsed(parseServerMessage(JSON.stringify({ type: 'frame', tick: t, p1: 0, p2: 0 })));
    }
    failSend = true;
    await session.receiveParsed(parseServerMessage(JSON.stringify({
      type: 'checkpoint_request', id: '0123456789abcdef', minimumTick: 25,
    })));
    expect(session.phase).toBe('failed');
    expect(events.failed).toHaveBeenCalledWith('Could not transfer the world snapshot.');
  });
});

describe('defensive UI and Ruffle cleanup helpers', () => {
  it('hides nickname form via hide() without disabling future edits', () => {
    document.body.innerHTML = '<main><div id="stage-shell"><div id="stage" tabindex="0"></div></div></main>';
    const identity = mountPlayerIdentity();
    const form = document.querySelector<HTMLFormElement>('#player-profile')!;
    identity.edit();
    expect(form.hidden).toBe(false);
    identity.hide();
    expect(form.hidden).toBe(true);
    identity.edit();
    expect(form.hidden).toBe(false);
  });

  it('does not steal focus from an active text input on fullscreenchange', () => {
    document.body.innerHTML = '<div id="game-display"><div id="stage-shell"><div id="stage" tabindex="0"></div><input id="player-name" /></div><button id="fullscreen"></button><span id="fullscreen-message"></span></div>';
    const shell = document.getElementById('game-display')!;
    const stage = document.getElementById('stage')!;
    const button = document.getElementById('fullscreen') as HTMLButtonElement;
    const message = document.getElementById('fullscreen-message')!;
    const input = document.getElementById('player-name') as HTMLInputElement;
    mountFullscreen(shell, stage, button, message);
    input.focus();
    expect(document.activeElement).toBe(input);
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(document.activeElement).toBe(input);
  });

  it('tolerates a throwing Ruffle volume API in setReplayMuted', () => {
    const stage = document.createElement('div');
    document.body.append(stage);
    const host = new OriginalRuffleHost(stage);
    const player = document.createElement('div') as unknown as HTMLElement & { ruffle(): { volume: number } };
    Object.defineProperty(player, 'ruffle', {
      value: () => ({
        get volume() { return 1; },
        set volume(_v: number) { throw new Error('WASM panic'); },
      }),
    });
    stage.append(player);
    (host as unknown as { player: HTMLElement }).player = player;
    expect(() => host.setReplayMuted(true)).not.toThrow();
    expect(() => host.setReplayMuted(false)).not.toThrow();
    expect(() => host.destroy()).not.toThrow();
  });
});
