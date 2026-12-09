import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { LocationContext } from '../server/location.ts';
import { WebhookSender } from '../server/webhook.ts';
import { Bridge } from '../server/bridge.ts';
import { rpc } from '../server/http.ts';
import { phoneLocation } from '../src/location-fix.ts';
import { reconcileHistory } from '../src/message-history.ts';

const owner = 'a'.repeat(64);
const request = {name: 'location.updated', arguments: {session_id: 'personal-g2'}, delivery: {mode: 'webhook', url: 'https://callback.example.test/location', secret: 'whsec_' + randomBytes(32).toString('base64')}};
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function fixture(t: {after: (fn: () => void) => void}) {
  const directory = mkdtempSync(join(tmpdir(), 'dot-location-'));
  let time = Date.now();
  let ownerAllowed = true;
  let beforeAnnouncement: (() => Promise<void>) | undefined;
  const events: any[] = [];
  const sender = new WebhookSender(async (_url, raw) => {
    const e = JSON.parse(raw);
    if (e.type === 'verification') return {status: 200, body: JSON.stringify({challenge: e.challenge})};
    events.push(e); return {status: 202, body: '{}'};
  });
  const bridge = new Bridge(join(directory, 'bridge.json'), sender, ['callback.example.test']);
  const path = join(directory, 'location.json');
  const create = () => new LocationContext(path, sender, ['callback.example.test'], async (input, guard, location) => {
    await beforeAnnouncement?.();
    return bridge.sendMessage(input, guard, location);
  }, () => time, () => ownerAllowed);
  const context = create();
  t.after(() => {context.close(); bridge.close(); rmSync(directory, {recursive: true, force: true});});
  const sharing = randomUUID();
  let sequence = 0;
  const fix = (latitude = 10, accuracy = 5) => ({latitude, longitude: 20, accuracy, measured_at: new Date(time).toISOString()});
  const update = (latitude = 10, accuracy = 5) => context.update({sharing_id: sharing, sequence: ++sequence, fix: fix(latitude, accuracy)}, owner);
  const enable = () => context.control({sharing_id: sharing, enabled: true}, owner);
  const disable = () => context.control({sharing_id: sharing, enabled: false}, owner);
  const observe = (north: number, values: {speed?: number; heading?: number; accuracy?: number} = {}) =>
    context.update({sharing_id: sharing, sequence: ++sequence,
      fix: {...fix(10 + north / 111_195), ...values}}, owner);
  return {context, create, bridge, path, events, fix, update, observe, enable, disable, sharing, advance: (ms: number) => {time += ms;},
    revokeOwner: () => {ownerAllowed = false;}, beforeAnnouncement: (hook: () => Promise<void>) => {beforeAnnouncement = hook;}};
}

const respond = (f: ReturnType<typeof fixture>, args: unknown) => rpc(f.bridge,
  {jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'respond_to_location', arguments: args}}, undefined, f.context) as Promise<any>;
function rejection(result: any, reason: string) {
  assert.equal(result.error?.code, reason === 'internal_error' ? -32603 : -32602);
  assert.deepEqual(result.error.data, {reason});
  assert.equal(result.result, undefined);
  assert.doesNotMatch(result.error.message, /subscription|callback/);
}

