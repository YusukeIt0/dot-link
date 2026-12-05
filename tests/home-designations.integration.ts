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
import { deviceServer } from '../server/device.ts';
import { DeliveryRouting } from '../server/delivery-routing.ts';
import { G2DeliveryAvailability } from '../server/g2-availability.ts';
import { bridgeServer } from '../server/http.ts';
import { PairingAuthority } from '../server/pairing-authority.ts';
import { PlaceAssociations, validatePlace } from '../server/relationships/place-associations.ts';
import { AssertionStore } from '../server/relationships/assertion-store.ts';
import { SwitchBotContext } from '../server/switchbot/context.ts';
import { HomeDesignations, validateHomeTarget } from '../server/switchbot/designations.ts';
import { HomeDesignationConversation } from '../server/switchbot/designation-conversation.ts';
import { SwitchBotProvider } from '../server/switchbot/provider.ts';
import { WebhookSender } from '../server/webhook.ts';
import { homeApprovalCard } from '../src/home-approval.ts';

const appOrigin = 'http://127.0.0.1:56101', relayOrigin = 'https://home.example.ts.net';
const confirmPath = '/api/home-designations/confirm';

async function household(t:TestContext, includeBlind:boolean|'two blinds'=false) {
  let now = Date.now();
  const dir=mkdtempSync(join(tmpdir(),'home-designation-'));
  const servers:Server[]=[];
  const listen=async(server:Server)=>{
    servers.push(server);server.listen(0,'127.0.0.1');await once(server,'listening');
    return 'http://127.0.0.1:'+(server.address() as AddressInfo).port;
  };
  const device=randomBytes(32).toString('hex'), mcp=randomBytes(32).toString('hex');
  const secret=randomBytes(32), generation=randomUUID();
  const pairing=new PairingAuthority(join(dir,'pairs'));
  const pair=()=>{
    const session=pairing.exchange(pairing.issue(relayOrigin).code,appOrigin)!;
    const owner=pairing.recoverRuntime(session.resumeToken!,appOrigin,{action:'claim',id:randomUUID(),expectedGeneration:0});
    assert.equal(owner.kind,'resumed');return owner.credentials.token;
  };
  const token=pair();
  const availability=new G2DeliveryAvailability((owner,runtime)=>pairing.currentRuntime(owner,runtime),undefined,2000,4000,10);
  const routing=new DeliveryRouting(join(dir,'routing'),availability,owner=>pairing.authorizedSubject(owner));
  const sender=new WebhookSender(async(_url,body)=>{
    const event=JSON.parse(body);
    return {status:200,body:event.type==='verification'?JSON.stringify({challenge:event.challenge}):'{}'};
  });
  const bridge=new Bridge(join(dir,'bridge'),sender,['callback.example.test'],undefined,{routing,now:()=>now});
  const sensors=[{id:'meter-a',name:'Blue tag',temperature:30},{id:'meter-b',name:'Red tag',temperature:21}];
  const reads:string[]=[], commands:string[]=[];
  const commandRequests:{id:string;command:string}[]=[];
  let loseCommandResponse=false;
  let waitForInventory: (()=>Promise<void>) | undefined;
  const home=new SwitchBotContext(join(dir,'switchbot-consent.json'),{now:()=>now,ownerAuthorized:id=>pairing.authorizedSubject(id),
    generation:()=>generation, credentials:async()=>({token:'synthetic',secret:'synthetic',generation}),
    provider:keys=>new SwitchBotProvider(keys,async(url,init)=>{
      const path=new URL(String(url)).pathname.split('/');
      const id=path.at(-2)!;
      if(path.at(-1)==='status'){
        reads.push(id);
        const meter=sensors.find(item=>item.id===id);assert(meter);
        return Response.json({statusCode:100,body:{temperature:meter.temperature}});
      }
      if(init?.method==='POST'){
        commands.push(id);commandRequests.push({id,command:JSON.parse(String(init.body)).command});
        if(loseCommandResponse) throw new Error('Synthetic provider response lost after dispatch');
        return Response.json({statusCode:100,body:{}});
      }
      const barrier=waitForInventory;waitForInventory=undefined;
      await barrier?.();
      const deviceList=sensors.map(item=>({deviceId:item.id,deviceName:item.name,deviceType:'Meter'}));
      if(includeBlind) deviceList.push({deviceId:'blind',deviceName:'Window blind',deviceType:'Curtain'});
      if(includeBlind==='two blinds') deviceList.push({deviceId:'bedroom-blind',deviceName:'Bedroom blind',deviceType:'Curtain'});
      return Response.json({statusCode:100,body:{deviceList,infraredRemoteList:[]}});
    })});
  const keys={async create(){return {wrapped:'test',key:Buffer.from(secret)};},
    async open(value:string){assert.equal(value,'test');return Buffer.from(secret);}};
  const store=new AssertionStore(dir,keys,
    {namespace:'home',validate:validateHomeTarget,ownerStatus:owner=>pairing.subjectStatus(owner),now:()=>now});
  const placeStore=new AssertionStore(dir,keys,
    {namespace:'places',validate:validatePlace,ownerStatus:owner=>pairing.subjectStatus(owner),now:()=>now});
  const places=new PlaceAssociations(placeStore,undefined,(id,confirming)=>bridge.currentDesignationQuestion(id,confirming),
    ()=>now,owner=>pairing.isSoleAuthorizedSubject(owner));
  await places.maintain();
  const designations=new HomeDesignations(store,home,()=>now);
  t.after(async()=>{
    for(const server of servers.reverse()) { server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve())); }
    places.close();designations.close();rmSync(dir,{recursive:true,force:true});
  });
  const conversation=new HomeDesignationConversation(designations,bridge,owner=>pairing.isSoleAuthorizedSubject(owner),()=>now);
  const relay=await listen(bridgeServer(bridge,{device,mcp},undefined,undefined,undefined,undefined,undefined,undefined,undefined,
    availability,home,undefined,places,conversation));
  const gateway=await listen(deviceServer({token:device,origin:relayOrigin,pairing,directory:dir,bridgeURL:relay,transcribe:async()=>''}));
  const rpc=async(method:string,params:unknown)=>{
    const res=await fetch(relay+'/mcp',{method:'POST',headers:{Authorization:'Bearer '+mcp,'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',method,id:1,params})});
    assert.equal(res.status,200);return res.json();
  };
  const tool=async(name:string,args:unknown={})=>{
    const result=await rpc('tools/call',{name,arguments:args});
    return result.error??result.result.structuredContent;
  };
  const phone=(path:string,input?:unknown,credential=token):Promise<{code:number;value:any}>=>new Promise((resolve,reject)=>{
    const req=request(gateway+path,{method:input===undefined?'GET':'POST',headers:{Host:'home.example.ts.net',Origin:appOrigin,
      Authorization:'Bearer '+credential,'Content-Type':'application/json'}},res=>{
      const parts:Buffer[]=[];res.on('data',b=>parts.push(b));res.on('error',reject);
      res.on('end',()=>resolve({code:res.statusCode!,value:JSON.parse(Buffer.concat(parts).toString())}));
    });
    req.on('error',reject);req.end(input===undefined?undefined:JSON.stringify(input));
  });
  const event=await rpc('events/subscribe',{name:'utterance.created',arguments:{session_id:'personal-g2'},
    delivery:{mode:'webhook',url:'https://callback.example.test/events',secret:'whsec_'+randomBytes(32).toString('base64')}});
  assert.ok(event.result);
  const share=async(enabled:boolean)=>{
    const status=await phone('/api/status'); assert.equal(status.code,200,JSON.stringify(status.value));
    assert.equal(typeof status.value.switchbotEpoch,'string');
    const sharing=await phone('/api/switchbot',{protocol:1,epoch:status.value.switchbotEpoch,enabled,operations:enabled});
    assert.equal(sharing.code,200,JSON.stringify(sharing.value));
  };
  await share(true);
  const ask=async(text:string,reply_to?:string)=>{
    now++;
    const id=randomUUID();assert.equal((await phone('/api/utterances',{id,text,reply_to})).code,200);
    return {utterance_id:id,instruction_text:text};
  };
  const reply=async(id:string,text:string)=>{
    await phone('/api/updates');
    let signal!:()=>void;
    const challenged=new Promise<void>(resolve=>{signal=resolve;});
    const off=availability.changes.subscribe(signal);
    const sent=tool('reply_to_g2',{utterance_id:id,text});
    try {
      await Promise.race([challenged,sent.then(()=>{throw Error('No availability challenge');})]);
      const challenge=(await phone('/api/updates')).value.availabilityChallenge;
      assert.ok(challenge);assert.equal((await phone('/api/g2-availability',{id:challenge.id,state:'available'})).code,200);
      assert.equal((await sent).delivered_to_bridge,true);
    } finally {off();}
  };
  const holdInventory=()=>{
    let notify!:()=>void, release!:()=>void;
    const entered=new Promise<void>(resolve=>{notify=resolve;});
    const done=new Promise<void>(resolve=>{release=resolve;});
    waitForInventory=async()=>{notify();await done;};
    return {entered,release};
  };
  return {sensors,reads,commands,commandRequests,rpc,tool,phone,ask,reply,share,pair,legacy:device,holdInventory,
    loseResponse:()=>{loseCommandResponse=true;},advance:(ms:number)=>{now+=ms;}};
}

