import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { switchBotCredentials, switchBotGeneration } from '../server/switchbot/credentials.ts';

test('the SwitchBot credential generation must be a regular, exact UUID marker', async t => {
  const runtime = await mkdtemp(join(tmpdir(), 'switchbot-generation-'));
  t.after(() => rm(runtime, {recursive: true, force: true}));
  const marker = join(runtime, 'switchbot-generation');
  assert.equal(switchBotGeneration(runtime), undefined);
  const id = randomUUID();
  await writeFile(marker, id);
  assert.equal(switchBotGeneration(runtime), id);
  await writeFile(marker, id + '\n');
  assert.equal(switchBotGeneration(runtime), undefined);
  await unlink(marker);
  await writeFile(join(runtime, 'other'), id);
  await symlink(join(runtime, 'other'), marker);
  assert.equal(switchBotGeneration(runtime), undefined);
});

test('development relay cannot load packaged SwitchBot credentials', async () => {
  assert.equal(await switchBotCredentials()(), undefined);
});
