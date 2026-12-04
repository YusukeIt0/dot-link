import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SwitchBotContext } from '../server/switchbot/context.ts';
import { SwitchBotProvider, SwitchBotProviderError, type SwitchBotDevice } from '../server/switchbot/provider.ts';
import { ContextResponder } from '../server/context-response.ts';

const owner = 'a'.repeat(64);
const other = 'b'.repeat(64);
const meter: SwitchBotDevice = {id: 'SAMPLE-A', name: 'Hall', type: 'Meter', kind: 'physical', readable: true, operations: []};
const curtain: SwitchBotDevice = {id: 'SAMPLE-B', name: 'Study', type: 'Curtain', kind: 'physical', readable: true,
  operations: [{command: 'turnOn', parameter: 'default'}, {command: 'turnOff', parameter: 'default'}]};

function fixture(t: TestContext, request?: typeof fetch, filename = 'consent.json') {
  const dir = mkdtempSync(join(tmpdir(), 'switchbot-context-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const path = join(dir, filename);
  let generation: string | undefined = randomUUID(), authorized = true, revoked = false, now = 0;
  const provider = {
    list: async (): Promise<SwitchBotDevice[]> => [meter, curtain],
    status: async () => ({temperature: 24}),
    command: async (_device: SwitchBotDevice, _command: string, _parameter?: string) => {},
  };
  let locked = false;
  const options = {credentials: async () => generation && !locked ? {token: 'synthetic-token', secret: 'synthetic-secret', generation} : undefined,
    generation: () => generation,
    provider: (key: {token: string; secret: string}, signal: AbortSignal) => request ? new SwitchBotProvider(key, request, signal) : provider,
    ownerAuthorized: () => authorized, ownerRevoked: () => revoked, now: () => now};
  const context = new SwitchBotContext(path, options);
  const control = (enabled: boolean, operations: boolean, subject = owner) =>
    context.control({protocol: 1, epoch: context.status(subject).switchbotEpoch, enabled, operations}, subject);
  async function catalog() {
    const result = await context.read({});
    assert.ok(result && 'devices' in result && result.devices);
    return result;
  }
  return {context, control, catalog, provider, lock: () => {locked = true;}, restart: () => new SwitchBotContext(path, options),
    seedReadOnly: () => writeFileSync(path, JSON.stringify({version: 1, enabled: true, owner, generation, operations: false})),
    recorded: () => readFileSync(path, 'utf8'), rotate: () => {generation = randomUUID();},
    expired: () => {authorized = false;}, revoke: () => {revoked = true;},
    removeKey: () => {generation = undefined;}, advance: () => {now += 5 * 60_000;}};
}

test('sharing defaults off, exposes only supported operations, and persists consent alone', async t => {
  const f = fixture(t);
  let lists = 0;
  f.provider.list = async () => {lists++; return [meter, curtain];};
  await assert.rejects(f.context.read({}), {reason: 'switchbot_access_changed'});
  assert.equal(lists, 0);
  await f.control(true, true);
  const listing = await f.catalog();
  assert.equal(lists, 1);
  assert.deepEqual(listing.devices!.map(d => [d.name, d.operations.length]), [['Hall',0], ['Study',2]]);
  assert.doesNotMatch(JSON.stringify(listing), /SAMPLE-|synthetic-/);
  const target = listing.devices![0].device_ref;
  assert.equal((await f.context.read({device_ref: target}))?.state?.temperature, 24);
  await assert.rejects(f.context.operate({device_ref: target, command: 'turnOn'}), {reason: 'switchbot_unsupported'});
  assert.equal(f.context.status(other).switchbotEpoch, null);
  assert.doesNotMatch(f.recorded(), /Study|Hall|SAMPLE-|synthetic-|temperature/);
  assert.equal(f.restart().status(owner).switchbotEnabled, true);
  f.advance();
  await assert.rejects(f.context.read({device_ref: target}), {reason: 'switchbot_reference_expired'});
  f.removeKey();
  assert.equal(f.context.status(owner).switchbotEnabled, false);
  await assert.rejects(f.control(true, true), {reason: 'switchbot_credentials_unavailable'});
});

test('a saved read-only grant is durably stopped until the owner enables combined sharing', async t => {
  const f = fixture(t);
  f.seedReadOnly();
  const updated = f.restart();
  const settings = updated.status(owner);
  assert.equal(settings.switchbotConfigured, true);
  assert.equal(settings.switchbotEnabled, false);
  assert.equal(settings.switchbotOperations, false);
  assert.deepEqual(JSON.parse(f.recorded()), {version: 1, enabled: false});
  await assert.rejects(updated.read({}), {reason: 'switchbot_access_changed'});
  await assert.rejects(updated.operate({device_ref: randomUUID(), command: 'turnOn'}), {reason: 'switchbot_access_changed'});
  assert.equal(f.restart().status(owner).switchbotEnabled, false);
  const resumed = await updated.control({protocol: 1, epoch: settings.switchbotEpoch, enabled: true, operations: true}, owner);
  assert.equal(resumed.switchbotEnabled, true);
  assert.equal(resumed.switchbotOperations, true);
  assert.equal(f.restart().status(owner).switchbotOperations, true);
});

test('a failed migration leaves the old read-only record unusable', async t => {
  // The original filename fits on disk, but its atomic temporary filename cannot.
  const f = fixture(t, undefined, 'c'.repeat(250));
  f.seedReadOnly();
  const updated = f.restart();
  const settings = updated.status(owner);
  assert.equal(settings.switchbotEpoch, null);
  assert.equal(settings.switchbotEnabled, false);
  assert.equal(settings.switchbotOperations, false);
  await assert.rejects(updated.read({}), {reason: 'switchbot_access_changed'});
  await assert.rejects(updated.operate({device_ref: randomUUID(), command: 'turnOn'}), {reason: 'switchbot_access_changed'});
  assert.equal(JSON.parse(f.recorded()).operations, false);
});

test('each discovery reference permits one operation including concurrent or uncertain retries and cannot be replayed after restart', async t => {
  const f = fixture(t);
  await f.control(true, true);
  const listing = await f.catalog();
  const device_ref = listing.devices![1].device_ref;
  const action = {device_ref, command: 'turnOn'};
  let count = 0;
  f.provider.command = async () => {count++;};
  const [accepted,duplicate] = await Promise.all([f.context.operate(action), f.context.operate(action)]);
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.physical_execution, 'unverified');
  assert.deepEqual(duplicate, accepted);
  assert.equal(count, 1);
  await assert.rejects(f.context.operate({...action, command: 'turnOff'}), {reason: 'switchbot_operation_conflict'});
  await assert.rejects(f.restart().operate(action), {reason: 'switchbot_reference_expired'});
  f.provider.command = async () => {count++; throw new Error('synthetic private data');};
  const next = {...action, device_ref: (await f.catalog()).devices![1].device_ref};
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.context.operate(next), {reason: 'switchbot_command_uncertain'});
  }
  assert.equal(count, 2);
});