test('oppositely assigned households select different meters with identical current names using real public MCP',async t=>{
  for(const redInBedroom of [false,true]) {
    const f=await household(t);
    const advertised=(await f.rpc('tools/list',{})).result.tools.map((x:{name:string})=>x.name);
    for(const name of ['get_saved_home_devices','get_switchbot_context','operate_switchbot_device','propose_home_designation','respond_to_home_designation']) assert(advertised.includes(name));
    const inventory=await f.tool('get_switchbot_context');
    for(const item of inventory.devices) {
      const room=(item.name==='Red tag')===redInBedroom?'Bedroom':'Study';
      const instruction=await f.ask('Remember the '+item.name+' meter as the meter in the '+room+'.');
      const saved=await f.tool('propose_home_designation',{...instruction,intent:'explicit_instruction',action:'save',room,
        description:'Use this meter for future room temperature questions.',device_ref:item.device_ref});
      assert.equal(saved.status,'saved');assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
    }
    f.sensors.forEach(meter=>{meter.name='Thermometer';}); f.sensors.reverse();
    const question=await f.ask('What is the bedroom temperature?');
    const query={query:'Bedroom',utterance_id:question.utterance_id};
    const bedroom=await f.tool('get_saved_home_devices',query);
    assert.equal(bedroom.status,'available');assert.equal(bedroom.matches.length,1);assert.deepEqual(f.reads,[]);
    const match=bedroom.matches[0];
    assert.equal(match.room,'Bedroom');assert.equal(match.device.name,'Thermometer');
    assert.equal(match.device_name_at_confirmation,redInBedroom?'Red tag':'Blue tag');
    const from='get_saved_home_devices.matches[].device.device_ref';
    const connections=await f.tool('discover_related_context',{from,reference:match.device.device_ref});
    assert.equal(connections.capabilities.length,1);
    const [state]=connections.capabilities;
    assert.equal(state.relation,'has_device_state');assert.equal(state.reader,'get_switchbot_context');
    assert.deepEqual(state.handoff.arguments,{device_ref:match.device.device_ref});
    assert.deepEqual((await f.tool('discover_related_context',{from,reference:inventory.devices[0].device_ref})).capabilities,[]);
    assert.deepEqual(f.reads,[]);
    const observation=await f.tool(state.reader,state.handoff.arguments);
    assert.equal(observation.device_ref,match.device.device_ref);
    assert.equal(observation.state.temperature,redInBedroom?21:30);
    assert.deepEqual(f.reads,[redInBedroom?'meter-b':'meter-a']); assert.deepEqual(f.commands,[]);
    const action=await f.tool('respond_to_context',{...match.response_context.arguments,...observation.response_context.arguments,
      disposition:'silent'});
    assert.equal(action.disposition,'silent');
    const ordinary=(await f.tool('get_switchbot_context')).devices;
    assert.equal(ordinary.length,2);assert(ordinary.every((item:{name:string})=>item.name==='Thermometer'));
    assert.deepEqual(f.commands,[]);
  }
});

test('a natural reply authorizes only its own offer; one explicit private fallback is optional',async t=>{
  const f=await household(t);
  const [meter]=(await f.tool('get_switchbot_context')).devices;
  const fields={room:'Studio',description:'Temperature in the studio.',device_ref:meter.device_ref,action:'save'};
  const suggestion=await f.ask('Could that be the studio meter?');
  const offer='Should I remember the blue-tagged meter for future studio questions?';
  const proposal=await f.tool('propose_home_designation',{...fields,...suggestion,intent:'ask',offer});
  assert.equal(proposal.status,'awaiting_owner_confirmation');
  assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
  assert.ok((await f.tool('respond_to_home_designation',{proposal:proposal.proposal,answer_id:randomUUID(),answer_text:'Yes',decision:'accept'})).data?.reason);
  await f.reply(suggestion.utterance_id,offer);
  const answer=await f.ask('Yes, remember that one.',suggestion.utterance_id);
  assert.equal((await f.tool('respond_to_home_designation',{proposal:proposal.proposal,answer_id:answer.utterance_id,
    answer_text:answer.instruction_text,decision:'accept'})).status,'saved');
  const lookup=await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:answer.utterance_id});
  const selected=lookup.matches[0];
  assert.ok(selected); assert.deepEqual(f.commands,[]);
  const request=await f.ask('I want to remove the studio assignment.');
  const fallback=await f.tool('propose_home_designation',{...request,intent:'paired_fallback',action:'forget',designation_ref:selected.designation_ref});
  assert.equal(fallback.status,'awaiting_owner_confirmation');
  const shown=(await f.phone('/api/updates')).value.homeApproval;
  const card=homeApprovalCard(shown);assert.ok(card);assert.match(card.prompt(),/Studio/);
  const cmd={action:'approve',revision:card.revision,proposal:card.id};
  assert.equal((await f.phone(confirmPath,cmd,f.legacy)).code,401);
  const other=f.pair();assert.equal((await f.phone('/api/updates',undefined,other)).value.homeApproval,undefined);
  assert.notEqual((await f.phone(confirmPath,cmd,other)).code,200);
  assert.equal((await f.phone(confirmPath,cmd)).value.status,'forgotten');
  assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
  assert.notEqual((await f.phone(confirmPath,cmd)).code,200);
  assert.deepEqual((await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:request.utterance_id})).matches,[]);
  assert.deepEqual(f.reads,[]);assert.deepEqual(f.commands,[]);
});

