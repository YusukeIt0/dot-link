import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, {type TestContext} from 'node:test';
import { Bridge } from '../server/bridge.ts';
import { DeliveryRouting } from '../server/delivery-routing.ts';
import { deviceServer } from '../server/device.ts';
import { G2DeliveryAvailability } from '../server/g2-availability.ts';
import { bridgeServer, decisionFactorReaders } from '../server/http.ts';
import { PairingAuthority } from '../server/pairing-authority.ts';
import { AssertionStore } from '../server/relationships/assertion-store.ts';
import { PlaceAssociations, validatePlace } from '../server/relationships/place-associations.ts';
import { WebhookSender } from '../server/webhook.ts';

const settings = '/api/place-associations';
const label = 'Meeting entrance';
const description = 'The entrance explicitly designated for the meeting.';
const target = {kind:'point', latitude:10, longitude:20};
const relayOrigin = 'https://relay.example.ts.net', appOrigin = 'http://127.0.0.1:56001';
async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'owner-place-http-'));
  let shutdown = async () => {};
  t.after(async()=>{try { await shutdown(); } finally { rmSync(directory,{recursive:true,force:true}); }});
  const tokens = {device: randomBytes(32).toString('hex'), mcp: randomBytes(32).toString('hex')};
  const pairing = new PairingAuthority(join(directory, 'pairing'));
  const pair = () => {
    const session = pairing.exchange(pairing.issue(relayOrigin).code, appOrigin)!;
    const recovered = pairing.recoverRuntime(session.resumeToken!, appOrigin, {action:'claim', id:randomUUID(), expectedGeneration:0});
    assert.equal(recovered.kind,'resumed'); return recovered.credentials.token;
  };
  const owner = pair();
  let other: string | undefined;
  const key = randomBytes(32);
  let now = Date.now(), blocked: Promise<void> | undefined, reached: (() => void) | undefined;
  let release: (() => void) | undefined;
  const start = async () => {
    const sender = new WebhookSender(async (_url, body) => {
      const event = JSON.parse(body);
      if (event.type === 'verification') return {status:200,body:JSON.stringify({challenge:event.challenge})};
      if (event.data?.text === 'Queue barrier') { reached?.(); await blocked; }
      return {status:202,body:'{}'};
    });
    const availability = new G2DeliveryAvailability((s,r) => pairing.currentRuntime(s,r), undefined, 2000, 7000, 20);
    const routing = new DeliveryRouting(join(directory, 'routing'), availability, id => pairing.authorizedSubject(id));
    const bridge = new Bridge(join(directory,'bridge.json'), sender, ['callback.example.test'], undefined, {routing, now:() => now});
    const store = new AssertionStore(directory, {async create(){return {wrapped:'test',key:Buffer.from(key)};}, async open(){return Buffer.from(key);}},
      {namespace:'places',validate:validatePlace,ownerStatus:id=>pairing.subjectStatus(id),now:()=>now});
    const places = new PlaceAssociations(store, undefined, (id, confirming) => bridge.currentDesignationQuestion(id, confirming),
      () => now, candidate => pairing.isSoleAuthorizedSubject(candidate));
    await places.maintain();
    const relay = bridgeServer(bridge, tokens, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      availability, undefined, decisionFactorReaders, places);
    const url = await listen(relay);
    const gateway = deviceServer({token:tokens.device, origin:relayOrigin, pairing, directory,bridgeURL:url,transcribe:async()=>''});
    const device = await listen(gateway);
    const rpc = async (method:string, params:unknown) => {
      const result = await fetch(url+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+tokens.mcp,'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
      assert.equal(result.status,200); return result.json();
    };
    if(!bridge.status().subscribed) {
      const sub = await rpc('events/subscribe',{name:'utterance.created',arguments:{session_id:'personal-g2'},
        delivery:{mode:'webhook',url:'https://callback.example.test/events',secret:'whsec_'+randomBytes(32).toString('base64')}});
      assert(!sub.error);
    }
    const phone = (path:string, input?:unknown, token=owner):Promise<{code:number;value:any}> => new Promise((resolve,reject) => {
      const req = request(device+path,{method:input===undefined?'GET':'POST',headers:{Host:'relay.example.ts.net',Origin:appOrigin,
        Authorization:'Bearer '+token,'Content-Type':'application/json','X-G2-Location-Owner':'f'.repeat(64)}},res=>{
        const parts:Buffer[]=[];
        res.on('data',chunk=>parts.push(chunk));res.on('error',reject);
        res.on('end',()=>{const body=Buffer.concat(parts).toString();resolve({code:res.statusCode!,value:body?JSON.parse(body):undefined});});
      });
      req.on('error',reject);req.end(input===undefined?undefined:JSON.stringify(input));
    });
    const tool = async (name:string,args:unknown={}) => {
      const result = await rpc('tools/call',{name,arguments:args}); return result.error??result.result.structuredContent;
    };
    return {availability,phone,tool,async stop(){await close(gateway);await close(relay);places.close();}};
  };
  let live = await start();
  shutdown = async()=>{release?.();await live.stop();key.fill(0);};
  const phone = (path:string,input?:unknown,token=owner) => live.phone(path,input,token);
  const tool = (name:string,args:unknown={}) => live.tool(name,args);
  const question = async (text:string,token=owner) => {
    now++;const id=randomUUID();assert.equal((await phone('/api/utterances',{id,text},token)).code,200);return id;
  };
  const propose = (utterance_id:string,latitude=10, purpose=label) => tool('propose_place_association',
    {utterance_id,label:purpose,description,target:{...target,latitude}});
  const current = async () => {const page=await phone(settings);assert.equal(page.code,200);return page.value;};
  const confirm = async (action:'save'|'correct', entry?:{id:string;version:string}) => {
    const page=await current();
    assert.equal(page.proposals.length,1);
    const result=await phone(settings,{action,revision:page.revision,proposal:page.proposals[0].id,...entry});
    assert.equal(result.code,200);return result.value;
  };
  const forget = async (entry:{id:string;version:string}) => {
    now++;const page=await current();const result=await phone(settings,{action:'forget',revision:page.revision,id:entry.id,version:entry.version});
    assert.equal(result.code,200);return result.value;
  };
  const lookup = (utterance_id?:string) => tool('get_saved_places',{query:label,utterance_id});
  const whileDelivering = async (args:unknown, beforeCommit?:()=>Promise<void>) => {
    assert.equal((await phone('/api/updates')).code,200);
    let ready!:()=>void;
    const changed = new Promise<void>(resolve=>{ready=resolve;});
    const off=live.availability.changes.subscribe(ready);
    const result=tool('respond_to_context',args);
    try {
      await Promise.race([changed,result.then(value=>{throw Error('No G2 check: '+JSON.stringify(value));})]);
      const challenge=(await phone('/api/updates')).value.availabilityChallenge;
      assert.ok(challenge);
      assert.equal((await phone('/api/g2-availability',{id:challenge.id,state:'available'})).code,200);
      await beforeCommit?.();return await result;
    } finally {off();}
  };
  return {phone,tool,owner,get other(){return other??=pair();},tokens,question,propose,current,confirm,forget,lookup,whileDelivering,
    async restart(){await live.stop();live=await start();},
    async holdQueue(){
      const started=new Promise<void>(resolve=>{reached=resolve;});
      blocked=new Promise<void>(resolve=>{release=resolve;});
      const barrier=question('Queue barrier');
      await started;
      return async()=>{release!();blocked=undefined;await barrier;};
    }};
}