test('location answers pair with the question, follow-ups stay after it, and retries cannot change the association', async t => {
  const f=fixture(t); f.enable(); f.update();
  await f.bridge.subscribe({...request,name:'utterance.created'});
  const utterance_id=randomUUID(); await f.bridge.submit({id:utterance_id,text:'Synthetic nearby-place question'});
  const first={context_id:f.context.read().context!.context_id,utterance_id,disposition:'announce',text:'First location answer'};
  await respond(f,{context_id:first.context_id,disposition:'silent'});
  assert.equal((await respond(f,first)).result.structuredContent.stored_for_g2,true);
  assert.equal(f.bridge.history()[0].reply,first.text);
  assert.equal(f.bridge.history()[0].location_sharing_id,f.sharing);
  assert.ok(f.bridge.history()[0].location_expires_at);
  assert.equal(f.bridge.outboundHistory().length,0);
  assert.equal(f.bridge.pending().utterances.length,0);
  await respond(f,first);
  rejection(await respond(f,{...first,utterance_id:undefined}),'conflicting_decision');
  rejection(await respond(f,{...first,utterance_id:randomUUID()}),'utterance_unknown');
  f.advance(1000);f.update();
  const followup={context_id:f.context.read().context!.context_id,utterance_id,disposition:'announce',text:'Location follow-up'};
  await respond(f,followup);
  const pages=reconcileHistory([], [...f.bridge.history(),...f.bridge.outboundHistory()],true,()=>true).messages;
  assert.deepEqual(pages.map(p=>[p.text,p.reply]),[['Synthetic nearby-place question','First location answer'],['','Location follow-up']]);
  await assert.rejects(f.bridge.reply({utterance_id,text:'Summary'}),/different reply/);
});

test('one unchanged context answers distinct questions independently after proactive silence', async t => {
  const f=fixture(t); f.enable(); f.update();
  await f.bridge.subscribe({...request,name:'utterance.created'});
  const context_id=f.context.read().context!.context_id;
  const silent={context_id,disposition:'silent'};
  const silence=await respond(f,silent);
  const answers=[];
  for (const text of ['First question', 'Second question']) {
    const utterance_id=randomUUID(); await f.bridge.submit({id:utterance_id,text});
    assert.equal(f.context.read().context!.context_id,context_id);
    const input={context_id,utterance_id,disposition:'announce',text:`Answer to ${text}`};
    const receipt=await respond(f,input);
    assert.equal(receipt.result.structuredContent.stored_for_g2,true);
    assert.notEqual(receipt.result.structuredContent.message_id,context_id);
    assert.deepEqual(await respond(f,input),receipt);
    rejection(await respond(f,{...input,text:'Changed answer'}),'conflicting_decision');
    answers.push({input,receipt});
  }
  assert.notEqual(answers[0].receipt.result.structuredContent.message_id,answers[1].receipt.result.structuredContent.message_id);
  assert.deepEqual(await respond(f,silent),silence);
  assert.deepEqual(f.bridge.history().map(q=>[q.id,q.reply]),answers.map(a=>[a.input.utterance_id,a.input.text]));
  assert.equal(f.bridge.pending().utterances.length,0);
  assert.equal(f.bridge.outboundHistory().length,0);
  assert.deepEqual(f.context.read().recent_announcements,answers.map(a=>a.input.text));
  const deleted = 'question:' + answers[0].input.utterance_id;
  f.context.forgetConversation('b'.repeat(64), deleted);
  assert.deepEqual(f.context.read().recent_announcements, answers.map(a => a.input.text));
  f.context.forgetConversation(owner, deleted);
  assert.deepEqual(f.context.read().recent_announcements, [answers[1].input.text]);

});

test('proactive decisions and linked answers remain independent in both concurrent queue orders', async t => {
  for (const proactiveFirst of [true,false]) for (const disposition of ['silent','announce']) {
    const f=fixture(t); f.enable(); f.update();
    await f.bridge.subscribe({...request,name:'utterance.created'});
    const utterance_id=randomUUID(); await f.bridge.submit({id:utterance_id,text:'Question'});
    const context_id=f.context.read().context!.context_id;
    const proactive={context_id,disposition,...(disposition==='announce'?{text:'Independent update'}:{})};
    const answer={context_id,utterance_id,disposition:'announce',text:'Question answer'};
    const operations=proactiveFirst?[proactive,answer]:[answer,proactive];
    const results=await Promise.all(operations.map(input=>respond(f,input)));
    for(let i=0;i<operations.length;i++) {
      assert.ok(results[i].result);
      assert.deepEqual(await respond(f,operations[i]),results[i]);
    }
    assert.equal(f.bridge.history()[0].reply,answer.text);
    assert.deepEqual(f.bridge.outboundHistory().map(m=>m.reply),disposition==='announce'?['Independent update']:[]);
    assert.deepEqual(f.context.read().recent_announcements,operations.filter(p=>p.disposition==='announce').map(p=>p.text));
    assert.equal(f.context.status().locationAnnouncementCount,disposition==='announce'?2:1);
  }
});