test('a paired reply confirms the studio meter only after the complete prepared temperature answer and question',async t=>{
  const f=await household(t);
  const [meter]=(await f.tool('get_switchbot_context')).devices;
  const fields={room:'Studio',description:'The blue-tagged meter in the studio.',device_ref:meter.device_ref,action:'save',intent:'ask'};
  const reading=await f.tool('get_switchbot_context',{device_ref:meter.device_ref});
  const answerText=`The studio is ${reading.state.temperature}°C.`,question='Use this meter for the studio next time?';
  assert.equal(answerText,'The studio is 30°C.');
  const exact=answerText+'\n'+question;
  const advertised=(await f.rpc('tools/list',{})).result.tools.find((tool:{name:string})=>tool.name==='propose_home_designation');
  assert.ok(advertised.inputSchema.properties.answer_text);
  for(const [answer_text,offer] of [
    ['Is the studio comfortable?',question],
    [answerText,'“'+question+'”'],
    [answerText,question+' Or the other meter?'],
  ]){
    const origin=await f.ask('What is the studio temperature?');
    const invalid=await f.tool('propose_home_designation',{...fields,...origin,offer,answer_text});
    assert.ok(invalid.data?.reason);
    assert.equal(invalid.proposal,undefined);
  }
  for(const delivered of [exact.replace('30°C','32°C'),'You previously asked: “'+exact+'”',exact+'\nCheck the bedroom too?',exact]){
    const origin=await f.ask('What is the studio temperature?');
    const proposal=await f.tool('propose_home_designation',{...fields,...origin,offer:question,answer_text:answerText});
    assert.equal(proposal.status,'awaiting_owner_confirmation');
    assert.equal(proposal.offer,exact);
    await f.reply(origin.utterance_id,delivered);
    const reply=await f.ask('Yes, use that one next time.',origin.utterance_id);
    const result=await f.tool('respond_to_home_designation',{proposal:proposal.proposal,answer_id:reply.utterance_id,
      answer_text:reply.instruction_text,decision:'accept'});
    if(delivered===exact) assert.equal(result.status,'saved');
    else assert.ok(result.data?.reason);
    const lookup=await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:reply.utterance_id});
    assert.equal(lookup.matches.length,delivered===exact?1:0);
  }
  assert.deepEqual(f.commands,[]);
});

test('a natural confirmation keeps its original Home proposal when two meters have the same name',async t=>{
  for(const chosen of [0,1]) {
    const f=await household(t);
    for(const meter of f.sensors) meter.name='Thermometer';
    const {devices}=await f.tool('get_switchbot_context');
    assert.deepEqual(devices.map((item:{name:string})=>item.name),['Thermometer','Thermometer']);
    const question=await f.ask('Could this be the studio meter?');
    const offer='Should I remember this thermometer for the studio?';
    const propose=(index:number)=>f.tool('propose_home_designation',{...question,action:'save',intent:'ask',offer,
      room:'Studio',description:'The meter I selected.',device_ref:devices[index].device_ref});
    const inventory=f.holdInventory();
    const preparing=propose(chosen);
    await inventory.entered;
    const simultaneous=Promise.all([propose(0),propose(1)]);
    try {
      const visible=await f.phone('/api/updates');
      assert.equal(visible.value.homeApproval,undefined);
    } finally { inventory.release(); }
    const [original,candidates]=await Promise.all([preparing,simultaneous]);
    assert.equal(original.status,'awaiting_owner_confirmation');
    assert.equal(candidates[chosen].proposal,original.proposal);
    assert.ok(candidates[1-chosen].data?.reason);
    assert.equal((await propose(chosen)).proposal,original.proposal);
    const before=await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:question.utterance_id});
    assert.deepEqual(before.matches,[]);

    await f.reply(question.utterance_id,offer);
    const answer=await f.ask('Yes, use that one next time.',question.utterance_id);
    const saved=await f.tool('respond_to_home_designation',{proposal:original.proposal,answer_id:answer.utterance_id,
      answer_text:answer.instruction_text,decision:'accept'});
    assert.equal(saved.status,'saved');
    const after=await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:answer.utterance_id});
    assert.equal(after.matches.length,1);
    const observation=await f.tool('get_switchbot_context',{device_ref:after.matches[0].device.device_ref});
    assert.equal(observation.state.temperature,f.sensors[chosen].temperature);
    assert.deepEqual(f.reads,[f.sensors[chosen].id]);
    assert.deepEqual(f.commands,[]);
  }
});

async function offerStudioMeter(t:TestContext,answerText='いいえ、次から赤い計器にして') {
  const f=await household(t);
  f.sensors[0].name='青い計器'; f.sensors[1].name='赤い計器';
  const devices=(await f.tool('get_switchbot_context')).devices as {name:string;device_ref:string}[];
  const blue=devices.find(device=>device.name==='青い計器')!;
  const red=devices.find(device=>device.name==='赤い計器')!;
  const origin=await f.ask('スタジオの温度は？');
  const offer='次回から青い計器をスタジオの計器として使う？';
  const proposal=await f.tool('propose_home_designation',{...origin,intent:'ask',action:'save',room:'Studio',
    description:'スタジオの温度を確認する計器',device_ref:blue.device_ref,offer});
  assert.equal(proposal.status,'awaiting_owner_confirmation');
  await f.reply(origin.utterance_id,offer);
  const answer=await f.ask(answerText,origin.utterance_id);
  const respond=(decision:string,replacement?:object)=>f.tool('respond_to_home_designation',{
    proposal:proposal.proposal,answer_id:answer.utterance_id,answer_text:answer.instruction_text,decision,replacement});
  const lookup=()=>f.tool('get_saved_home_devices',{query:'Studio',utterance_id:answer.utterance_id});
  const replacement={device_ref:red.device_ref,target_words:'赤い計器',instruction_words:'次から'};
  return {f,blue,replacement,respond,lookup};
}

test('one paired redirection saves just the replacement meter regardless of when Dot declines the original',async t=>{
  for(const order of ['decline first','redirect first','simultaneous']) {
    const {f,respond,replacement,lookup}=await offerStudioMeter(t);
    const decline=()=>respond('decline');
    const redirect=()=>respond('redirect',replacement);
    let saved;
    if(order==='decline first') {
      assert.equal((await decline()).status,'declined');
      assert.deepEqual((await lookup()).matches,[]);
      saved=await redirect();
    } else if(order==='redirect first') {
      saved=await redirect();
      await decline();
    } else {
      [,saved]=await Promise.all([decline(),redirect()]);
    }
    assert.equal(saved.status,'saved',order);
    assert.ok((await respond('accept')).data?.reason);
    const {matches}=await lookup();
    assert.equal(matches.length,1,order);
    assert.equal(matches[0].device_name_at_confirmation,'赤い計器');
    assert.deepEqual(f.reads,[]);
    const reading=await f.tool('get_switchbot_context',{device_ref:matches[0].device.device_ref});
    assert.equal(reading.state.temperature,21);
    assert.deepEqual(f.reads,['meter-b']);
    assert.deepEqual(f.commands,[]);
    assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
  }
});

test('invalid Home proposal and redirection arguments leave the same paired turn usable for a correct retry',async t=>{
  const f=await household(t);
  const [blue]=(await f.tool('get_switchbot_context')).devices;
  const origin=await f.ask('Which meter is in the studio?');
  const command={...origin,intent:'ask',action:'save',room:'Studio',description:'Use for studio temperature.',
    offer:'Use this meter for future studio questions?'};
  const bad=await f.tool('propose_home_designation',{...command,device_ref:randomUUID()});
  assert.ok(bad.data?.reason);
  const good=await f.tool('propose_home_designation',{...command,device_ref:blue.device_ref});
  assert.equal(good.status,'awaiting_owner_confirmation');
  assert.deepEqual((await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:origin.utterance_id})).matches,[]);

  const {f:redirectHome,respond,replacement,lookup}=await offerStudioMeter(t);
  const sameDevice=(await redirectHome.tool('get_switchbot_context')).devices.find((device:{name:string})=>device.name==='青い計器');
  for(const invalid of [undefined,{...replacement,device_ref:randomUUID()},{...replacement,device_ref:sameDevice.device_ref},
    {...replacement,target_words:'黄色い計器'},{...replacement,instruction_words:'来月'},
    {...replacement,instruction_words:replacement.target_words}]) {
    assert.ok((await respond('redirect',invalid)).data?.reason);
    assert.deepEqual((await lookup()).matches,[]);
  }
  assert.equal((await respond('redirect',replacement)).status,'saved');
  const {matches}=await lookup();
  assert.equal(matches.length,1);
  assert.equal(matches[0].device_name_at_confirmation,'赤い計器');
  assert.deepEqual(redirectHome.commands,[]);
});