test('discovery immediately before dispatch catches removed or changed targets', async t => {
  const f = fixture(t);
  await f.control(true, true);
  const listing = await f.catalog(), device_ref = listing.devices![1].device_ref;
  f.provider.list = async () => [meter, {...curtain, name: 'Replacement'}];
  f.provider.command = async () => assert.fail('wrong household device');
  await assert.rejects(f.context.operate({device_ref, command:'turnOn'}), {reason:'switchbot_reference_expired'});
});

test('Bot mode verification preserves access, reference expiry, and single delivery after a lost reply', async t => {
  let onStatus: () => void | Promise<unknown> = () => {};
  let posts = 0, mode = 'switchMode';
  const requested = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/devices')) return Response.json({statusCode: 100, body: {
      deviceList: [{deviceId: 'actuator', deviceName: 'Lamp', deviceType: 'Bot'}], infraredRemoteList: [],
    }});
    if (String(input).endsWith('/status')) {
      await onStatus();
      return Response.json({statusCode: 100, body: {deviceMode: mode, power: 'off'}});
    }
    assert.equal(init?.method, 'POST');
    posts++;
    throw new Error('lost reply after physical actuation');
  };
  const f = fixture(t, requested);
  await f.control(true, true);
  const action = async () => ({device_ref: (await f.catalog()).devices![0].device_ref, command: 'turnOn'});
  const changed = await action();
  assert.equal((await f.context.read({device_ref: changed.device_ref})).state?.deviceMode, 'switchMode');
  mode = 'pressMode';
  await assert.rejects(f.context.operate(changed), {reason: 'switchbot_mode_unsupported'});
  mode = 'switchMode';
  onStatus = () => f.control(false, false);
  await assert.rejects(f.context.operate(await action()), {reason: 'switchbot_access_changed'});
  await f.control(true, true);
  onStatus = f.advance;
  await assert.rejects(f.context.operate(await action()), {reason: 'switchbot_reference_expired'});
  onStatus = f.rotate;
  await assert.rejects(f.context.operate(await action()), {reason: 'switchbot_access_changed'});
  assert.equal(posts, 0);
  await f.control(true, true);
  onStatus = () => {};
  const lost = await action();
  for (let i = 0; i < 2; i++) {
    await assert.rejects(f.context.operate(lost), {reason: 'switchbot_command_uncertain'});
  }
  assert.equal(posts, 1);
});