test('only the authenticated owner can save a new designation; forgetting fences old conversations and confirmations across restart',async t=>{
  const f=await fixture(t);
  assert.equal((await f.phone(settings,undefined,f.tokens.device)).code,401);
  assert.equal((await f.phone(settings,undefined,f.tokens.mcp)).code,401);
  assert((await f.propose(randomUUID())).data?.reason);
  const otherQuestion=await f.question('Remember a different entrance with the same name.',f.other);
  assert.equal((await f.propose(otherQuestion,35)).status,'awaiting_owner_confirmation');
  assert.deepEqual((await f.current()).proposals,[]);
  const freshQuestion=await f.question('Please remember the north entrance.');
  assert.equal((await f.propose(freshQuestion)).status,'awaiting_owner_confirmation');
  const first=await f.current();
  assert.deepEqual(first.entries,[]);
  assert.deepEqual((await f.lookup()).matches,[]);
  const stale={action:'save',revision:first.revision,proposal:first.proposals[0].id};
  assert.notEqual((await f.phone(settings,stale,f.other)).code,200);
  const saved=await f.confirm('save');
  const initialMatch=(await f.lookup(freshQuestion)).matches[0];
  assert.deepEqual(initialMatch.grounds[0].requested_point,{latitude:10,longitude:20});
  assert((await f.tool('respond_to_context',{...initialMatch.response_context.arguments,disposition:'announce',
    utterance_id:otherQuestion,text:'This must not be answered using the first household’s saved place.'})).data?.reason);
  assert.notEqual((await f.phone(settings,undefined,f.other)).code,200);
  const pending=await f.question('Remember another version.');
  assert.equal((await f.propose(pending,11)).status,'awaiting_owner_confirmation');
  const pendingPage=await f.current();
  const oldProposal={action:'save',revision:pendingPage.revision,proposal:pendingPage.proposals[0].id};
  await f.forget(saved.entries[0]);
  assert.deepEqual((await f.lookup()).matches,[]);
  for(const action of [stale,oldProposal]) assert.notEqual((await f.phone(settings,action)).code,200);
  assert((await f.propose(pending,11)).data?.reason);
  await f.restart();
  const messages=(await f.phone('/api/messages')).value;
  assert(messages.some((row:{id:string})=>row.id===freshQuestion));
  assert.deepEqual((await f.current()).entries,[]);
  assert((await f.propose(freshQuestion)).data?.reason);
  assert((await f.propose(pending,11)).data?.reason);
  assert.notEqual((await f.phone(settings,oldProposal)).code,200);
  const recentQuestion=await f.question('Please remember the east entrance from now on.');
  assert.equal((await f.propose(recentQuestion,14)).status,'awaiting_owner_confirmation');
  const again=await f.confirm('save');
  assert.notEqual(again.entries[0].id,saved.entries[0].id);
  assert.equal((await f.lookup(recentQuestion)).matches[0].grounds[0].requested_point.latitude,14);
  await f.propose(await f.question('Remember a separate meeting with the same short name.'),18);
  await f.confirm('save');
  const both=await f.lookup(recentQuestion);
  assert.equal(both.status,'ambiguous');
  assert.deepEqual(both.matches.map((match:{grounds:{requested_point:{latitude:number}}[]})=>match.grounds[0].requested_point.latitude).sort(),[14,18]);
});