test('a plain refusal or a request for today leaves both meters unsaved',async t=>{
  for(const answer of ['いいえ','今日は赤い計器でいい']) {
    const {f,respond,replacement,lookup}=await offerStudioMeter(t,answer);
    assert.equal((await respond('decline')).status,'declined');
    assert.ok((await respond('redirect',replacement)).data?.reason);
    assert.ok((await respond('accept')).data?.reason);
    assert.deepEqual((await lookup()).matches,[]);
    assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
    assert.deepEqual(f.commands,[]);
  }
});

test('a declined Home offer distinguishes a one-day choice from an ongoing change beginning today',async t=>{
  const cases=[
    {answer:'いいえ、今日は赤い計器',target:'赤い計器',instruction:'今日は',ongoing:false},
    {answer:'No, use the red meter just today.',target:'red meter',instruction:'just today',ongoing:false},
    {answer:'いや、今日から赤い計器にして',target:'赤い計器',instruction:'今日から',ongoing:true},
    {answer:'No, use the red meter from today on.',target:'red meter',instruction:'from today on',ongoing:true},
  ];
  for(const {answer,target,instruction,ongoing} of cases) await t.test(instruction,async t=>{
    const {f,respond,replacement,lookup}=await offerStudioMeter(t,answer);
    assert.equal((await respond('decline')).status,'declined');
    const result=await respond('redirect',{...replacement,target_words:target,instruction_words:instruction});
    const {matches}=await lookup();
    if(ongoing){
      assert.equal(result.status,'saved');
      assert.equal(matches.length,1);
      const reading=await f.tool('get_switchbot_context',{device_ref:matches[0].device.device_ref});
      assert.equal(reading.state.temperature,21);
      assert.deepEqual(f.reads,['meter-b']);
    } else {
      assert.ok(result.data?.reason);
      assert.deepEqual(matches,[]);
      assert.deepEqual(f.reads,[]);
    }
    assert.deepEqual(f.commands,[]);
  });
});

test('redirecting between identically named meters preserves the selected purpose and replaces the old physical description',async t=>{
  const f=await household(t);
  for(const sensor of f.sensors) sensor.name='室温計';
  const {devices}=await f.tool('get_switchbot_context');
  assert.deepEqual(devices.map((device:{name:string})=>device.name),['室温計','室温計']);
  const [blue,red]=devices;
  const origin=await f.ask('書斎の温度は？');
  const offer='次回から書斎温度は青ラベルの計器で測る？';
  const proposal=await f.tool('propose_home_designation',{...origin,intent:'ask',action:'save',room:'書斎',
    description:'青ラベルの計器で書斎温度',device_ref:blue.device_ref,offer});
  assert.equal(proposal.status,'awaiting_owner_confirmation');
  await f.reply(origin.utterance_id,offer);
  const answer=await f.ask('いいえ、次から赤ラベルにして',origin.utterance_id);
  const respond=(purpose_words:string)=>f.tool('respond_to_home_designation',{proposal:proposal.proposal,
    answer_id:answer.utterance_id,answer_text:answer.instruction_text,decision:'redirect',
    replacement:{device_ref:red.device_ref,target_words:'赤ラベル',instruction_words:'次から',purpose_words}});
  assert.ok((await respond('リビング湿度')).data?.reason);
  assert.equal((await respond('書斎温度')).status,'saved');
  const {matches}=await f.tool('get_saved_home_devices',{query:'書斎温度',utterance_id:answer.utterance_id});
  assert.equal(matches.length,1);
  assert.equal(matches[0].room,'書斎');
  assert.equal(matches[0].device_name_at_confirmation,'室温計');
  assert.match(matches[0].description,/書斎温度/u);
  assert.match(matches[0].description,/赤ラベル/u);
  assert.doesNotMatch(matches[0].description,/青/u);
  assert.equal((await f.tool('get_switchbot_context',{device_ref:matches[0].device.device_ref})).state.temperature,21);
  assert.deepEqual(f.reads,['meter-b']);assert.deepEqual(f.commands,[]);
});

test('stopping Home sharing during replacement verification prevents the save and invalidates its retry',async t=>{
  const {f,respond,replacement,lookup}=await offerStudioMeter(t);
  const inventory=f.holdInventory();
  const pending=respond('redirect',replacement);
  try {
    await Promise.race([inventory.entered,pending.then(()=>{throw Error('No inventory check for replacement');})]);
    await f.share(false);
  } finally {inventory.release();}
  assert.ok((await pending).data?.reason);
  await f.share(true);
  assert.ok((await respond('redirect',replacement)).data?.reason);
  assert.deepEqual((await lookup()).matches,[]);
  assert.deepEqual(f.commands,[]);
});

test('a saved Home device needs a current operation instruction at dispatch and preserves the retry identity',async t=>{
  const f=await household(t,true);
  const initial=(await f.tool('get_switchbot_context')).devices.find((d:{name:string})=>d.name==='Window blind');
  const assign=await f.ask('Remember the window blind for my office.');
  const saved=await f.tool('propose_home_designation',{...assign,intent:'explicit_instruction',action:'save',room:'Office',
    description:'The blind above my desk.',device_ref:initial.device_ref});
  assert.equal(saved.status,'saved');assert.deepEqual(f.commands,[]);
  const open=await f.ask('Open my office blind now.');
  const lookup=async(id:string)=>(await f.tool('get_saved_home_devices',{query:'Office',utterance_id:id})).matches[0];
  const choice=await lookup(open.utterance_id);
  const capabilities=await f.tool('discover_related_context',{from:'get_saved_home_devices.matches[].device.device_ref',reference:choice.device.device_ref});
  assert.ok(capabilities.capabilities.some((entry:{relation:string})=>entry.relation==='has_supported_operations'));
  assert.deepEqual(f.commands,[]);
  const operation={command:'turnOn',device_ref:choice.device.device_ref};
  assert.ok((await f.tool('operate_switchbot_device',operation)).data?.reason);
  const permission={kind:'current_request',utterance_id:open.utterance_id,owner_text:open.instruction_text};
  const execute=()=>f.tool('operate_switchbot_device',{...operation,operation_intent:permission});
  const [first,retry]=await Promise.all([execute(),execute()]);
  assert.equal(first.status,'accepted');assert.deepEqual(first,retry);
  assert.equal(first.physical_execution,'unverified');
  assert.deepEqual(f.commands,['blind']);
  const repeat=await f.ask('Open the office blind again.');
  const newer=await lookup(repeat.utterance_id);
  const pause=f.holdInventory();
  const pending=f.tool('operate_switchbot_device',{command:'turnOn',device_ref:newer.device.device_ref,
    operation_intent:{kind:'current_request',utterance_id:repeat.utterance_id,owner_text:repeat.instruction_text}});
  try {
    await pause.entered;
    const forget=await f.ask('Forget the office blind assignment.');
    const result=await f.tool('propose_home_designation',{...forget,action:'forget',intent:'explicit_instruction',designation_ref:newer.designation_ref});
    assert.equal(result.status,'forgotten');
  } finally {pause.release();}
  assert.ok((await pending).data?.reason);
  assert.deepEqual(f.commands,['blind']);
});