for (const stop of ['disable', 'disable-operations', 'expire', 'rotate', 'revoke'] as const) {
  test(`pending SwitchBot observation and action fail closed on ${stop}`, async t => {
    const f = fixture(t);
    await f.control(true, true);
    const listing = await f.catalog(), device_ref = listing.devices![1].device_ref;
    const read = f.context.responseContext(listing.response_context.arguments.switchbot_read_ids[0]);
    let resume!: () => void, started!: () => void;
    const waiting = new Promise<void>(r => {resume = r;});
    const dispatchStarted = new Promise<void>(r => {started = r;});
    f.provider.list = async () => {started(); await waiting; return [curtain];};
    f.provider.status = async () => {await waiting; return {temperature: 24};};
    f.provider.command = async () => assert.fail('revoked before dispatch');
    const observation = f.context.read({device_ref});
    const operation = f.context.operate({device_ref, command: 'turnOn'});
    await dispatchStarted;
    if (stop === 'disable') await f.control(false, false);
    if (stop === 'disable-operations') {
      f.lock();
      await f.control(true, false);
      assert.equal(f.restart().status(owner).switchbotOperations, false);
    }
    if (stop === 'expire') f.expired();
    if (stop === 'rotate') f.rotate();
    if (stop === 'revoke') {f.revoke(); f.context.status(owner);}
    resume();
    await assert.rejects(operation, {reason:'switchbot_access_changed'});
    await assert.rejects(observation, {reason:'switchbot_access_changed'});
    assert.equal(read.guard(), false);
    assert.equal(read.recallAllowed(), false);
  });
}

test('combined context rechecks SwitchBot before sending, binds owners and suppresses recall after revocation', async t => {
  const f = fixture(t);
  await f.control(true, true);
  const receipt = (await f.catalog()).response_context.arguments;
  const announcement = {...receipt, disposition: 'announce', text: 'An indoor observation.', activity_id: 'fixture-instance'};
  let recalled: (() => boolean) | undefined;
  const responder = new ContextResponder(async (_msg, guard, _location, visible) => {
    assert.equal(guard?.(), true);
    recalled = visible;
    return {message_id: randomUUID(), stored_for_g2: true, physical_display_confirmed: false};
  });
  const archives = {responseContext: () => ({owner: other, guard: () => true})};
  await assert.rejects(responder.respond({...announcement, archive_read_ids: [randomUUID()]}, {switchbot: f.context, archives}), {reason: 'context_access_changed'});
  await responder.respond(announcement, {switchbot: f.context});
  assert.equal(recalled?.(), true);
  await f.control(false, false);
  assert.equal(recalled?.(), false);
  await assert.rejects(responder.respond(announcement, {switchbot: f.context}), {reason: 'switchbot_reference_expired'});
});


