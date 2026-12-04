import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { z } from 'zod';
import type { ArchiveKeyProvider } from '../server/history/archive-key.ts';
import { AssertionStore } from '../server/relationships/assertion-store.ts';

const alice = 'a'.repeat(64), bob = 'b'.repeat(64);
const validate = (target: unknown) => z.object({identity: z.string().max(200)}).strict().parse(target);
const save = (name: string) => ({action: 'save' as const, label: name, description: 'owner supplied details',
  target: {identity: 'private-' + name}});
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'assertion-store-'));
  const keys = new Map<string, Buffer>();
  const provider: ArchiveKeyProvider = {
    async create() {
      const wrapped = randomUUID(), key = randomBytes(32);
      keys.set(wrapped, Buffer.from(key));
      return {wrapped, key};
    },
    async open(wrapped) {
      const key = keys.get(wrapped);
      if (!key) throw Error('Synthetic key missing');
      return Buffer.from(key);
    },
  };
  const status: Record<string, 'authorized' | 'unavailable' | 'revoked'> = {[alice]: 'authorized', [bob]: 'authorized'};
  let time = 200;
  const stores: AssertionStore<{identity: string}>[] = [];
  const open = (namespace = 'places', keyProvider = provider) => {
    const store = new AssertionStore(directory, keyProvider, {namespace, validate, ownerStatus: owner => status[owner], now: () => time});
    stores.push(store);
    return store;
  };
  const dir = join(directory, 'places');
  const files = () => readdirSync(dir).filter(name => name.startsWith('snapshot-'));
  t.after(() => { for (const store of stores) store.close(); for (const key of keys.values()) key.fill(0);
    rmSync(directory, {recursive: true, force: true}); });
  return {open, keys, status, dir, files, provider, now: () => time, setTime(value: number) { time = value; }};
}

test('persistence is optional and source scoped; correction has a new version and preserves unrelated assertions', async t => {
  const f = fixture(t), store = f.open();
  const first = await store.state(alice);
  assert.deepEqual(first.entries, []);
  assert.equal(first.forgotAt, 0);
  assert.equal(f.keys.size, 0);
  assert.equal(store.activeOwner(), undefined);
  const saved = await store.change(alice, first.revision, save('private entrance'));
  assert.equal(store.activeOwner(), alice);
  assert.equal(f.keys.size, 1);
  assert.equal(f.files().length, 1);
  for (const file of readdirSync(f.dir)) {
    const data = readFileSync(join(f.dir, file));
    for (const text of [alice, saved.entries[0].id, 'private entrance', 'owner supplied details']) assert(!data.includes(text));
  }
  const other = await store.change(alice, saved.revision, save('another meeting place'),
    () => store.entries(alice).some(row => row.version === saved.entries[0].version));
  const [entry, independent] = other.entries;
  f.setTime(220);
  const update = {...save('revised entrance'), action: 'correct' as const, id: entry.id, version: entry.version};
  const fixed = await store.change(alice, other.revision, update);
  assert.equal(fixed.entries[0].id, entry.id);
  assert.notEqual(fixed.entries[0].version, entry.version);
  assert.equal(fixed.entries[0].confirmedAt, 220);
  assert.equal(fixed.forgotAt, 0);
  assert.deepEqual(fixed.entries[1], independent);
  await assert.rejects(store.change(alice, fixed.revision, update));
  await assert.rejects(store.change(bob, fixed.revision, save('other household')));
  assert.throws(() => store.entries(bob));
  store.close();
  const reopened = f.open();
  await reopened.maintain();
  assert.deepEqual(await reopened.state(alice), fixed);
  assert.deepEqual(reopened.entries(alice), fixed.entries);
  assert.deepEqual((await f.open('home').state(alice)).entries, []);
});