test('a retained one-time instruction can use a fresh reference after five minutes and cannot repeat with another one',async t=>{
  const f=await household(t,true);
  const blind=(await f.tool('get_switchbot_context')).devices.find((item:{name:string})=>item.name==='Window blind');
  const assign=await f.ask('Remember the blind above the office desk.');
  assert.equal((await f.tool('propose_home_designation',{...assign,action:'save',intent:'explicit_instruction',room:'Office',
    description:'Blind above the office desk.',device_ref:blind.device_ref})).status,'saved');
  const standing=await f.ask('For this conversation, open the office blind once when I start work.');
  const lookup=async()=>{
    const view=await f.tool('get_saved_home_devices',{query:'Office'});assert.equal(view.status,'available');return view.matches[0].device.device_ref;
  };
  const first=await lookup();
  const permission={utterance_id:standing.utterance_id,owner_text:standing.instruction_text,purpose:'When work starts'};
  const retain=await f.tool('retain_home_operation_instruction',{...permission,device_ref:first,command:'turnOn'});
  assert.equal(retain.status,'retained_in_this_conversation');assert.deepEqual(f.commands,[]);
  f.advance(360_000);
  const fresh=await lookup();assert.notEqual(first,fresh);
  const intent={...permission,kind:'standing_instruction',instruction_ref:retain.instruction_ref};
  const operate=(device_ref:string,command:string,operation_intent:unknown)=>f.tool('operate_switchbot_device',{device_ref,command,operation_intent});
  assert.ok((await operate(first,'turnOn',intent)).data?.reason);
  assert.ok((await operate(fresh,'turnOff',intent)).data?.reason);
  assert.ok((await operate(fresh,'turnOn',{...intent,purpose:'For another purpose'})).data?.reason);
  assert.deepEqual(f.commands,[]);
  const accepted=await operate(fresh,'turnOn',intent);assert.equal(accepted.status,'accepted');
  assert.equal(accepted.physical_execution,'unverified');assert.deepEqual(f.commands,['blind']);
  assert.deepEqual(await operate(fresh,'turnOn',intent),accepted);
  assert.ok((await operate(await lookup(),'turnOn',intent)).data?.reason);
  assert.deepEqual(f.commands,['blind']);
});

async function pairedBlinds(t:TestContext) {
  const f=await household(t,'two blinds');
  const devices=(await f.tool('get_switchbot_context')).devices as {name:string;device_ref:string}[];
  for(const [room,name] of [['Office','Window blind'],['Bedroom','Bedroom blind']]) {
    const device=devices.find(d=>d.name===name)!;
    const turn=await f.ask('Remember the '+name+' for the '+room+'.');
    const result=await f.tool('propose_home_designation',{...turn,action:'save',intent:'explicit_instruction',room,
      description:name+' in this room.',device_ref:device.device_ref});
    assert.equal(result.status,'saved');
  }
  const ref=async(room:string)=>(await f.tool('get_saved_home_devices',{query:room})).matches[0].device.device_ref as string;
  return {f,ref};
}

test('the exact saved-device attempt can be looked up after the owner changes topic without sending another command',async t=>{
  for(const outcome of ['accepted','uncertain']) await t.test(outcome,async t=>{
    const {f,ref}=await pairedBlinds(t);
    const operation=await f.ask('Open the Window blind now.');
    const command={device_ref:await ref('Office'),command:'turnOn',operation_intent:{
      kind:'current_request',utterance_id:operation.utterance_id,owner_text:operation.instruction_text,
      operation_part:{clause:'Open the Window blind now',target_words:'Window blind',action_words:'Open'},
    }};
    const operate=(override:Record<string,unknown>={})=>f.tool('operate_switchbot_device',{...command,...override});
    if(outcome==='uncertain') f.loseResponse();
    const receipt=await operate();
    if(outcome==='accepted') assert.equal(receipt.status,'accepted');
    else assert.equal(receipt.data?.reason,'switchbot_command_uncertain');
    assert.deepEqual(f.commandRequests,[{id:'blind',command:'turnOn'}]);
    await f.ask('Tell me the weather instead.');
    assert.deepEqual(await operate(),receipt);
    const fresh=await ref('Office');
    assert.notEqual(fresh,command.device_ref);
    const other=f.pair(), otherId=randomUUID();
    assert.equal((await f.phone('/api/utterances',{id:otherId,text:operation.instruction_text},other)).code,200);
    const denied=async(override:Record<string,unknown>)=>{
      const result=await operate(override);
      assert.ok(result.data?.reason);
      assert.notDeepEqual(result,receipt);
    };
    for(const change of [
      {device_ref:fresh}, {command:'turnOff'}, {parameter:'different'},
      {operation_intent:{...command.operation_intent,owner_text:'Another instruction'}},
      {operation_intent:{...command.operation_intent,operation_part:{...command.operation_intent.operation_part,clause:'blind'}}},
      {operation_intent:{...command.operation_intent,utterance_id:otherId}},
    ]) await denied(change);
    await f.share(false);
    await denied({});
    await f.share(true);
    await denied({});
    assert.deepEqual(f.commandRequests,[{id:'blind',command:'turnOn'}]);
  });
});

test('one paired turn can open a blind now and retain a separate instruction for later in either call order',async t=>{
  for(const first of ['operate','retain']) await t.test(first,async t=>{
    const {f,ref}=await pairedBlinds(t);
    const now={clause:'Open the Window blind now',target_words:'Window blind',action_words:'Open'};
    const later={clause:'close the Bedroom blind at sunset',target_words:'Bedroom blind',action_words:'close'};
    const turn=await f.ask(now.clause+', then '+later.clause+'.');
    const origin={utterance_id:turn.utterance_id,owner_text:turn.instruction_text};
    const today=await ref('Office'),evening=await ref('Bedroom');
    const open=()=>f.tool('operate_switchbot_device',{device_ref:today,command:'turnOn',
      operation_intent:{...origin,kind:'current_request',operation_part:now}});
    const retain=()=>f.tool('retain_home_operation_instruction',{...origin,purpose:'at sunset',repeat:'once',
      device_ref:evening,command:'turnOff',operation_part:later});
    let saved,opened;
    if(first==='operate'){opened=await open();saved=await retain();}
    else {saved=await retain();assert.deepEqual(f.commandRequests,[]);opened=await open();}
    assert.equal(opened.status,'accepted');assert.equal(saved.status,'retained_in_this_conversation');
    assert.equal((await retain()).instruction_ref,saved.instruction_ref);
    assert.deepEqual(await open(),opened);
    assert.deepEqual(f.commandRequests,[{id:'blind',command:'turnOn'}]);
    f.advance(360_000);
    assert.equal(f.commandRequests.length,1);
    const atSunset=await ref('Bedroom');
    const close=(device_ref:string)=>f.tool('operate_switchbot_device',{device_ref,command:'turnOff',
      operation_intent:{...origin,kind:'standing_instruction',instruction_ref:saved.instruction_ref,purpose:'at sunset'}});
    assert.equal((await close(atSunset)).status,'accepted');
    assert.notEqual((await close(await ref('Bedroom'))).status,'accepted');
    assert.deepEqual(f.commandRequests,[{id:'blind',command:'turnOn'},{id:'bedroom-blind',command:'turnOff'}]);
  });
});

test('two future actions on the same blind retain separate references without sending any command early',async t=>{
  const {f,ref}=await pairedBlinds(t);
  const instructions=[
    {room:'Office',command:'turnOn',purpose:'at sunrise',part:{clause:'Open the Window blind at sunrise',target_words:'Window blind',action_words:'Open'}},
    {room:'Office',command:'turnOff',purpose:'at sunset',part:{clause:'close the Window blind at sunset',target_words:'Window blind',action_words:'close'}},
  ];
  const turn=await f.ask(instructions.map(i=>i.part.clause).join(', then ')+'.');
  const origin={utterance_id:turn.utterance_id,owner_text:turn.instruction_text};
  const retain=async(i:typeof instructions[number])=>f.tool('retain_home_operation_instruction',{...origin,repeat:'once',
    command:i.command,purpose:i.purpose,device_ref:await ref(i.room),operation_part:i.part});
  const saved=await Promise.all(instructions.map(retain));
  assert.deepEqual(saved.map(r=>r.status),['retained_in_this_conversation','retained_in_this_conversation']);
  assert.notEqual(saved[0].instruction_ref,saved[1].instruction_ref);
  assert.deepEqual((await Promise.all(instructions.map(retain))).map(r=>r.instruction_ref),saved.map(r=>r.instruction_ref));
  f.advance(360_000);
  assert.deepEqual(f.commandRequests,[]);
  for(const [index,i] of instructions.entries()) {
    const operate=async(instruction_ref:string)=>f.tool('operate_switchbot_device',{device_ref:await ref(i.room),command:i.command,
      operation_intent:{...origin,kind:'standing_instruction',instruction_ref,purpose:i.purpose}});
    assert.notEqual((await operate(saved[1-index].instruction_ref)).status,'accepted');
    assert.equal((await operate(saved[index].instruction_ref)).status,'accepted');
  }
  assert.deepEqual(f.commandRequests,[{id:'blind',command:'turnOn'},{id:'blind',command:'turnOff'}]);
});