test('correction and forgetting fence queued and recent evidence without rewriting the owner’s delivered conversation',async t=>{
  const f=await fixture(t);
  const initial=await f.question('Remember our meeting entrance.');
  await f.propose(initial);
  let saved=await f.confirm('save');
  const historicalReply='We agreed on the original synthetic meeting entrance.';
  const original=(await f.lookup()).matches[0].response_context.arguments;
  assert.equal((await f.whileDelivering({...original,utterance_id:initial,disposition:'announce',text:historicalReply})).stored_for_g2,true);
  for(const action of ['correct','forget'] as const){
    const match=(await f.lookup(await f.question('Which entrance did I designate?'))).matches[0],receipt=match.response_context.arguments;
    const text='Previously delivered synthetic answer before '+action+'.';
    const decision={...receipt,disposition:'announce',activity_id:'meeting/'+action,text};
    assert.equal((await f.whileDelivering(decision)).stored_for_g2,true);
    assert((await f.tool('get_recent_announcements')).messages.some((row:{text:string})=>row.text===text));
    if(action==='correct') await f.propose(await f.question('Please correct our meeting entrance.'),12);
    const entry=saved.entries[0];
    const unblock=await f.holdQueue();
    const queuedText='Queued synthetic answer before '+action+'.';
    const queued=await f.whileDelivering({...decision,activity_id:'queued/'+action,text:queuedText},async()=>{
      try{
        if(action==='correct') saved=await f.confirm('correct',{id:entry.id,version:entry.version});
        else await f.forget(entry);
      }finally{await unblock();}
    });
    assert(queued.data?.reason);
    assert((await f.tool('respond_to_context',{...receipt,disposition:'silent'})).data?.reason);
    assert.deepEqual((await f.tool('get_recent_announcements')).messages,[]);
    const history=(await f.phone('/api/messages')).value;
    assert.equal(history.find((row:{id:string})=>row.id===initial)?.reply,historicalReply);
    assert(history.some((row:{reply?:string})=>row.reply===text));
    assert(!history.some((row:{reply?:string})=>row.reply===queuedText));
    assert(!(await f.phone('/api/messages',undefined,f.other)).value.some((row:{reply?:string})=>row.reply===text));
  }
});

test('an unqualified lookup needs one pairing owner throughout use; a paired question selects only its own household',async t=>{
  const f=await fixture(t);
  const question=await f.question('Remember our meeting entrance.');
  await f.propose(question);
  await f.confirm('save');
  const direct=(await f.lookup()).matches[0], old=direct.response_context.arguments;
  const text='The one household designated the north entrance.';
  assert.equal((await f.whileDelivering({...old,disposition:'announce',activity_id:'entrance/one',text})).stored_for_g2,true);
  const second=await f.question('What is the entrance with that same name?',f.other);
  const unavailable=await f.lookup();
  assert.equal(unavailable.status,'unavailable');
  assert.deepEqual(unavailable.matches,[]);
  assert.deepEqual(await f.lookup(second),unavailable);
  assert.deepEqual(await f.lookup(randomUUID()),unavailable);
  const traverse=(ref:string)=>f.tool('read_related_context',{kind:'saved_place',reference:ref,via:['designated_destination'],
    window:{start_at:'2025-01-01T00:00:00Z',end_at:'2025-01-02T00:00:00Z',known_at:'2025-01-01T00:00:00Z'},fields:['temperature']});
  assert.equal((await traverse(direct.place_ref)).status,'unavailable');
  assert((await f.tool('respond_to_context',{...old,disposition:'silent'})).data?.reason);
  assert.deepEqual((await f.tool('get_recent_announcements')).messages,[]);
  const paired=(await f.lookup(question)).matches[0];
  assert.deepEqual(paired.grounds[0].requested_point,{latitude:10,longitude:20});
  assert.equal((await f.tool('respond_to_context',{...paired.response_context.arguments,disposition:'silent'})).stored_for_g2,false);
  assert.equal((await f.phone('/api/pair/revoke',{},f.other)).code,204);
  assert.equal((await f.lookup()).status,'available');
  assert((await f.tool('respond_to_context',{...old,disposition:'silent'})).data?.reason);
  assert.equal((await traverse(direct.place_ref)).status,'unavailable');
  assert.deepEqual((await f.tool('get_recent_announcements')).messages,[]);
});