test('an explicit answer does not consume the pending proactive location event', async t => {
  const f=fixture(t); await f.context.subscribe(request);
  await f.bridge.subscribe({...request,name:'utterance.created'});
  f.enable(); f.update(); await flush();
  const read=f.context.read().context!;
  assert.ok(read.update_id);
  const utterance_id=randomUUID(); await f.bridge.submit({id:utterance_id,text:'Question'});
  assert.equal((await respond(f,{context_id:read.context_id,utterance_id,disposition:'announce',text:'Answer'})).result.structuredContent.stored_for_g2,true);
  assert.equal(f.context.read().context!.update_id,read.update_id);
  assert.equal(f.events.filter(e=>e.name==='location.updated').length,1);
  await respond(f,{context_id:read.context_id,disposition:'silent'});
  assert.equal(f.context.read().context!.update_id,null);
  assert.deepEqual(f.context.read().recent_announcements,['Answer']);
});

test('bridge retry identity survives outcome eviction without duplicate answers or overwritten content', async t => {
  const f=fixture(t); f.enable(); f.update();
  await f.bridge.subscribe({...request,name:'utterance.created'});
  const context_id=f.context.read().context!.context_id;
  const inputs=[];
  let firstReceipt:any;
  for(let i=0;i<31;i++) {
    const utterance_id=randomUUID(); await f.bridge.submit({id:utterance_id,text:`Question ${i}`});
    const input={context_id,utterance_id,disposition:'announce',text:`Answer ${i}`};
    inputs.push(input);
    const receipt=await respond(f,input);
    assert.equal(receipt.result.structuredContent.stored_for_g2,true);
    if(i===0)firstReceipt=receipt;
  }
  assert.deepEqual(f.context.read().recent_announcements,inputs.slice(-5).map(p=>p.text));
  let bridgeAttempts=0; f.beforeAnnouncement(async()=>{bridgeAttempts++;});
  const before=f.bridge.history();
  rejection(await respond(f,{...inputs[0],text:'Conflicting retry after eviction'}),'conflicting_decision');
  assert.equal(bridgeAttempts,1,'conflict must come from the bridge after outcome eviction');
  assert.deepEqual(await respond(f,inputs[0]),firstReceipt);
  assert.equal(bridgeAttempts,2);
  assert.deepEqual(f.bridge.history(),before);
  assert.equal(f.bridge.outboundHistory().length,0);
  assert.equal(f.bridge.pending().utterances.length,0);
});

test('unknown question and failed linked location persistence cannot consume the decision', async t=>{
  const f=fixture(t);f.enable();f.update();
  const context_id=f.context.read().context!.context_id;
  rejection(await respond(f,{context_id,utterance_id:randomUUID(),disposition:'announce',text:'Unknown'}),'utterance_unknown');
  assert.equal(f.context.status().locationDecisionAt,null);
  await f.bridge.subscribe({...request,name:'utterance.created'});
  const utterance_id=randomUUID();await f.bridge.submit({id:utterance_id,text:'Question'});
  const input={context_id,utterance_id,disposition:'announce',text:'Answer'};
  const blocked=join(dirname(f.path),'bridge.json.tmp');mkdirSync(blocked);
  rejection(await respond(f,input),'internal_error');
  assert.equal(f.bridge.history()[0].reply,undefined);assert.equal(f.context.status().locationDecisionAt,null);
  rmSync(blocked,{recursive:true});await respond(f,input);
  assert.equal(f.bridge.history()[0].reply,'Answer');assert.equal(f.bridge.outboundHistory().length,0);
});