test('an unidentified blind or reusing a future clause for an immediate operation cannot add a dispatch',async t=>{
  const {f,ref}=await pairedBlinds(t);
  const vague={clause:'Open that one now',target_words:'that one',action_words:'Open'};
  const later={clause:'close the Bedroom blind at sunset',target_words:'Bedroom blind',action_words:'close'};
  const turn=await f.ask(vague.clause+', then '+later.clause+'.');
  const origin={utterance_id:turn.utterance_id,owner_text:turn.instruction_text};
  const operate=async(room:string,command:string,operation_part:typeof vague)=>f.tool('operate_switchbot_device',{
    device_ref:await ref(room),command,operation_intent:{...origin,kind:'current_request',operation_part}});
  const ambiguity=await operate('Office','turnOn',vague);
  assert.equal(ambiguity.data?.reason,'switchbot_operation_part_unverified');
  const retain=async(command:string,purpose:string)=>f.tool('retain_home_operation_instruction',{...origin,
    device_ref:await ref('Bedroom'),command,repeat:'once',purpose,operation_part:later});
  assert.equal((await retain('turnOff','now')).data?.reason,'switchbot_operation_part_unverified');
  const retained=await retain('turnOff','at sunset');
  assert.equal(retained.status,'retained_in_this_conversation');
  assert.equal((await retain('turnOn','at sunset')).data?.reason,'switchbot_operation_part_conflict');
  assert.equal((await operate('Bedroom','turnOff',later)).data?.reason,'switchbot_operation_lifetime_conflict');
  assert.deepEqual(f.commandRequests,[]);
  f.advance(360_000);
  const accepted=await f.tool('operate_switchbot_device',{device_ref:await ref('Bedroom'),command:'turnOff',
    operation_intent:{...origin,kind:'standing_instruction',instruction_ref:retained.instruction_ref,purpose:'at sunset'}});
  assert.equal(accepted.status,'accepted');
  assert.deepEqual(f.commandRequests,[{id:'bedroom-blind',command:'turnOff'}]);
});

test('deleting a subsequent owner turn cannot revive a formerly retained recurring instruction',async t=>{
  const f=await household(t,true);
  const blind=(await f.tool('get_switchbot_context')).devices.find((item:{name:string})=>item.name==='Window blind');
  const assign=await f.ask('Remember the blind above the office desk.');
  assert.equal((await f.tool('propose_home_designation',{...assign,action:'save',intent:'explicit_instruction',room:'Office',
    description:'Blind above the office desk.',device_ref:blind.device_ref})).status,'saved');
  const standing=await f.ask('During this conversation, open the office blind every time a work session starts.');
  const lookup=async()=>(await f.tool('get_saved_home_devices',{query:'Office'})).matches[0].device.device_ref;
  const original={utterance_id:standing.utterance_id,owner_text:standing.instruction_text,purpose:'When a work session starts'};
  const retained=await f.tool('retain_home_operation_instruction',{...original,device_ref:await lookup(),command:'turnOn',repeat:'as_instructed'});
  assert.equal(retained.status,'retained_in_this_conversation');
  f.advance(360_000);
  const intent={...original,instruction_ref:retained.instruction_ref,kind:'standing_instruction'};
  const operate=async(device_ref:string)=>f.tool('operate_switchbot_device',{device_ref,command:'turnOn',operation_intent:intent});
  assert.equal((await operate(await lookup())).status,'accepted');
  const next=await f.ask('Stop following that instruction.');
  assert.equal((await f.phone('/api/conversations/delete',{delete_ref:'question:'+next.utterance_id})).value.deleted,true);
  assert.ok((await operate(await lookup())).data?.reason);
  assert.deepEqual(f.commands,['blind']);
});

test('deleting an intervening question cannot make an old instruction or a reply to its offer current',async t=>{
  const f=await household(t);
  const [meter]=(await f.tool('get_switchbot_context')).devices;
  const fields={action:'save',room:'Studio',description:'Blue tag',device_ref:meter.device_ref};
  const question=await f.ask('Could the blue meter be the studio one?');
  const offer='Should I remember the blue meter for the studio?';
  const pending=await f.tool('propose_home_designation',{...fields,...question,intent:'ask',offer});
  await f.reply(question.utterance_id,offer);
  const later=await f.ask('Wait before saving that.');
  assert.equal((await f.phone('/api/conversations/delete',{delete_ref:'question:'+later.utterance_id})).value.deleted,true);
  assert.ok((await f.tool('propose_home_designation',{...fields,...question,intent:'explicit_instruction'})).data?.reason);
  const answer=await f.ask('Yes.',question.utterance_id);
  assert.ok((await f.tool('respond_to_home_designation',{proposal:pending.proposal,answer_id:answer.utterance_id,
    answer_text:answer.instruction_text,decision:'accept'})).data?.reason);
  assert.deepEqual((await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:answer.utterance_id})).matches,[]);
});


function instructionPart(clause:string,purpose_words:string,target_words:string) {
  return {clause,purpose_words,target_words};
}

test('one Japanese future qualifier can apply to two named room meters',async t=>{
  const f=await household(t);
  f.sensors[0].name='青い温度計';f.sensors[1].name='赤い温度計';
  const devices=(await f.tool('get_switchbot_context')).devices as {name:string;device_ref:string}[];
  const question=await f.ask('次から書斎は青い温度計、寝室は赤い温度計で');
  const parts=[instructionPart('書斎は青い温度計','書斎','青い温度計'),instructionPart('寝室は赤い温度計','寝室','赤い温度計')];
  for(const [i,part] of parts.entries()) {
    const selected=devices.find(d=>d.name===part.target_words)!;
    const result=await f.tool('propose_home_designation',{...question,action:'save',intent:'explicit_instruction',
      room:part.purpose_words,description:'部屋の温度確認',device_ref:selected.device_ref,instruction_part:part});
    assert.equal(result.status,'saved');
    assert.deepEqual(result.applied.map((p:{clause:string})=>p.clause),parts.slice(0,i+1).map(p=>p.clause));
  }
  for(const [part,temperature] of [[parts[0],30],[parts[1],21]] as const) {
    const {matches}=await f.tool('get_saved_home_devices',{query:part.purpose_words,utterance_id:question.utterance_id});
    assert.equal(matches.length,1);
    assert.equal(matches[0].device_name_at_confirmation,part.target_words);
    assert.equal((await f.tool('get_switchbot_context',{device_ref:matches[0].device.device_ref})).state.temperature,temperature);
  }
  assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
});

test('a Japanese answer using blue today and red from next time saves just the ongoing choice',async t=>{
  const {f,respond,replacement,lookup}=await offerStudioMeter(t,'今日は青で、次から赤で');
  assert.deepEqual((await lookup()).matches,[]);
  const result=await respond('redirect',{...replacement,target_words:'赤',instruction_words:'次から'});
  assert.equal(result.status,'saved');
  const {matches}=await lookup();
  assert.equal(matches.length,1);
  assert.equal(matches[0].device_name_at_confirmation,'赤い計器');
  assert.doesNotMatch(matches[0].description,/青/u);
  assert.equal((await f.tool('get_switchbot_context',{device_ref:matches[0].device.device_ref})).state.temperature,21);
  assert.deepEqual(f.reads,['meter-b']);assert.deepEqual(f.commands,[]);
  assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
});

