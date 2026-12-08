import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createRotatingLogger } from '../../apps/original-server/rotating-logger.mjs';

test('rotating log retains the three latest files across restarts and counts UTF-8 bytes', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'boxhead-log-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { maxBytes: 12 };
  const first = await createRotatingLogger(directory, options);
  first.write('00-я', true);
  first.write('01-я', true);
  first.write('02-я', true);
  await first.close();

  const next = await createRotatingLogger(directory, options);
  for (const line of ['03-я', '04-я', '05-я', '06-я', '07-я']) next.write(line, true);
  await next.close();

  assert.deepEqual((await readdir(directory)).sort(), ['boxhead.log', 'boxhead.log.1', 'boxhead.log.2']);
  assert.equal(await readFile(path.join(directory, 'boxhead.log'), 'utf8'), '06-я\n07-я\n');
  assert.equal(await readFile(path.join(directory, 'boxhead.log.1'), 'utf8'), '04-я\n05-я\n');
  assert.equal(await readFile(path.join(directory, 'boxhead.log.2'), 'utf8'), '02-я\n03-я\n');
});