test('location response argument errors expose fixed reasons, never submitted values', async t => {
  const f = fixture(t); f.enable(); f.update();
  const context_id = f.context.read().context!.context_id;
  const secret = 'PRIVATE-CONTENT-https://callback.invalid/secret';
  const cases: [unknown, string][] = [
    [undefined, 'invalid_arguments'], [null, 'invalid_arguments'],
    [{context_id: secret, disposition: 'silent'}, 'invalid_arguments'],
    [{context_id, disposition: secret}, 'invalid_arguments'],
    [{context_id, disposition: 'silent', extra: secret}, 'invalid_arguments'],
    ...['', ' ', null, 5].map(text => [{context_id, disposition: 'silent', text}, 'invalid_arguments'] as [unknown, string]),
    [{context_id, disposition: 'silent', text: secret}, 'text_not_allowed_for_silent'],
    [{context_id, disposition: 'silent', utterance_id: randomUUID()}, 'invalid_arguments'],
    [{context_id, disposition: 'announce'}, 'text_required_for_announcement'],
    [{context_id, disposition: 'announce', text: ''}, 'invalid_arguments'],
    [{context_id, disposition: 'announce', text: 'x'.repeat(2001)}, 'invalid_arguments'],
  ];
  for (const [args, reason] of cases) {
    const result = await respond(f, args); rejection(result, reason);
    assert(!JSON.stringify(result).includes(secret));
    assert(!JSON.stringify(result).includes(context_id));
  }
  assert.equal(f.context.status().locationDecisionAt, null);
  assert.equal(f.bridge.outboundHistory().length, 0);
  assert.equal(f.context.status().locationSubscribed, false);
  const success = await respond(f, {context_id, disposition: 'silent'});
  assert.deepEqual(success.result.structuredContent, {stored_for_g2: false});
  assert.deepEqual(await respond(f, {context_id, disposition: 'silent'}), success);
});

test('location reasons distinguish unknown context, stopped sharing, expired lease and revoked pairing', async t => {
  for (const change of ['unknown', 'off', 'lease', 'pairing'] as const) {
    const f = fixture(t); f.enable(); f.update();
    const id = f.context.read().context!.context_id;
    if (change === 'off') f.disable();
    if (change === 'lease') f.advance(90_001);
    if (change === 'pairing') f.revokeOwner();
    rejection(await respond(f, {context_id: change === 'unknown' ? randomUUID() : id, disposition: 'silent'}),
      change === 'unknown' ? 'context_unknown' : 'sharing_inactive');
    assert.equal(f.context.status().locationDecisionAt, null);
    assert.equal(f.bridge.outboundHistory().length, 0);
  }
});

test('a fresh latest fix does not hide an expired read context, including the 90-second boundary', async t => {
  const f = fixture(t); f.enable(); f.update();
  const id = f.context.read().context!.context_id;
  f.advance(89_000); f.update();
  f.advance(1000);
  const atBoundary = await respond(f, {context_id: id, disposition: 'silent'});
  assert.deepEqual(atBoundary.result.structuredContent, {stored_for_g2: false});
  // Another context can expire while the current measurement and lease stay fresh.
  const next = f.context.read().context!.context_id;
  f.advance(90_001); f.update();
  assert.equal(f.context.status().locationFresh, true);
  rejection(await respond(f, {context_id: next, disposition: 'silent'}), 'context_expired');
  // Accepted identical retries remain idempotent even after the original fix expires.
  assert.deepEqual(await respond(f, {context_id: id, disposition: 'silent'}), atBoundary);
  assert.deepEqual((await respond(f, {context_id: f.context.read().context!.context_id, disposition: 'silent'})).result.structuredContent,
    {stored_for_g2: false});
});

test('a stale latest fix with an active sharing lease returns context_expired', async t => {
  const f = fixture(t); f.enable(); f.update();
  const id = f.context.read().context!.context_id;
  f.advance(90_001); f.context.update({sharing_id: f.sharing, sequence: 2}, owner);
  assert.equal(f.context.status().locationSharing, true);
  rejection(await respond(f, {context_id: id, disposition: 'silent'}), 'context_expired');
});