test('one paired instruction saves two named meters for their respective rooms exactly once',async t=>{
  const f=await household(t);
  const tools=(await f.rpc('tools/list',{})).result.tools;
  for(const name of ['propose_home_designation','propose_place_association']) {
    const def=tools.find((tool:{name:string})=>tool.name===name);
    assert.deepEqual([...def.inputSchema.properties.instruction_part.required].sort(),['clause','purpose_words','target_words']);
  }
  const [blue,red]=(await f.tool('get_switchbot_context')).devices;
  const studio=instructionPart('the Blue tag for the Studio','Studio','Blue tag');
  const bedroom=instructionPart('the Red tag for the Bedroom','Bedroom','Red tag');
  const question=await f.ask('From now on, use '+studio.clause+' and '+bedroom.clause+'.');
  const save=(part:typeof studio,device_ref:string)=>f.tool('propose_home_designation',{...question,
    action:'save',intent:'explicit_instruction',room:part.purpose_words,description:'Temperature for this room.',
    device_ref,instruction_part:part});
  const pair=await Promise.all([save(studio,blue.device_ref),save(bedroom,red.device_ref)]);
  assert.deepEqual(pair.map(result=>result.status),['saved','saved']);
  const expected=[studio.clause,bedroom.clause].sort();
  const retries=await Promise.all([save(bedroom,red.device_ref),save(studio,blue.device_ref)]);
  for(const retry of retries) {
    assert.deepEqual(retry.applied.map((p:{clause:string})=>p.clause).sort(),expected);
    assert.ok(retry.applied.every((p:{source:string})=>p.source==='home'));
  }
  for(const [room,name] of [['Studio','Blue tag'],['Bedroom','Red tag']]) {
    const lookup=await f.tool('get_saved_home_devices',{query:room,utterance_id:question.utterance_id});
    assert.equal(lookup.matches.length,1);
    assert.equal(lookup.matches[0].device_name_at_confirmation,name);
  }
  assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
  assert.deepEqual(f.reads,[]);assert.deepEqual(f.commands,[]);
  await f.ask('What is the time?');
  const outdated=await save(studio,blue.device_ref);
  assert.ok(outdated.data?.reason);
  assert.equal(outdated.applied,undefined);
});

test('an earlier ordinary save permits a second instruction only when the two targets can still be distinguished',async t=>{
  for(const firstName of ['Blue tag','meter we discussed yesterday']) {
    const f=await household(t);
    const [blue,red]=(await f.tool('get_switchbot_context')).devices;
    const second=instructionPart('the Red tag for the Bedroom','Bedroom','Red tag');
    const q=await f.ask('From now on, use the '+firstName+' for the Studio and '+second.clause+'.');
    const command={...q,action:'save',intent:'explicit_instruction',description:'Temperature for this room.'};
    const original=await f.tool('propose_home_designation',{...command,room:'Studio',device_ref:blue.device_ref});
    assert.equal(original.status,'saved');
    const result=await f.tool('propose_home_designation',{...command,room:'Bedroom',device_ref:red.device_ref,instruction_part:second});
    const known=firstName==='Blue tag';
    assert.equal(result.status,known?'saved':'needs_clarification');
    assert.equal(result.applied.length,known?2:1);
    const studio=await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:q.utterance_id});
    const bedroom=await f.tool('get_saved_home_devices',{query:'Bedroom',utterance_id:q.utterance_id});
    assert.deepEqual(studio.matches.map((m:{device_name_at_confirmation:string})=>m.device_name_at_confirmation),['Blue tag']);
    assert.deepEqual(bedroom.matches.map((m:{device_name_at_confirmation:string})=>m.device_name_at_confirmation),known?['Red tag']:[]);
    assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
  }
});

test('an explicit Home and meeting-place instruction reports both confirmed clauses in either order',async t=>{
  for(const first of ['home','place']) {
    const f=await household(t);
    const [meter]=(await f.tool('get_switchbot_context')).devices;
    const namedEntrance=first==='home';
    if(namedEntrance) {
      for(const [index,name] of ['North entrance','South entrance'].entries()) {
        const seed=await f.ask('Remember '+name+' as an Exhibition door.');
        const result=await f.tool('propose_place_association',{utterance_id:seed.utterance_id,label:name,description:'Exhibition door',
          target:{kind:'point',latitude:10+index,longitude:20},intent:{kind:'instruction',text:seed.instruction_text}});
        assert.equal(result.status,'saved');
      }
    }
    const home=instructionPart('the Blue tag for the Studio','Studio','Blue tag');
    const place=namedEntrance? instructionPart('the North entrance for the Meeting','Meeting','North entrance'):
      instructionPart('the North entrance (10, 20) for the Meeting','Meeting','10, 20');
    const q=await f.ask('Remember '+home.clause+' and '+place.clause+' for next time.');
    const entranceRef=async(query:string)=>(await f.tool('get_saved_places',{query,utterance_id:q.utterance_id})).matches[0].place_ref;
    const target=namedEntrance?{kind:'place',place_ref:await entranceRef('North entrance')}:{kind:'point',latitude:10,longitude:20};
    const saveHome=()=>f.tool('propose_home_designation',{...q,action:'save',intent:'explicit_instruction',room:'Studio',
      description:'Temperature for this room.',device_ref:meter.device_ref,instruction_part:home});
    const savePlace=(selected=target)=>f.tool('propose_place_association',{utterance_id:q.utterance_id,label:'Meeting',description:'North entrance',
      target:selected,intent:{kind:'instruction',text:q.instruction_text},instruction_part:place});
    const [one,two]=first==='home'?[saveHome,savePlace]:[savePlace,saveHome];
    const firstResult=await one();
    assert.equal(firstResult.status,'saved');assert.equal(firstResult.applied.length,1);
    if(namedEntrance) {
      const wrong=await savePlace({kind:'place',place_ref:await entranceRef('South entrance')});
      assert.equal(wrong.status,'needs_clarification');assert.equal(wrong.reason,'designation_part_unverified');
      assert.deepEqual(wrong.applied.map((p:{clause:string})=>p.clause),[home.clause]);
      assert.deepEqual((await f.tool('get_saved_places',{query:'Meeting',utterance_id:q.utterance_id})).matches,[]);
    }
    const second=await two();
    assert.equal(second.status,'saved');
    assert.deepEqual(second.applied.map((p:{source:string;clause:string})=>[p.source,p.clause]).sort(),
      [['home',home.clause],['place',place.clause]]);
    assert.equal((await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:q.utterance_id})).matches.length,1);
    const venues=(await f.tool('get_saved_places',{query:'Meeting',utterance_id:q.utterance_id})).matches;
    assert.equal(venues.length,1);
    assert.equal(venues[0].grounds.length,1);
    assert.deepEqual(venues[0].grounds[0].requested_point,{latitude:10,longitude:20});
    const ui=(await f.phone('/api/updates')).value;
    assert.equal(ui.homeApproval,undefined);assert.equal(ui.placeApproval,undefined);
  }
});

test('an unresolved second meter leaves only the explicit room assignment in the response and storage',async t=>{
  const f=await household(t);
  const [blue,red]=(await f.tool('get_switchbot_context')).devices;
  const first=instructionPart('the Blue tag for the Studio','Studio','Blue tag');
  const unclear=instructionPart('the other one for the Bedroom','Bedroom','the other one');
  const q=await f.ask('Remember '+first.clause+' and maybe '+unclear.clause+'.');
  const save=(part:typeof first,device_ref:string)=>f.tool('propose_home_designation',{...q,action:'save',
    intent:'explicit_instruction',room:part.purpose_words,description:'Temperature.',device_ref,instruction_part:part});
  assert.equal((await save(first,blue.device_ref)).status,'saved');
  const result=await save(unclear,red.device_ref);
  assert.equal(result.status,'needs_clarification');
  assert.equal(result.reason,'designation_part_unverified');
  assert.deepEqual(result.applied.map((p:{source:string;clause:string})=>[p.source,p.clause]),[['home',first.clause]]);
  assert.deepEqual((await f.tool('get_saved_home_devices',{query:'Bedroom',utterance_id:q.utterance_id})).matches,[]);
  assert.equal((await f.tool('get_saved_home_devices',{query:'Studio',utterance_id:q.utterance_id})).matches.length,1);
  assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
});

