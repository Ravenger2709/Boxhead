import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createOriginalServer } from '../../apps/original-server/service.mjs';
import { createRotatingLogger } from '../../apps/original-server/rotating-logger.mjs';
import { validateServerConfig, sameToken } from '../../apps/original-server/protocol.mjs';
import { clearLiveInput, sampleInput } from '../../apps/original-server/input-sampler.mjs';

const SWF_HASH = 'a'.repeat(64);
const CREATE = { type: 'create', swfHash: SWF_HASH, mode: 'Coop', map: 'Boxy', characters: [0, 3] };

class Client {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];
    this.waiters = [];
    this.closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
    ws.on('error', () => {});
    ws.on('message', (bytes) => {
      const value = JSON.parse(bytes.toString());
      const index = this.waiters.findIndex((row) => row.type === value.type);
      if (index < 0) this.messages.push(value);
      else {
        const [row] = this.waiters.splice(index, 1);
        clearTimeout(row.timer);
        row.resolve(value);
      }
    });
  }
  send(value) { this.ws.send(JSON.stringify(value)); }
  next(type, timeout = 3000) {
    const index = this.messages.findIndex((row) => row.type === type);
    if (index >= 0) return Promise.resolve(this.messages.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const row = { type, resolve, timer: undefined };
      row.timer = setTimeout(() => {
        const at = this.waiters.indexOf(row);
        if (at >= 0) this.waiters.splice(at, 1);
        reject(new Error(`Timed out waiting for ${type}`));
      }, timeout);
      this.waiters.push(row);
    });
  }
  async close() {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.close(1000, 'test_complete');
    return this.closed;
  }
}

test('rotating logger recovers when active log file was removed before rotation and reports drops', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'boxhead-log-recover-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let dropped = 0;
  const logger = await createRotatingLogger(directory, {
    maxBytes: 16,
    onDrop: (count) => { dropped += count; },
  });
  logger.write('first-line', true);
  // Oversized single record exceeds maxBytes and must be counted once.
  logger.write('x'.repeat(32), true);
  assert.equal(dropped, 1);
  // Remove active file before the next rotation boundary.
  await unlink(path.join(directory, 'boxhead.log'));
  logger.write('second-line', true);
  await logger.close();
  assert.equal(await readFile(path.join(directory, 'boxhead.log'), 'utf8'), 'second-line\n');
});

test('external rotating logger drops are reflected in telemetry server_status dropped_logs', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'boxhead-drop-metric-'));
  await writeFile(path.join(directory, 'index.html'), '<!doctype html><title>Fixture</title>');
  const lines = [];
  const service = createOriginalServer({
    host: '127.0.0.1', port: 0, webRoot: directory,
    logger: (line) => lines.push(line),
  });
  await service.listen();
  t.after(async () => {
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  service.recordDroppedLogs(3);
  service.consoleCommand('status');
  const status = lines
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .find((row) => row.event === 'server_status');
  assert.ok(status);
  assert.equal(status.dropped_logs, 3);
});

test('idle completed peer closing via housekeeping does not emit spurious client_rejected on late message', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'boxhead-completed-close-'));
  await writeFile(path.join(directory, 'index.html'), '<!doctype html><title>Fixture</title>');
  const lines = [];
  const service = createOriginalServer({
    host: '127.0.0.1', port: 0, webRoot: directory,
    lobbyTtlMs: 40, housekeepingMs: 15, shutdownGraceMs: 300,
    logger: (line) => lines.push(line),
  });
  await service.listen();
  const origin = `http://127.0.0.1:${service.address().port}`;
  const ws = new WebSocket(`${origin.replace('http:', 'ws:')}/original-ws`, { origin });
  const client = new Client(ws);
  t.after(async () => {
    await client.close();
    await service.close();
    await rm(directory, { recursive: true, force: true });
  });
  await once(ws, 'open');
  client.send({ ...CREATE, dropIn: true });
  await client.next('joined');
  client.send({ type: 'start' });
  await client.next('prepare');
  client.send({ type: 'ready' });
  const frame = await client.next('frame');
  client.send({ type: 'ack', tick: frame.tick, digest: 'native-done', complete: 'player dead' });
  await client.next('completed');
  // Wait for housekeeping to close the idle completed socket cleanly.
  assert.equal(await client.closed, 1000);
  const rejected = lines
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line))
    .filter((row) => row.event === 'client_rejected');
  assert.equal(rejected.length, 0);
});

test('protocol config validation and input sampler preserve exact bounds and edge coalescing', () => {
  assert.throws(() => validateServerConfig({ port: -1 }), /Invalid port/);
  assert.throws(() => validateServerConfig({ maxInFlightFrames: 33 }), /Invalid maxInFlightFrames/);
  assert.equal(sameToken('a'.repeat(43), 'a'.repeat(43)), true);
  assert.equal(sameToken('a'.repeat(43), 'b'.repeat(43)), false);
  assert.equal(sameToken('a'.repeat(43), 'short'), false);

  const room = {
    masks: [17, 0],
    pressed: [16, 0],
    released: [0, 0],
    applied: [0, 0],
    neutral: [false, false],
    inputAt: [100, 100],
  };
  assert.equal(sampleInput(room, 0, 140, 600), 17);
  // After timeout, held mask and edges neutralize cleanly.
  assert.equal(sampleInput(room, 0, 800, 600), 0);
  clearLiveInput(room);
  assert.deepEqual(room.masks, [0, 0]);
  assert.deepEqual(room.applied, [0, 0]);
});