test('successive noisy fixes reject with moved_too_far and permit a fresh stable silent decision', async t => {
  const f = fixture(t); f.enable(); f.update(10, 100);
  let id = f.context.read().context!.context_id;
  f.advance(7000); f.update(10.0011, 100);
  rejection(await respond(f, {context_id: id, disposition: 'silent'}), 'moved_too_far');
  id = f.context.read().context!.context_id;
  f.advance(7000); f.update(10, 100);
  rejection(await respond(f, {context_id: id, disposition: 'silent'}), 'moved_too_far');
  assert.equal(f.context.status().locationDecisionAt, null);
  id = f.context.read().context!.context_id;
  f.advance(15_000); f.update(10.0001, 100);
  assert.deepEqual((await respond(f, {context_id: id, disposition: 'silent'})).result.structuredContent, {stored_for_g2: false});
  assert.equal(f.bridge.outboundHistory().length, 0);
});

test('conflicting decisions return a reason and never overwrite the original announcement', async t => {
  const f = fixture(t); f.enable(); f.update();
  const context_id = f.context.read().context!.context_id;
  const first = await respond(f, {context_id, disposition: 'announce', text: 'Original synthetic announcement'});
  assert.equal(first.result.structuredContent.stored_for_g2, true);
  for (const args of [{context_id, disposition: 'silent'}, {context_id, disposition: 'announce', text: 'Changed'}]) {
    rejection(await respond(f, args), 'conflicting_decision');
  }
  assert.equal(f.bridge.outboundHistory().length, 1);
  assert.equal(f.bridge.outboundHistory()[0].reply, 'Original synthetic announcement');
});

test('announcement revalidation reports the reason when context changes before storage', async t => {
  for (const linked of [false,true]) for (const change of ['off', 'move', 'expire', 'replace', 'pairing'] as const) {
    const f = fixture(t); f.enable(); f.update();
    await f.bridge.subscribe({...request,name:'utterance.created'});
    const utterance_id=randomUUID();await f.bridge.submit({id:utterance_id,text:'Question'});
    const id = f.context.read().context!.context_id;
    f.beforeAnnouncement(async () => {
      if (change === 'off') f.disable();
      if (change === 'move') f.update(10.01);
      if (change === 'expire') { f.advance(90_001); f.update(); }
      if (change === 'pairing') f.revokeOwner();
      if (change === 'replace') {
        const sharing_id = randomUUID(); f.context.control({sharing_id, enabled: true}, owner);
        f.context.update({sharing_id, sequence: 1, fix: f.fix()}, owner);
      }
    });
    rejection(await respond(f, {context_id: id, ...(linked?{utterance_id}:{}), disposition: 'announce', text: 'Must not be stored'}),
      {off: 'sharing_inactive', move: 'moved_too_far', expire: 'context_expired', replace: 'context_unknown', pairing:'sharing_inactive'}[change]);
    assert.equal(f.bridge.outboundHistory().length, 0);
    assert.equal(f.bridge.history()[0].reply,undefined);
    assert.equal(f.context.status().locationDecisionAt, null);
  }
});

test('unexpected location failures return a fixed internal_error without leaking error details', async t => {
  const f = fixture(t); f.enable(); f.update();
  const secret = 'PRIVATE-ERROR-https://callback.invalid/secret';
  f.beforeAnnouncement(async () => {throw new Error(secret);});
  const result = await respond(f, {context_id: f.context.read().context!.context_id, disposition: 'announce', text: secret});
  rejection(result, 'internal_error');
  assert(!JSON.stringify(result).includes(secret));
  assert.equal(f.bridge.outboundHistory().length, 0);
  assert.equal(f.context.status().locationDecisionAt, null);
  // An unsuccessful announcement must not poison later silent decisions.
  assert.deepEqual((await respond(f, {context_id: f.context.read().context!.context_id, disposition: 'silent'})).result.structuredContent,
    {stored_for_g2: false});
});