test('stale data files and interrupted cleanup cannot revive a forgotten assertion or drop its replay cutoff', async t => {
  const f = fixture(t), store = f.open();
  const {revision} = await store.state(alice);
  const saved = await store.change(alice, revision, save('original destination'));
  const originalName = f.files()[0], data = readFileSync(join(f.dir, originalName));
  const {id, version} = saved.entries[0];
  f.setTime(230);
  const forgotten = await store.change(alice, saved.revision, {action: 'forget', id, version});
  assert.equal(forgotten.forgotAt, 230);
  assert.deepEqual(f.files(), []);
  writeFileSync(join(f.dir, originalName), data); // Data left after interruption, or put back from an old backup.
  store.close();
  const reopened = f.open();
  const current = await reopened.state(alice);
  assert.deepEqual(current, forgotten);
  assert.deepEqual(f.files(), []);
  await assert.rejects(reopened.state(bob));
  f.setTime(100); // Clock rollback must never reduce a tombstone.
  const fresh = await reopened.change(alice, current.revision, save('a different destination'));
  assert.equal(fresh.forgotAt, 230);
  const [live] = f.files();
  const bytes = readFileSync(join(f.dir, live));
  writeFileSync(join(f.dir, live), data);
  assert.throws(() => reopened.entries(alice));
  writeFileSync(join(f.dir, live), bytes);
  const removed = await reopened.change(alice, fresh.revision, {action:'forget',
    id: fresh.entries[0].id, version: fresh.entries[0].version});
  assert.equal(removed.forgotAt, 230);
  await reopened.revoke(alice);
  const replacement = await reopened.state(bob);
  assert.equal(replacement.forgotAt, 0);
  assert.notEqual(replacement.revision, removed.revision);
});

test('bounded storage rejects an oversized entry or additional enrollment while allowing in-place correction', async t => {
  const f = fixture(t), store = f.open();
  let view = await store.state(alice);
  for (const update of [{...save('fixture'), label: 'x'.repeat(121)}, {...save('fixture'), description: 'x'.repeat(501)},
    {...save('fixture'), target: {identity: 'x'.repeat(201)}}]) {
    await assert.rejects(store.change(alice, view.revision, update));
  }
  assert.equal(store.entries(alice).length, 0);
  for (let i = 0; i < 128; i++) view = await store.change(alice, view.revision, save('fixture ' + i));
  await assert.rejects(store.change(alice, view.revision, save('one too many')), /ASSERTION_LIMIT/);
  const previous = view.entries[127];
  const updated = await store.change(alice, view.revision, {...save('changed'), action: 'correct', id: previous.id, version: previous.version});
  assert.equal(updated.entries.length, 128);
  assert.deepEqual(updated.entries.slice(0, 127), view.entries.slice(0, 127));
});

test('only one revision can commit; revoked or unavailable owners and withdrawn in-flight proposals cannot write', async t => {
  const f = fixture(t);
  let pause!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { pause = resolve; });
  const pending = new Promise<void>(resolve => { resume = resolve; });
  const store = f.open('places', {...f.provider, async create() { pause(); await pending; return f.provider.create(); }});
  const first = await store.state(alice);
  let permission = true;
  const attempt = store.change(alice, first.revision, save('never admitted'), () => permission);
  await started;
  permission = false;
  resume();
  await assert.rejects(attempt);
  assert.deepEqual(store.entries(alice), []);
  assert.deepEqual(f.files(), []);
  const saved = await store.change(alice, first.revision, save('authorized'));
  const other = f.open();
  const observed = await other.state(alice);
  await store.change(alice, saved.revision, save('newer'));
  await assert.rejects(other.change(alice, observed.revision, save('stale')));
  const before = await other.state(alice);
  // The final dependency check occurs after writing the new immutable file.
  await assert.rejects(other.change(alice, before.revision, save('withdrawn at commit'), () => f.files().length <= 1));
  assert.deepEqual(await store.state(alice), before);
  assert.equal(f.files().length, 1);
  f.status[alice] = 'unavailable';
  assert.equal(store.activeOwner(), undefined);
  await assert.rejects(store.state(alice));
  await other.maintain();
  f.status[alice] = 'authorized';
  assert.deepEqual(await other.state(alice), before);
  f.status[alice] = 'revoked';
  await other.maintain();
  assert.deepEqual(f.files(), []);
  assert.deepEqual((await store.state(bob)).entries, []);
  assert.notEqual((await store.state(bob)).revision, before.revision);
});