test('an open settings form cannot enable a changed account, and a replacement account is free to choose another paired owner', async t => {
  const f = fixture(t);
  const oldEpoch = f.context.status(owner).switchbotEpoch;
  f.rotate();
  await assert.rejects(f.context.control({protocol: 1, epoch: oldEpoch, enabled: true, operations: true}, owner), {reason: 'switchbot_access_changed'});
  await f.control(true, true);
  const oldRead = f.context.responseContext((await f.catalog()).response_context.arguments.switchbot_read_ids[0]);
  const activeEpoch = f.context.status(owner).switchbotEpoch;
  f.rotate();
  assert.equal(oldRead.guard(), false);
  assert.equal(oldRead.recallAllowed(), false);
  assert.equal(f.context.status(owner).switchbotEnabled, false);
  assert.notEqual(f.context.status(owner).switchbotEpoch, activeEpoch);
  await f.control(true, true, other);
  assert.equal(f.context.status(other).switchbotEnabled, true);
});

test('an ambiguous provider denial retires outstanding results, without deleting credentials or silently reusing earlier reads', async t => {
  const f = fixture(t);
  await f.control(true, true);
  const listing = await f.catalog(), id = listing.response_context.arguments.switchbot_read_ids[0];
  const ref = f.context.responseContext(id);
  const device_ref = listing.devices![1].device_ref;
  let resume!: () => void, started!: () => void;
  const waiting = new Promise<void>(r => {resume = r;});
  const fetching = new Promise<void>(r => {started = r;});
  f.provider.status = async () => {started(); await waiting; return {temperature: 24};};
  const reading = f.context.read({device_ref});
  await fetching;
  f.provider.list = async () => {throw new SwitchBotProviderError('SWITCHBOT_ACCESS_OR_QUOTA');};
  await assert.rejects(f.context.read(undefined), {reason: 'switchbot_access_or_quota'});
  resume();
  await assert.rejects(reading, {reason: 'switchbot_access_changed'});
  assert.equal(ref.guard(), false);
  assert.equal(ref.recallAllowed(), false);
  await assert.rejects(f.context.operate({device_ref, command:'turnOn'}), {reason: 'switchbot_reference_expired'});
  assert.equal(f.context.status(owner).switchbotConfigured, true);
  f.provider.list = async () => [meter, curtain];
  const recovered = await f.context.read(undefined);
  assert.ok(recovered && 'devices' in recovered);
});


test('a locked credential stops use of prior receipts and operation results while still permitting control to be withdrawn', async t => {
  const f = fixture(t);
  await f.control(true, true);
  const listing = await f.catalog();
  const action = {device_ref: listing.devices![1].device_ref, command: 'turnOn'};
  const sent = await f.context.operate(action);
  const read = f.context.responseContext(sent.response_context.arguments.switchbot_read_ids[0]);
  const epoch = f.context.status(owner).switchbotEpoch;
  f.lock();
  await assert.rejects(f.context.operate(action), {reason: 'switchbot_credentials_unavailable'});
  assert.equal(read.guard(), false);
  assert.equal(read.recallAllowed(), false);
  await assert.rejects(f.context.operate(action), {reason: 'switchbot_reference_expired'});
  const result = await f.context.control({protocol: 1, epoch, enabled: true, operations: false}, owner);
  assert.equal(result.switchbotEnabled, false);
  assert.equal(result.switchbotOperations, false);
  assert.equal(f.restart().status(owner).switchbotOperations, false);
  await assert.rejects(f.control(true, true), {reason: 'switchbot_credentials_unavailable'});
});

test('a successful provider read with no shareable measurements records no observations', async t => {
  const f = fixture(t);
  await f.control(true, true);
  const listing = await f.catalog();
  Object.assign(f.provider, {status: async () => ({})});
  const result = await f.context.read({device_ref: listing.devices![0].device_ref});
  assert.equal(result.status, 'no_observations');
  assert.deepEqual(result.state, {});
});

