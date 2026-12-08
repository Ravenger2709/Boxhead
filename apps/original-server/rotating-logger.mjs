import { constants } from 'node:fs';
import { mkdir, open, rename } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { createConsoleSink } from './telemetry.mjs';

const MAX_QUEUED_BYTES = 256 * 1024;

export async function createRotatingLogger(directory, { maxBytes = 10 * 1024 * 1024, onDrop = () => {} } = {}) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'boxhead.log');
  const openLog = () => open(file, constants.O_WRONLY | constants.O_CREAT |
    constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  let handle = await openLog();
  let size;
  try {
    size = (await handle.stat()).size;
  } catch (error) {
    await handle.close();
    throw error;
  }

  const notifyDrop = (count) => {
    if (!count) return;
    try { onDrop(count); } catch { /* Logger diagnostics cannot break gameplay. */ }
  };
  const consoleSink = createConsoleSink(process.stdout, { onDrop: notifyDrop });
  let failure = false;
  let overflow = false;

  async function append(chunk) {
    if (size + chunk.length > maxBytes) {
      const closing = handle;
      handle = null;
      if (closing) await closing.close();
      try {
        await rename(`${file}.1`, `${file}.2`);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      try {
        await rename(file, `${file}.1`);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      handle = await openLog();
      size = 0;
    }
    await handle.writeFile(chunk);
    size += chunk.length;
  }

  const stream = new Writable({
    write(chunk, _encoding, callback) {
      append(chunk).then(() => callback(), callback);
    },
    destroy(error, callback) {
      const closing = handle;
      handle = null;
      Promise.resolve(closing?.close()).then(() => callback(error), callback);
    },
  });
  const closed = finished(stream, { cleanup: true }).catch(error => {
    failure = true;
    consoleSink.write(`BOXHEAD: Failed to write the rotating log (${error.code ?? 'unknown error'}).`);
  });

  return {
    write(line, archiveOnly = false) {
      // Keep the interactive DSM log concise. The rotating archive retains
      // the detailed snapshots as well as player and server events.
      if (failure || !archiveOnly) consoleSink.write(line);
      if (stream.destroyed || stream.writableEnded) return;
      const chunk = Buffer.from(`${line}\n`);
      if (chunk.length > maxBytes || stream.writableLength + chunk.length > MAX_QUEUED_BYTES) {
        notifyDrop(1);
        if (!overflow) consoleSink.write('BOXHEAD: The rotating log is dropping records because its write limit was reached.');
        overflow = true;
        return;
      }
      overflow = false;
      stream.write(chunk);
    },
    async close() {
      if (!stream.destroyed && !stream.writableEnded) stream.end();
      await closed;
      consoleSink.close();
    },
  };
}