test('location consent, subscription and current data stay separate from voice and persisted coordinates', async t => {
  const f = fixture(t);
  assert.throws(() => f.update());
  await f.bridge.subscribe({...request, name: 'utterance.created'});
  await f.context.subscribe(request);
  assert.equal(f.context.read().context, null);
  f.enable(); f.update(); await flush();
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0].name, 'location.updated');
  assert.deepEqual(Object.keys(f.events[0].data).sort(), ['session_id', 'update_id']);
  assert.deepEqual(f.bridge.pending().utterances, []);
  const read = f.context.read();
  assert.equal(read.context?.latitude, 10);
  assert.equal(read.context?.source, 'phone_location');
  const disk = readFileSync(f.path, 'utf8');
  for (const forbidden of ['latitude', 'longitude', 'measured_at', 'accuracy']) assert.equal(disk.includes(forbidden), false);
  const restored = f.create(); t.after(() => restored.close());
  assert.equal(restored.status().locationSubscribed, true);
  assert.equal(restored.read().context, null);
  assert.equal(f.bridge.status().subscribed, true);
});

test('Dot can remain silent, then independently announce on new movement without synthetic utterances', async t => {
  const f = fixture(t); await f.context.subscribe(request); f.enable(); f.update(); await flush();
  const first = f.context.read().context!;
  await f.context.respond({context_id: first.context_id, disposition: 'silent'});
  assert.equal(f.bridge.outboundHistory().length, 0);
  f.advance(31_000); f.update(10.001); await flush();
  assert.equal(f.events.length, 2);
  const current = f.context.read().context!;
  const decision = {context_id: current.context_id, disposition: 'announce', text: 'Synthetic location test message'};
  await Promise.all([f.context.respond(decision), f.context.respond(decision)]);
  assert.equal(f.bridge.outboundHistory().length, 1);
  assert.deepEqual(f.bridge.pending().utterances, []);
  await assert.rejects(f.context.respond({...decision, text: 'Different'}));
  assert.deepEqual(f.context.read().recent_announcements, [decision.text]);
});

test('OFF removes coordinates, rejects delayed enable and upload, and prevents a queued announcement', async t => {
  const f = fixture(t); f.enable(); f.update();
  const id = f.context.read().context!.context_id;
  const pending = f.context.respond({context_id: id, disposition: 'announce', text: 'Must not be delivered'});
  f.disable();
  await assert.rejects(pending);
  assert.equal(f.context.read().context, null);
  assert.equal(f.bridge.outboundHistory().length, 0);
  assert.throws(f.update);
  assert.throws(f.enable);
  const restored = f.create(); t.after(() => restored.close());
  assert.throws(() => restored.control({sharing_id: f.sharing, enabled: true}, owner));
});

test('lease and measurement expiry independently prevent stale recommendations', async t => {
  const f = fixture(t); f.enable(); f.update();
  const id = f.context.read().context!.context_id;
  f.advance(91_000);
  assert.equal(f.context.status().locationSharing, false);
  assert.equal(f.context.read().context, null);
  await assert.rejects(f.context.respond({context_id: id, disposition: 'announce', text: 'Too late'}));
  f.context.update({sharing_id: f.sharing, sequence: 2}, owner); // Heartbeat renews sharing, not measurement freshness.
  assert.equal(f.context.status().locationSharing, true);
  assert.equal(f.context.read().context, null);
  f.context.update({sharing_id: f.sharing, sequence: 3, fix: f.fix()}, owner);
  assert.ok(f.context.read().context);
});