async function clarifyBedroomMeter(t:TestContext) {
  const f=await household(t);
  f.sensors[0].name='青';f.sensors[1].name='赤';
  f.sensors.push({id:'meter-c',name:'白',temperature:18});
  const devices=(await f.tool('get_switchbot_context')).devices as {name:string;device_ref:string}[];
  const device=(name:string)=>devices.find(d=>d.name===name)!.device_ref;
  const origin=await f.ask('次から書斎は青、寝室はどちらかの温度計で');
  const first=instructionPart('書斎は青','書斎','青');
  const missing=instructionPart('寝室はどちらかの温度計','寝室','どちらかの温度計');
  const request={...origin,action:'save',intent:'explicit_instruction',description:'部屋の温度確認'};
  assert.equal((await f.tool('propose_home_designation',{...request,room:'書斎',
    device_ref:device('青'),instruction_part:first})).status,'saved');
  const partial=await f.tool('propose_home_designation',{...request,room:'寝室',device_ref:device('赤'),instruction_part:missing});
  assert.equal(partial.status,'needs_clarification');assert.equal(partial.applied_count,1);
  const offer='書斎は青で覚えたよ。寝室は赤と白、どっちにする？';
  const choice=await f.tool('propose_home_designation',{...request,intent:'clarify_part',room:'寝室',instruction_part:missing,offer,
    choices:['赤','白'].map(words=>({words,device_ref:device(words)}))});
  assert.equal(choice.status,'awaiting_owner_confirmation');assert.equal(choice.offer,offer);
  const rooms=async(room:string,id:string)=>(await f.tool('get_saved_home_devices',{query:room,utterance_id:id})).matches
    .map((m:{device_name_at_confirmation:string})=>m.device_name_at_confirmation);
  const select=(answer:{utterance_id:string;instruction_text:string},words:string)=>f.tool('respond_to_home_designation',{
    proposal:choice.proposal,answer_id:answer.utterance_id,answer_text:answer.instruction_text,decision:'select',choice_words:words});
  return {f,origin,offer,rooms,select,choice,device};
}

test('the next paired answer selects only the named bedroom meter and keeps the study assignment while waiting',async t=>{
  const {f,origin,offer,rooms,select,device}=await clarifyBedroomMeter(t);
  await f.reply(origin.utterance_id,offer);
  assert.deepEqual(await rooms('書斎',origin.utterance_id),['青']);
  assert.deepEqual(await rooms('寝室',origin.utterance_id),[]);
  const answer=await f.ask('赤で',origin.utterance_id);
  const other=await f.tool('propose_home_designation',{...answer,action:'save',intent:'explicit_instruction',
    room:'玄関',description:'玄関の温度確認',device_ref:device('白')});
  assert.notEqual(other.status,'saved');
  assert.deepEqual(await rooms('玄関',answer.utterance_id),[]);
  assert.notEqual((await select(answer,'白')).status,'saved');
  assert.deepEqual(await rooms('寝室',answer.utterance_id),[]);
  const saved=await select(answer,'赤');
  assert.equal(saved.status,'saved');
  assert.deepEqual(await select(answer,'赤'),saved);
  assert.deepEqual(await rooms('寝室',answer.utterance_id),['赤']);
  assert.deepEqual(await rooms('書斎',answer.utterance_id),['青']);
  assert.equal((await f.phone('/api/updates')).value.homeApproval,undefined);
  assert.deepEqual(f.commands,[]);
});

test('a vague answer, a different displayed question, a later turn or withdrawn sharing cannot select a bedroom meter',async t=>{
  for(const scenario of ['assent','other question','superseded','withdrawn']) await t.test(scenario,async t=>{
    const {f,origin,offer,rooms,select,choice}=await clarifyBedroomMeter(t);
    await f.reply(origin.utterance_id,scenario==='other question'?'廊下は赤と白、どっちにする？':offer);
    const answer=await f.ask(scenario==='assent'?'はい':'赤で',origin.utterance_id);
    const latest=scenario==='superseded'?await f.ask('時刻を教えて'):answer;
    if(scenario==='withdrawn') await f.share(false);
    if(scenario==='assent') await f.tool('respond_to_home_designation',{proposal:choice.proposal,
      answer_id:answer.utterance_id,answer_text:answer.instruction_text,decision:'accept'});
    assert.notEqual((await select(answer,'赤')).status,'saved');
    if(scenario==='withdrawn'){
      await f.share(true);
      assert.notEqual((await select(answer,'赤')).status,'saved');
    } else {
      assert.deepEqual(await rooms('書斎',latest.utterance_id),['青']);
    }
    assert.deepEqual(await rooms('寝室',latest.utterance_id),[]);
    assert.deepEqual(f.commands,[]);
  });
});

test('a displayed question can confirm a place or a Home device, never a second draft from the other source',async t=>{
  for(const first of ['place','home']) {
    const f=await household(t), [meter]=(await f.tool('get_switchbot_context')).devices;
    const origin=await f.ask(first==='place'?'Today we meet at this entrance.':'Today I used this meter in the studio.');
    const offer='Use that one next time?', reply=first==='place'?'Yes, the entrance at our meeting.':'Yes, that meter at our meeting entrance.';
    const homeDraft={action:'save',room:'Studio',description:'The studio meter',device_ref:meter.device_ref};
    const placeDraft={label:'meeting',description:'entrance',target:{kind:'point',latitude:10,longitude:20}};
    const homeOffer=()=>f.tool('propose_home_designation',{...origin,...homeDraft,intent:'ask',offer});
    const placeOffer=()=>f.tool('propose_place_association',{utterance_id:origin.utterance_id,...placeDraft,intent:{kind:'offer',text:offer}});
    const original=await (first==='place'?placeOffer():homeOffer());
    assert.ok(original.proposal);
    if(first==='place') {
      const reordered=await f.tool('propose_place_association',{
        intent:{text:offer,kind:'offer'},target:{longitude:20,kind:'point',latitude:10},
        description:placeDraft.description,label:placeDraft.label,utterance_id:origin.utterance_id});
      assert.equal(reordered.proposal,original.proposal);
    }
    assert.ok((await (first==='home'?placeOffer():homeOffer())).data?.reason);
    await f.reply(origin.utterance_id,offer);
    const yes=await f.ask(reply,origin.utterance_id);
    const competing=first==='place'
      ?await f.tool('propose_home_designation',{...yes,...homeDraft,intent:'explicit_instruction'})
      :await f.tool('propose_place_association',{...placeDraft,utterance_id:yes.utterance_id,intent:{kind:'instruction',text:reply}});
    assert.ok(competing.data?.reason);
    const part=instructionPart(reply,'meeting',first==='home'?'entrance':'the entrance');
    const competingPart=first==='place'
      ?await f.tool('propose_home_designation',{...yes,...homeDraft,intent:'explicit_instruction',instruction_part:part})
      :await f.tool('propose_place_association',{...placeDraft,utterance_id:yes.utterance_id,intent:{kind:'instruction',text:reply},instruction_part:part});
    assert.equal(competingPart.status,'needs_clarification');
    assert.deepEqual(competingPart.applied,[]);
    const result=first==='place'
      ?await f.tool('resolve_place_reply',{proposal:original.proposal,utterance_id:yes.utterance_id,reply,choice:'accept'})
      :await f.tool('respond_to_home_designation',{proposal:original.proposal,answer_id:yes.utterance_id,answer_text:reply,decision:'accept'});
    assert.equal(result.status,'saved');
    assert.equal((await f.tool('get_saved_home_devices',{query:'Studio'})).matches.length,first==='home'?1:0);
    assert.equal((await f.tool('get_saved_places',{query:'meeting'})).matches.length,first==='place'?1:0);
    assert.deepEqual(f.commands,[]);
  }
});