test('a designation resolves the same hardware across renames and restart without selecting another same-name meter', async t => {
  const f = fixture(t);
  let inventory = [{...meter,name:'Meter'},{...meter,id:'SAMPLE-C',name:'Meter'}];
  f.provider.list = async () => inventory;
  const calls: string[] = [];
  const provider = f.provider as {status:(device: SwitchBotDevice) => Promise<{temperature:number}>};
  provider.status = async d => {calls.push(d.id); return {temperature:d.id===meter.id ? 30 : 21};};
  await f.control(true,true);
  const devices = (await f.catalog()).devices!;
  const first = await f.context.bindDesignation(owner,devices[0].device_ref);
  const second = await f.context.bindDesignation(owner,devices[1].device_ref);
  let valid = true;
  inventory = inventory.map(device => ({...device,name:'Living room'})).reverse();
  const next = f.restart();
  t.after(() => next.close());
  const scoped = await next.resolveDesignation(owner,first.binding,() => valid);
  assert.equal(scoped.name,'Living room');
  assert.notEqual(scoped.device_ref,devices[0].device_ref);
  assert.doesNotMatch(JSON.stringify(scoped), /SAMPLE-|accountGeneration|"grant"/);
  const reading = await next.read({device_ref:scoped.device_ref});
  assert.equal(reading.state?.temperature,30);
  assert.deepEqual(calls,[meter.id]);
  const evidence = next.responseContext(reading.response_context.arguments.switchbot_read_ids[0]);
  const otherDevice = await next.resolveDesignation(owner,second.binding,() => true);
  assert.equal((await next.read({device_ref:otherDevice.device_ref})).state?.temperature,21);
  valid=false;
  assert.equal(evidence.guard(),false); assert.equal(evidence.recallAllowed(),false);
  await assert.rejects(next.read({device_ref:scoped.device_ref}),{reason:'switchbot_reference_expired'});
  assert.equal((await next.read({device_ref:otherDevice.device_ref})).state?.temperature,21);
  await assert.rejects(next.resolveDesignation(other,first.binding,() => true),{reason:'switchbot_reference_expired'});
});

test('a missing, duplicated or replaced inventory record cannot be recovered by name or another device type', async t => {
  const f=fixture(t);
  let inventory: SwitchBotDevice[]=[meter];
  f.provider.list=async()=>inventory;
  await f.control(true,true);
  const ref=(await f.catalog()).devices![0].device_ref;
  const selected=await f.context.bindDesignation(owner,ref);
  const resolved=await f.context.resolveDesignation(owner,selected.binding,()=>true);
  const receipt=f.context.responseContext(resolved.response_context.arguments.switchbot_read_ids[0]);
  for (const different of [[],[{...meter,id:'SAMPLE-D'}],[meter,meter],[{...meter,type:'New type'}]]) {
    inventory=different;
    await assert.rejects(f.context.resolveDesignation(owner,selected.binding,()=>true),{reason:'switchbot_reference_expired'});
  }
  assert.equal(receipt.guard(),false); assert.equal(receipt.recallAllowed(),false);
  inventory=[meter];
  const reappeared=await f.context.resolveDesignation(owner,selected.binding,()=>true);
  assert.ok(reappeared.device_ref);
  assert.equal(receipt.recallAllowed(),false);
  await assert.rejects(f.context.read({device_ref:resolved.device_ref}),{reason:'switchbot_reference_expired'});
});

test('a saved hardware binding cannot cross a stopped grant or credential rotation, even over restart', async t => {
  const f=fixture(t);
  await f.control(true,true);
  const first=await f.context.bindDesignation(owner,(await f.catalog()).devices![0].device_ref);
  await f.control(false,false);
  await f.control(true,true);
  const fresh=await f.context.bindDesignation(owner,(await f.catalog()).devices![0].device_ref);
  assert.notEqual(first.binding.grant,fresh.binding.grant);
  const restart=f.restart(); t.after(()=>restart.close());
  assert.equal(restart.bindingStatus(owner,first.binding),'retired');
  assert.equal(restart.bindingStatus(owner,fresh.binding),'active');
  await assert.rejects(restart.resolveDesignation(owner,first.binding,()=>true),{reason:'switchbot_reference_expired'});
  f.rotate();
  assert.equal(restart.bindingStatus(owner,fresh.binding),'retired');
  await assert.rejects(restart.resolveDesignation(owner,fresh.binding,()=>true),{reason:'switchbot_access_changed'});
});