test('out-of-order fixes and another device cannot replace current position or consent', t => {
  const f = fixture(t); f.enable(); f.update();
  f.context.update({sharing_id: f.sharing, sequence: 0, fix: f.fix(15)}, owner);
  assert.equal(f.context.read().context?.latitude, 10);
  assert.throws(() => f.context.update({sharing_id: f.sharing, sequence: 2, fix: f.fix(15)}, 'b'.repeat(64)));
  assert.throws(() => f.context.control({sharing_id: randomUUID(), enabled: true}, 'b'.repeat(64)));
  assert.throws(() => f.context.control({sharing_id: f.sharing, enabled: false}, 'b'.repeat(64)));
  assert.throws(() => f.context.update({sharing_id: f.sharing, sequence: 2, fix: {...f.fix(), latitude: 100}}, owner));
  assert.throws(() => f.context.update({sharing_id: f.sharing, sequence: 2, fix: {...f.fix(), accuracy: 999}}, owner));
});

test('a delayed old WebView cannot take over a newly restored sharing session', t => {
  const f = fixture(t); f.enable(); f.update();
  const newer = randomUUID();
  f.context.control({sharing_id: newer, enabled: true}, owner);
  assert.throws(f.enable);
  assert.throws(f.update);
  f.context.update({sharing_id: newer, sequence: 1, fix: f.fix()}, owner);
  assert.equal(f.context.read().context?.latitude, 10);
});

test('position noise does not create new Dot tasks; in-flight movement coalesces to the latest position', async t => {
  const f = fixture(t); await f.context.subscribe(request); f.enable(); f.update(); await flush();
  const first = f.context.read().context!;
  for (let i = 0; i < 4; i++) { f.advance(15_000); f.update(10 + 0.00001 * i); }
  await flush(); assert.equal(f.events.length, 1);
  await f.context.respond({context_id: first.context_id, disposition: 'silent'});
  f.advance(15_000); f.update(10.00002); await flush(); assert.equal(f.events.length, 1);
  f.advance(15_000); f.update(10.002); await flush(); assert.equal(f.events.length, 2);
  const previous = f.context.read().context!;
  f.advance(15_000); f.update(10.005);
  await assert.rejects(f.context.respond({context_id: previous.context_id, disposition: 'announce', text: 'Already passed'}));
  assert.equal(f.context.read().context?.latitude, 10.005);
});

test('new location tools and event are exposed through RPC without replacing existing ones', async t => {
  const f = fixture(t);
  const call = (method: string, params?: unknown) => rpc(f.bridge, {jsonrpc: '2.0', id: 1, method, params}, undefined, f.context) as Promise<any>;
  const tools = (await call('tools/list')).result.tools.map((tool: any) => tool.name);
  assert(tools.includes('get_pending_utterances')); assert(tools.includes('get_location_context')); assert(tools.includes('respond_to_location'));
  const events = (await call('events/list')).result.events.map((event: any) => event.name);
  assert.deepEqual(events, ['utterance.created', 'location.updated']);
  await call('events/subscribe', request); f.enable(); f.update(); await flush();
  const result = await call('tools/call', {name: 'get_location_context', arguments: {}, _meta: {}});
  assert.equal(result.result.structuredContent.context.latitude, 10);
  await call('events/unsubscribe', {...request, delivery: {mode: 'webhook', url: request.delivery.url}});
  assert.equal(f.context.status().locationSubscribed, false);
});

test('SDK coordinates with missing time, missing precision, stale time or invalid ranges are not labeled current', () => {
  const now = Date.now(), base = {latitude: 10, longitude: 20, accuracy: 5, timestamp: now};
  assert.ok(phoneLocation(base, now));
  for (const change of [{timestamp: undefined}, {accuracy: undefined}, {timestamp: now - 100_000}, {timestamp: now + 60_000}, {latitude: 91}, {longitude: NaN}, {accuracy: 1000}]) assert.equal(phoneLocation({...base, ...change}, now), undefined);
});

