import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { z } from 'zod';
import type { ArchiveKeyProvider } from '../server/history/archive-key.ts';
import { AssertionStore } from '../server/relationships/assertion-store.ts';
import { PlaceAssociations, validatePlace } from '../server/relationships/place-associations.ts';
import { ArchiveAuthority } from '../server/history/archive-authority.ts';
import { EnvironmentHistory } from '../server/history/environment-history.ts';
import { mobilityArchiveRecords } from '../server/history/environment-fields.ts';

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

test('a different designation stays on the same confirmation card through plan expiry and explicit forgetting', async t => {
  const f = fixture(t), ownerStatus = (owner: string) => f.status[owner];
  const archive = new ArchiveAuthority(join(f.dir,'archive'), f.provider, {ownerStatus, now:f.now});
  const history = new EnvironmentHistory(archive, f.now);
  const store = new AssertionStore(f.dir, f.provider, {namespace:'designations', validate:validatePlace, ownerStatus, now:f.now});
  const questions = new Map<string,{owner:string;createdAt:number}>();
  const places = new PlaceAssociations(store, history, id=>questions.get(id), f.now);
  t.after(()=>{places.close();archive.close();});
  const ask = () => {
    const id=randomUUID(); questions.set(id,{owner:alice,createdAt:f.now()}); return id;
  };
  const suggest = (utterance_id:string, label:string, target:object) =>
    places.propose({utterance_id,label,description:'Synthetic designation',target});
  const panel = () => places.settings(alice);
  const confirm = (revision:string, proposal:string) => places.control(alice,{action:'save',revision,proposal},()=>true);
  const point = (latitude:number) => ({kind:'point',latitude,longitude:20});
  const forget = async (id:string, version:string) => {
    const {revision}=await panel();
    return places.control(alice,{action:'forget',revision,id,version},()=>true);
  };

  await archive.control(alice,(await archive.status(alice)).epoch,{action:'set',source:'mobility',enabled:true});
  const at=f.now(), date=new Date(at).toISOString();
  mobilityArchiveRecords({context_id:randomUUID(),walking:true,terrain:false,destination:{
    latitude:10,longitude:20,source:'user_provided',reference:'Synthetic plan'}},date,
    {status:'finished',requested_at:date,retrieved_at:date,origin:{latitude:11,longitude:20},
      walking:{status:'available',endpoints:[],candidates:[]}},at).forEach(history.capture(alice,'mobility')!);
  const [entry]=history.reader('mobility').readSelectedHistory({start_at:date,end_at:new Date(at+1).toISOString(),
    fields:['endpoints'],limit:1}).entries;
  await suggest(ask(),'Walking plan',{kind:'plan',plan_ref:(entry as {plan_ref:string}).plan_ref});
  const plan=await panel();
  await confirm(plan.revision,plan.proposals[0].id);
  f.setTime(at+7*86400_000-100);
  const waiting=ask();
  await suggest(waiting,'Bookshop',point(22));
  const issued=await panel(), card=issued.proposals[0].id;
  f.setTime(at+7*86400_000);
  await places.maintain();
  const afterExpiry=await panel();
  assert.equal(afterExpiry.entries.length,0);
  assert.deepEqual(afterExpiry.proposals.map(p=>p.id),[card]);
  assert.equal((await store.state(alice)).forgotAt,0);
  assert.equal((await suggest(waiting,'Bookshop',point(22))).status,'awaiting_owner_confirmation');
  await assert.rejects(confirm(issued.revision,card));
  const saved=await confirm(afterExpiry.revision,card);

  f.setTime(f.now()+1);
  const other=ask(), same=ask();
  await suggest(other,'Garden',point(47));
  await suggest(same,'Bookshop',point(23));
  const beforeForget=await panel();
  const garden=beforeForget.proposals.find(p=>p.label==='Garden')!;
  const bookshop=beforeForget.proposals.find(p=>p.label==='Bookshop')!;
  const [original]=saved.entries;
  const afterForget=await forget(original.id,original.version);
  assert.deepEqual(afterForget.proposals.map(p=>p.id),[garden.id]);
  await assert.rejects(confirm(beforeForget.revision,garden.id));
  await assert.rejects(confirm(afterForget.revision,bookshop.id));
  await assert.rejects(suggest(same,'Bookshop',point(23)));
  await assert.rejects(suggest(other,'Bookshop',point(22)));
  assert.equal((await suggest(other,'Garden',point(47))).status,'awaiting_owner_confirmation');
  assert.deepEqual((await confirm(afterForget.revision,garden.id)).entries.map(e=>e.label),['Garden']);
});

for (const action of ['save','correct','alongside'] as const) {
  test(action + ' preserves independent cards from an answered question and discards conflicts and changed links', async t => {
    const f=fixture(t);
    const store=new AssertionStore(f.dir,f.provider,{namespace:'places',validate:validatePlace,ownerStatus:id=>f.status[id],now:f.now});
    const current=new Set<string>(), answered=new Set<string>();
    const places=new PlaceAssociations(store,undefined,(id,confirming)=>
      current.has(id) && (confirming || !answered.has(id)) ? {owner:alice,createdAt:190} : undefined,f.now,owner=>owner===alice);
    t.after(()=>places.close());
    const ask=()=>{const id=randomUUID();current.add(id);return id;};
    const point=(latitude:number)=>({kind:'point',latitude,longitude:20});
    const suggest=(utterance_id:string,label:string,target:object)=>places.propose({utterance_id,label,description:'Owner designation',target});
    const saveCard=(revision:string,proposal:string)=>places.control(alice,{action:'save',revision,proposal},()=>true);
    await suggest(ask(),'Earlier place',point(19));
    const initial=await places.settings(alice);
    const [old]=(await saveCard(initial.revision,initial.proposals[0].id)).entries;
    const ref=places.lookup({query:'Earlier place'}).matches[0].place_ref;

    const question=ask();
    await suggest(question,'North entrance',point(17));
    await suggest(question,'Meeting point',point(17));
    await suggest(question,'MEETING POINT',point(19));
    await suggest(ask(),'ticket gate',point(22));
    await suggest(ask(),'From earlier place',{kind:'place',place_ref:ref});
    const before=await places.settings(alice);
    const card=(label:string)=>before.proposals.find(p=>p.label===label)!.id;
    assert.equal(before.proposals.length,4);
    const first=card('North entrance'), second=card('MEETING POINT'), duplicate=card('ticket gate'), link=card('From earlier place');
    answered.add(question);
    await assert.rejects(suggest(question,'Another place',point(16)));
    const change=action==='save' ? {} : action==='correct' ? {id:old.id,version:old.version} : {alongside:old.id,version:old.version};
    const after=await places.control(alice,{action:action==='correct'?'correct':'save',proposal:first,revision:before.revision,
      label:'Ticket gate',...change},()=>true);
    assert.deepEqual(after.proposals.map(p=>p.id),action==='save'?[second,link]:[second]);
    await assert.rejects(saveCard(before.revision,second));
    for(const rejected of [first,duplicate,...(action==='save'?[]:[link])]) await assert.rejects(saveCard(after.revision,rejected));
    const final=await saveCard(after.revision,second);
    assert(final.entries.some(e=>e.label==='MEETING POINT' && e.detail==='19, 20'));
  });
}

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