test('a saved operation checks the current designation at dispatch and preserves the original retry identity', async t => {
  const f=fixture(t);
  await f.control(true,true);
  const target=await f.context.bindDesignation(owner,(await f.catalog()).devices![1].device_ref);
  let valid=true, posted=0;
  const bound=await f.context.resolveDesignation(owner,target.binding,()=>valid);
  let release!:()=>void, started!:()=>void;
  const gate=new Promise<void>(done=>{release=done;});
  const ready=new Promise<void>(done=>{started=done;});
  const provider=f.provider as {command:(device:SwitchBotDevice,command:string,parameter?:string,beforeSend?:()=>void)=>Promise<void>};
  provider.command=async (_device,_command,_parameter,beforeSend)=>{started();await gate;beforeSend!();posted++;};
  const request={kind:'current_request',utterance_id:randomUUID(),owner_text:'Open the study curtain.'};
  const args={device_ref:bound.device_ref,command:'turnOn',operation_intent:request};
  const authority=()=>()=>true;
  await assert.rejects(f.context.operate({device_ref:bound.device_ref,command:'turnOn'},authority),{reason:'switchbot_operation_intent_unavailable'});
  const first=f.context.operate(args,authority);
  await ready;
  const retry=f.context.operate(args,authority);
  valid=false;release();
  await assert.rejects(first,{reason:'switchbot_reference_expired'});
  await assert.rejects(retry,{reason:'switchbot_reference_expired'});
  assert.equal(posted,0);
  const next=await f.context.resolveDesignation(owner,target.binding,()=>true);
  provider.command=async (_device,_command,_parameter,beforeSend)=>{beforeSend!();posted++;throw new Error('Synthetic lost acknowledgement');};
  for(let i=0;i<2;i++) await assert.rejects(f.context.operate({...args,device_ref:next.device_ref},authority),{reason:'switchbot_command_uncertain'});
  assert.equal(posted,1);
});

test('a changed instruction stops only the bound command before its network dispatch',async t=>{
  const f=fixture(t); await f.control(true,true);
  const stable=await f.context.bindDesignation(owner,(await f.catalog()).devices![1].device_ref);
  const bound=await f.context.resolveDesignation(owner,stable.binding,()=>true);
  let current=true,posted=0,start!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{start=r}),gate=new Promise<void>(r=>{release=r});
  const provider=f.provider as {command:(device:SwitchBotDevice,command:string,parameter?:string,beforeSend?:()=>void)=>Promise<void>};
  provider.command=async(_device,_command,_parameter,beforeSend)=>{start();await gate;beforeSend!();posted++;};
  const intent={kind:'standing_instruction',utterance_id:randomUUID(),owner_text:'While I am here, open only the study curtain when I ask.'};
  const operation=f.context.operate({device_ref:bound.device_ref,command:'turnOn',operation_intent:intent},()=>()=>current);
  await started;current=false;release();
  await assert.rejects(operation,{reason:'switchbot_operation_intent_unavailable'});
  assert.equal(posted,0);
});

test('local discovery distinguishes the issuing reader, available evidence, expiry and current designation version', async t => {
  const f=fixture(t);
  await f.control(true,true);
  const devices=(await f.catalog()).devices!;
  let current=true;
  const bound=await f.context.bindDesignation(owner,devices[1].device_ref);
  const selected=await f.context.resolveDesignation(owner,bound.binding,()=>current);
  f.provider.list=async()=>assert.fail('Discovery fetched inventory');
  f.provider.status=async()=>assert.fail('Discovery fetched a status');
  const selectable=f.context.selectableDevice.bind(f.context);
  assert.equal(selectable(devices[0].device_ref,'inventory','state'),true);
  assert.equal(selectable(devices[0].device_ref,'inventory','operations'),false);
  assert.equal(selectable(devices[1].device_ref,'designation','operations'),false);
  assert.equal(selectable(selected.device_ref,'inventory','state'),false);
  assert.equal(selectable(selected.device_ref,'designation','operations'),true);
  current=false;
  assert.equal(selectable(selected.device_ref,'designation','operations'),false);
  f.advance();
  assert.equal(selectable(devices[1].device_ref,'inventory','operations'),false);
  f.expired();
  assert.equal(selectable(selected.device_ref,'designation','state'),false);
});