test('one location read distinguishes a sustained stay, departure and a brief pause', async t => {
  const f = fixture(t);
  await f.context.subscribe(request);
  f.enable();
  for (let i = 0; i <= 6; i++) {
    if (i) f.advance(30_000);
    f.observe(i % 2, {speed: 0});
    await flush();
    if (i === 0) await f.context.respond({context_id: f.context.read().context!.context_id, disposition: 'silent'});
  }
  const stay = f.context.read().context!;
  assert.equal(stay.movement!.inference.state, 'candidate_stay');
  assert.equal(stay.movement!.observations.clustered_s, 180);
  assert.equal(f.events.length, 2, 'initial fix and one stay transition');
  await f.context.respond({context_id: stay.context_id, disposition: 'silent'});
  f.advance(30_000); f.observe(1); await flush();
  assert.equal(f.events.length, 2);
  f.advance(15_000); f.observe(18, {speed: 1.2, heading: 358}); await flush();
  assert.equal(f.events.length, 2, 'one displaced observation cannot establish departure');
  f.advance(15_000); f.observe(36, {speed: 1.2, heading: 1}); await flush();
  const walk = f.context.read().context!;
  assert.deepEqual(walk.movement!.inference, {state: 'moving', pace: 'walking_pace'});
  assert.equal(f.events.length, 3, 'two resolved steps can establish departure before the usual 50 m trigger');
  for (const event of f.events) assert.deepEqual(Object.keys(event.data).sort(), ['session_id','update_id']);
  await f.context.respond({context_id: walk.context_id, disposition: 'silent'});
  f.advance(15_000); f.observe(36, {speed: 0});
  f.advance(15_000); f.observe(36, {speed: 0});
  const pause = f.context.read().context!.movement!;
  assert.equal(pause.inference.state, 'possible_pause');
  assert.equal(pause.observations.clustered_s, 15);
  assert.equal(pause.observations.recent_movement_s_ago, 30);
  await flush();
  assert.equal(f.events.length, 3);
});

test('road and rail with identical phone evidence retain the same ambiguous vehicle pace', t => {
  const f=fixture(t); f.enable();
  const driveOrTrain = (speed?: number) => {
    for (const [step, bearing] of [[0, 359], [1, 2], [2, 0]]) {
      f.advance(15_000); f.observe(300 * step, {speed, heading: bearing});
    }
    return f.context.read().context!.movement!;
  };
  const road = driveOrTrain(20);
  f.advance(95_000);
  const rail = driveOrTrain(); // No reported speed. Travel can still be supported by changing positions.
  assert.deepEqual(road, rail);
  assert.deepEqual(rail.inference, {state:'moving',pace:'vehicle_pace'});
  assert.equal(rail.observations.heading_pattern, 'consistent');
  f.advance(15_000); f.observe(600, {speed:0});
  f.advance(30_000); f.observe(600, {speed:0});
  assert.equal(f.context.read().context!.movement!.inference.state, 'possible_pause');
});

test('single fixes, repeated measurement timestamps, poor accuracy and interruptions do not build a stay', t => {
  const f = fixture(t); f.enable();
  for (let i = 0; i < 20; i++) f.observe(0, {speed:0});
  assert.equal(f.context.read().context!.movement!.observations.measurements, 1);
  for (let i = 0; i < 8; i++) {
    f.advance(30_000); f.observe(i % 2 ? 42 : 0, {accuracy:65, speed:0});
  }
  assert.deepEqual(f.context.read().context!.movement!.inference, {state:'undetermined',pace:'undetermined'});
  f.advance(91_000); assert.equal(f.context.read().context,null);
  f.enable(); f.observe(0);
  assert.equal(f.context.read().context!.movement!.observations.measurements,1);
  const disk = JSON.parse(readFileSync(f.path,'utf8'));
  assert.deepEqual(Object.keys(disk).sort(), ['revoked','version']);
  const restarted = f.create(); assert.equal(restarted.read().context,null); restarted.close();
  f.disable(); assert.equal(f.context.read().context,null);
  const newSharing = randomUUID(), otherOwner = 'b'.repeat(64);
  f.context.control({sharing_id:newSharing,enabled:true},otherOwner);
  f.context.update({sharing_id:newSharing,sequence:1,fix:f.fix()},otherOwner);
  assert.equal(f.context.read().context!.movement!.observations.measurements,1);
  f.revokeOwner(); assert.equal(f.context.read().context,null);
});
