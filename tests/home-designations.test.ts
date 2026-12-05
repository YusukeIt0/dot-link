import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {randomBytes, randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DesignationParts, type DesignationPart} from '../server/relationships/designation-parts.ts';
import {AssertionStore} from '../server/relationships/assertion-store.ts';
import {SwitchBotContext} from '../server/switchbot/context.ts';
import {HomeDesignations,validateHomeTarget} from '../server/switchbot/designations.ts';
import {operationExcerpt} from '../server/switchbot/operation-parts.ts';
import {HomeDesignationConversation} from '../server/switchbot/designation-conversation.ts';
import type {SwitchBotDevice} from '../server/switchbot/provider.ts';

const alice='a'.repeat(64), bob='b'.repeat(64);
async function fixture(t:TestContext,withOperations=false) {
  const dir=mkdtempSync(join(tmpdir(),'dotlink-home-')),generation=randomUUID(),key=randomBytes(32);
  const meter:SwitchBotDevice={id:'fixture-north',name:'Hall',type:'Meter',kind:'physical',readable:true,operations:[]};
  const first:SwitchBotDevice=withOperations?{...meter,type:'Curtain',operations:[{command:'turnOn',parameter:'default'},{command:'turnOff',parameter:'default'}]}:meter;
  let now=1000,lists=0,observations=0,devices=[first,{...first,id:'fixture-south',name:'Garden'}];
  const commands:string[]=[];
  let uncertain=false;
  const source=new SwitchBotContext(join(dir,'consent'),{now:()=>now,ownerAuthorized:id=>id===alice,
    generation:()=>generation, credentials:async()=>({token:'synthetic',secret:'synthetic',generation}),
    provider:()=>({list:async()=>{lists++;return devices;},status:async d=>{observations++;return {temperature:d.id===meter.id?30:21};},
      command:async(device,command,_parameter,beforeSend)=>{
        assert.ok(withOperations,'Saving a designation must not operate a device');
        beforeSend?.();
        commands.push(device.id+' '+command);
        if(uncertain) throw Error('Synthetic unknown result');
      }})});
  const sharing=async(enabled:boolean)=>source.control({protocol:1,epoch:source.status(alice).switchbotEpoch,enabled,operations:enabled},alice);
  await sharing(true);
  const keys={async create(){return {wrapped:'synthetic',key:Buffer.from(key)};},async open(){return Buffer.from(key);}};
  const store=new AssertionStore(dir,keys,{namespace:'home',validate:validateHomeTarget,ownerStatus:id=>id===alice?'authorized':'revoked',now:()=>now});
  const home=new HomeDesignations(store,source,()=>now);
  const turns=new Map<string,{owner:string;createdAt:number;text:string}>(), order:string[]=[];
  let display:{id:string;offer:string}|undefined;
  const drafts=new Map<string,string>();
  const parts=new Map<string,DesignationParts>();
  const bridge={
    authenticatedDesignationTurn:(id:string,latestOnly=false)=>{
      const turn=turns.get(id);
      return !turn || now-turn.createdAt>=300_000 || (latestOnly && order.at(-1)!==id)?undefined:turn;
    },
    bindDesignationChoice:()=>true,
    answersDesignationOffer:(id:string)=>!!display && id===order.at(-1) && display.id===order.at(-2),
    claimDesignationDraft:(id:string,source:string,draft:unknown)=>{
      const signature=JSON.stringify([source,draft]);
      const existing=drafts.get(id);
      if(existing) return signature===existing;
      drafts.set(id,signature);return true;
    },
    applyDesignationPart:(id:string,source:'home'|'place',part:DesignationPart,draft:unknown,apply:()=>Promise<{status:string}>)=>{
      const queue=parts.get(id) ?? new DesignationParts();
      parts.set(id,queue);
      return queue.apply(turns.get(id)!.text,source,part,draft,()=>order.at(-1)===id,apply);
    },
    releaseDesignationDraft:(id:string,source:string,draft:unknown)=>{
      if(drafts.get(id)===JSON.stringify([source,draft])) drafts.delete(id);
    },
    retainHomeOperationTurn:(id:string,ownerText:string)=>{
      const turn=turns.get(id),count=order.length;
      if(!turn || turn.text!==ownerText || order.at(-1)!==id || now-turn.createdAt>=300_000) return;
      return {owner:turn.owner,current:()=>count===order.length && turns.has(id)};
    },
    currentDesignationQuestion:(id:string)=>turns.get(id),
    matchesDesignationReply:({owner,questionId,offer,answerId,answerText}:{owner:string;questionId:string;offer:string;answerId:string;answerText:string})=>
      display?.id===questionId && display.offer===offer && order.at(-2)===questionId && order.at(-1)===answerId &&
      turns.get(questionId)?.owner===owner && turns.get(answerId)?.owner===owner && turns.get(answerId)?.text===answerText,
  };
  const chat=new HomeDesignationConversation(home,bridge,id=>id===alice,()=>now);
  const utter=(text:string,owner=alice)=>{const id=randomUUID();turns.set(id,{owner,createdAt:++now,text});order.push(id);return {utterance_id:id,instruction_text:text};};
  const catalog=await source.read({});
  const refs=catalog.devices!.map(d=>d.device_ref);
  const save=(i:number,name:string)=>({action:'save',room:name,description:'Confirmed position of the sensor',device_ref:refs[i]});
  t.after(()=>{home.close();source.close();key.fill(0);rmSync(dir,{force:true,recursive:true});});
  return {chat,source,home,store,dir,refs,save,utter,turns,sharing,commands,uncertain:()=>{uncertain=true;},advance:(ms:number)=>{now+=ms;},lookup:(query:string)=>chat.lookup({query}),
    show:(id:string,offer:string)=>{display={id,offer};},rename:()=>{devices=devices.map(d=>({...d,name:'Meter'})).reverse();},
    remove:()=>{devices=[];},sample:()=>({lists,observations})};
}

test('an exact explicit owner turn immediately saves a private assignment; a duplicate, hypothetical or other-owner turn cannot write',async t=>{
  const f=await fixture(t), spoken=f.utter('From now on use the hall meter for the study.');
  const command={...spoken,...f.save(0,'Study'),intent:'explicit_instruction'};
  await assert.rejects(f.chat.propose({...command,instruction_text:'A different instruction'}));
  assert.equal((await f.chat.propose(command)).status,'saved');
  assert.equal((await f.chat.propose(command)).status,'already_applied');
  assert.equal((await f.store.state(alice)).entries.length,1);
  assert.deepEqual(f.chat.fallback(alice),[]);
  const fake={...f.save(0,'Study'),...f.utter('A different owner asks to remember this.',bob),intent:'explicit_instruction'};
  await assert.rejects(f.chat.propose(fake));
  const snapshot=readdirSync(join(f.dir,'home')).find(name=>name.startsWith('snapshot-'))!;
  assert.doesNotMatch(readFileSync(join(f.dir,'home',snapshot)).toString('utf8'), /fixture-north|Study|Hall/);
});

test('each part explicitly names the room and the device; an invalid candidate can be corrected independently',async t=>{
  const f=await fixture(t);
  const first='the Hall sensor for the Studio', second='the Garden sensor for the Bedroom';
  const turn=f.utter('From now on, use '+first+' and '+second+'.');
  const blue={clause:first,purpose_words:'Studio',target_words:'Hall'};
  const red={clause:second,purpose_words:'Bedroom',target_words:'Garden'};
  const apply=(index:number,room:string,part:DesignationPart)=>f.chat.propose({...turn,...f.save(index,room),
    description:'Temperature in Studio or Bedroom',intent:'explicit_instruction',instruction_part:part});
  assert.equal((await apply(1,'Studio',blue)).status,'needs_clarification');
  assert.equal((await apply(0,'Bedroom',blue)).status,'needs_clarification');
  assert.equal((await f.store.state(alice)).entries.length,0);
  assert.equal((await apply(0,'Studio',{...blue,target_words:'all'})).status,'needs_clarification');
  const before=f.sample();
  const results=await Promise.all([apply(0,'Studio',blue),apply(1,'Bedroom',red)]);
  assert.deepEqual(results.map(result=>result.status),['saved','saved']);
  assert.deepEqual(f.sample(),{lists:before.lists+2,observations:before.observations});
  assert.equal((await apply(1,'Bedroom',red)).status,'saved');
  assert.deepEqual((await f.store.state(alice)).entries.map(entry=>entry.label).sort(),['Bedroom','Studio']);
  assert.equal((await f.lookup('Studio')).matches.length,1);
  assert.equal((await f.lookup('Bedroom')).matches.length,1);
  assert.deepEqual(f.commands,[]);
});

test('a confirmed identity distinguishes a compound instruction even when the current provider names are identical',async t=>{
  const f=await fixture(t);
  const seed=f.utter('Remember the window alcove meter for the greenhouse.');
  await f.chat.propose({...seed,...f.save(0,'Greenhouse'),description:'Window alcove meter',intent:'explicit_instruction'});
  f.rename();
  const clear='the window alcove meter for Studio',ambiguous='the Meter for Bedroom';
  const turn=f.utter('From now on, use '+clear+' and '+ambiguous+'.');
  const apply=(index:number,clause:string,room:string,target:string)=>f.chat.propose({...turn,...f.save(index,room),intent:'explicit_instruction',
    instruction_part:{clause,purpose_words:room,target_words:target}});
  assert.equal((await apply(1,clear,'Studio','window alcove meter')).status,'needs_clarification');
  const saved=await apply(0,clear,'Studio','window alcove meter');
  assert.equal(saved.status,'saved');
  const unresolved=await apply(1,ambiguous,'Bedroom','Meter');
  assert.equal(unresolved.status,'needs_clarification');
  assert.deepEqual('applied' in unresolved && unresolved.applied,[{source:'home',clause:clear}]);
  assert.equal((await f.lookup('Studio')).matches.length,1);
  assert.deepEqual((await f.lookup('Bedroom')).matches,[]);
  assert.deepEqual(f.commands,[]);
});

test('a clarification prepares named candidates in one inventory read, preserves the first assignment and rechecks the selected identity',async t=>{
  const f=await fixture(t);
  const origin=f.utter('In future use the Hall meter for Studio, and either meter for Bedroom.');
  const first={clause:'the Hall meter for Studio',purpose_words:'Studio',target_words:'Hall'};
  const part={clause:'either meter for Bedroom',purpose_words:'Bedroom',target_words:'either meter'};
  const original={...origin,...f.save(0,'Studio'),intent:'explicit_instruction',instruction_part:first};
  assert.equal((await f.chat.propose(original)).status,'saved');
  const offer='For Bedroom, should I use Hall or Garden?';
  const choices=[{words:'Hall',device_ref:f.refs[0]},{words:'Garden',device_ref:f.refs[1]}];
  const question={...origin,room:'Bedroom',description:'Bedroom temperature',action:'save',intent:'clarify_part',instruction_part:part,offer,choices};
  await assert.rejects(f.chat.propose({...question,choices:[choices[0],{...choices[1],device_ref:f.refs[0]}]}));
  const before=f.sample();
  const pending=await f.chat.propose(question);
  assert.ok('proposal' in pending);
  assert.deepEqual(await f.chat.propose(question),pending);
  assert.deepEqual(f.sample(),{...before,lists:before.lists+1});
  f.show(origin.utterance_id,offer);
  const answer=f.utter('Garden, please.');
  const selected={proposal:pending.proposal,answer_id:answer.utterance_id,answer_text:answer.instruction_text,decision:'select',choice_words:'Garden'};
  await assert.rejects(f.chat.respond({...selected,choice_words:'Hall'}));
  f.rename();
  await assert.rejects(f.chat.respond(selected));
  assert.deepEqual((await f.store.state(alice)).entries.map(entry=>entry.label),['Studio']);
  assert.deepEqual(f.commands,[]);
});

test('a normal confirmation is bound to the exact offer and next owner reply; it never displays an implicit card',async t=>{
  const f=await fixture(t),start=f.utter('The hall meter is in the study.'),offer='Should I use the hall meter for the study next time?';
  const pending=await f.chat.propose({...start,...f.save(0,'Study'),intent:'ask',offer});
  assert.ok('proposal' in pending);
  assert.deepEqual(f.chat.fallback(alice),[]);
  assert.equal((await f.store.state(alice)).entries.length,0);
  f.show(start.utterance_id,offer);
  const yes=f.utter('Yes, use that one next time.');
  await assert.rejects(f.chat.propose({...yes,...f.save(0,'Study'),intent:'explicit_instruction'}));
  const response={proposal:pending.proposal,answer_id:yes.utterance_id,answer_text:yes.instruction_text,decision:'accept'};
  await assert.rejects(f.chat.respond({...response,answer_text:'This is invented'}));
  f.show(start.utterance_id,'A different question');
  await assert.rejects(f.chat.respond(response));
  f.show(start.utterance_id,offer);
  assert.equal((await f.chat.respond(response)).status,'saved');
  await assert.rejects(f.chat.respond(response));
  assert.equal((await f.store.state(alice)).entries.length,1);
});

test('redirecting a proposed correction updates the same assignment and retires its former evidence',async t=>{
  const f=await fixture(t);
  const start=f.utter('Use the hall meter for study temperature from now on.');
  const original={...start,...f.save(0,'Study'),intent:'explicit_instruction'};
  await assert.rejects(f.chat.propose({...original,device_ref:randomUUID()}));
  assert.equal((await f.chat.propose(original)).status,'saved');
  const before=(await f.store.state(alice)).entries[0];
  const old=(await f.lookup('Study')).matches[0];
  const receipt=f.chat.responseContext(old.response_context.arguments.factor_read_ids.get_saved_home_devices[0])!;
  const ask=f.utter('Which meter should I use for the study?'),offer='Keep using the hall meter for study temperature?';
  const proposed=await f.chat.propose({...ask,...f.save(0,'Study'),description:'Hall meter for study temperature',
    action:'correct',designation_ref:old.designation_ref,intent:'ask',offer});
  assert.ok('proposal' in proposed);
  f.show(ask.utterance_id,offer);
  const answer=f.utter('No, use the garden meter from now on.');
  const result=await f.chat.respond({proposal:proposed.proposal,answer_id:answer.utterance_id,answer_text:answer.instruction_text,
    decision:'redirect',replacement:{device_ref:f.refs[1],instruction_words:'from now on',target_words:'garden meter',purpose_words:'study temperature'}});
  assert.equal(result.status,'corrected');
  const after=(await f.store.state(alice)).entries;
  assert.equal(after.length,1);
  assert.equal(after[0].id,before.id);
  assert.notEqual(after[0].version,before.version);
  assert.equal(after[0].description,'study temperature · garden meter');
  assert.equal(receipt.guard(),false);
  assert.equal(receipt.recallAllowed(),false);
  assert.deepEqual(f.commands,[]);
});

test('a declined normal offer cannot generate a later fallback from the same turn, and a fallback requires an explicit current paired choice',async t=>{
  const f=await fixture(t),start=f.utter('The hall meter is in the study.'),offer='Use that meter for the study next time?';
  const input={...start,...f.save(0,'Study'),intent:'ask',offer};
  const p=await f.chat.propose(input);assert.ok('proposal' in p);
  f.show(start.utterance_id,offer);
  const no=f.utter('No, that was just for today.');
  assert.equal((await f.chat.respond({proposal:p.proposal,answer_id:no.utterance_id,answer_text:no.instruction_text,decision:'decline'})).status,'declined');
  await assert.rejects(f.chat.propose({...input,intent:'paired_fallback'}));
  assert.deepEqual(f.chat.fallback(alice),[]);
  const fresh=f.utter('I want to review the study assignment.');
  const card=await f.chat.propose({...fresh,...f.save(0,'Study'),intent:'paired_fallback'});
  assert.ok('proposal' in card && 'revision' in card && typeof card.revision==='string');
  assert.equal(f.chat.fallback(alice).length,1);assert.deepEqual(f.chat.fallback(bob),[]);
  const choice={action:'confirm',proposal:card.proposal,revision:card.revision};
  await assert.rejects(f.chat.fallbackChoice(bob,choice,()=>true));await assert.rejects(f.chat.fallbackChoice(alice,choice,()=>false));
  assert.equal((await f.chat.fallbackChoice(alice,choice,()=>true)).status,'saved');
  assert.deepEqual(f.chat.fallback(alice),[]);
});

test('confirmed room identity is independent of current inventory and measurement; correction or forgetting revokes both paths',async t=>{
  const f=await fixture(t);
  for(const [i,room] of ['Study west','Study east'].entries()) {
    const instruction=f.utter('Remember the meter for '+room);
    await f.chat.propose({...instruction,...f.save(i,room),intent:'explicit_instruction'});
  }
  f.rename();
  const before=f.sample(), result=await f.lookup('study');
  assert.equal(result.status,'ambiguous');
  assert.deepEqual(f.sample(),{lists:before.lists+1,observations:before.observations});
  const west=result.matches.find(m=>m.room==='Study west')!;
  const id=west.response_context.arguments.factor_read_ids.get_saved_home_devices[0];
  const placement=f.chat.responseContext(id)!;
  const westDevice=west.device!;
  assert.equal((await f.source.read({device_ref:westDevice.device_ref})).state?.temperature,30);
  const correction=f.utter('I moved the south meter to the west study. Use it there in future.');
  await f.chat.propose({...correction,...f.save(1,'Study west'),action:'correct',designation_ref:west.designation_ref,intent:'explicit_instruction'});
  assert.equal(placement.guard(),false);assert.equal(placement.recallAllowed(),false);
  await assert.rejects(f.source.read({device_ref:westDevice.device_ref}));
  const changed=(await f.lookup('Study west')).matches[0];
  assert.equal((await f.source.read({device_ref:changed.device!.device_ref})).state?.temperature,21);
  f.remove();
  const gone=(await f.lookup('Study west')).matches[0];
  assert.equal(gone.status,'device_unavailable');
  assert.equal(gone.device,undefined);
  const historical=f.chat.responseContext(gone.response_context.arguments.factor_read_ids.get_saved_home_devices[0])!;
  assert.ok(historical.guard());
  const forget=f.utter('Forget which device I use for the west study.');
  await f.chat.propose({...forget,action:'forget',designation_ref:gone.designation_ref,intent:'explicit_instruction'});
  assert.equal(historical.guard(),false);assert.equal(historical.recallAllowed(),false);
  assert.equal((await f.lookup('Study west')).status,'empty');
  assert.equal((await f.lookup('Study east')).matches.length,1);
  await assert.rejects(f.chat.propose({...correction,...f.save(1,'Study west'),intent:'explicit_instruction'}));
});

test('an operation uses a separate authenticated instruction, and replacement of that turn invalidates the proof',async t=>{
  const f=await fixture(t);
  const order=f.utter('Open the study curtain now.');
  const intent={kind:'current_request' as const,utterance_id:order.utterance_id,owner_text:order.instruction_text};
  const guard=f.chat.operationGuard(alice,intent);
  assert.equal(guard(),true);
  assert.equal(f.chat.operationGuard(bob,intent)(),false);
  assert.equal(f.chat.operationGuard(alice,{...intent,owner_text:'A different command'})(),false);
  f.utter('Stop. Leave it alone.');
  assert.equal(guard(),false);
});

test('an unclear answer cannot be relabelled as consent or switch to automatic fallback',async t=>{
  const f=await fixture(t),start=f.utter('The hall meter is there for today.'),offer='Use it for the study in future?';
  const p=await f.chat.propose({...start,...f.save(0,'Study'),intent:'ask',offer});
  assert.ok('proposal' in p); f.show(start.utterance_id,offer);
  const unsure=f.utter('I am not sure.');
  const response={proposal:p.proposal,answer_id:unsure.utterance_id,answer_text:unsure.instruction_text};
  assert.equal((await f.chat.respond({...response,decision:'unclear'})).status,'unconfirmed');
  await assert.rejects(f.chat.respond({...response,decision:'accept'}));
  await assert.rejects(f.chat.propose({...unsure,...f.save(0,'Study'),intent:'paired_fallback'}));
  assert.deepEqual(f.chat.fallback(alice),[]);
  assert.equal((await f.store.state(alice)).entries.length,0);
});

test('a superseded explicit instruction cannot overwrite a subsequent owner turn',async t=>{
  const f=await fixture(t),first=f.utter('Remember the hall meter for the study.');
  const newest=f.utter('Use the garden meter for the study instead.');
  await f.chat.propose({...newest,...f.save(1,'Study'),intent:'explicit_instruction'});
  await assert.rejects(f.chat.propose({...first,...f.save(0,'Study'),intent:'explicit_instruction'}));
  assert.equal((await f.store.state(alice)).entries.length,1);
  const current=(await f.lookup('Study')).matches[0];
  assert.equal((await f.source.read({device_ref:current.device!.device_ref})).state?.temperature,21);
});

test('a fallback hides while the store is unavailable and an old screen cannot save after another write', async t => {
  const f=await fixture(t);
  const card=await f.chat.propose({...f.utter('Let me confirm the study meter.'),...f.save(0,'Study'),intent:'paired_fallback'});
  assert.ok('proposal' in card && 'revision' in card && typeof card.revision==='string');
  const locked=t.mock.method(f.store,'view',()=>{throw Error('fixture store unavailable');});
  assert.deepEqual(f.chat.fallback(alice),[]);
  locked.mock.restore();
  assert.equal(f.chat.fallback(alice).length,1);
  const peer=await f.source.bindDesignation(alice,f.refs[1]);
  await f.store.change(alice,card.revision,{action:'save',label:'Garden',description:'Other confirmed room',
    target:{device:peer.binding,name:peer.name}});
  assert.deepEqual(f.chat.fallback(alice),[]);
  await assert.rejects(f.chat.fallbackChoice(alice,{action:'confirm',proposal:card.proposal,revision:card.revision},()=>true));
  assert.deepEqual((await f.store.state(alice)).entries.map(entry=>entry.label),['Garden']);
});

test('a lookup by designated purpose selects the relevant room without reading unrelated sensor state',async t=>{
  const f=await fixture(t);
  for(const [index,room,purpose] of [[0,'West room','Orchid temperature'],[1,'East room','Piano humidity']] as const) {
    await f.chat.propose({...f.utter('Remember the sensor in the '+room+' for '+purpose),...f.save(index,room),description:purpose,intent:'explicit_instruction'});
  }
  const before=f.sample();
  const selection=await f.lookup('PIANO');
  assert.deepEqual(selection.matches.map(match=>match.room),['East room']);
  assert.deepEqual(f.sample(),{lists:before.lists+1,observations:before.observations});
});

test('reaffirming the same room, purpose and device on a fresh turn preserves its original version and evidence',async t=>{
  const f=await fixture(t);
  const save=()=>f.chat.propose({...f.utter('From now on use this meter for the study.'),...f.save(0,'Study'),intent:'explicit_instruction'});
  await save();
  const original=(await f.lookup('Study')).matches[0];
  const receipt=f.chat.responseContext(original.response_context.arguments.factor_read_ids.get_saved_home_devices[0])!;
  const before=await f.store.state(alice);
  assert.equal((await save()).status,'already_saved');
  assert.deepEqual(await f.store.state(alice),before);
  assert.equal((await f.lookup('Study')).matches.length,1);
  assert.equal(receipt.guard(),true);
});

test('a retained paired instruction outlives the selected ref only for the original operation, assignment and purpose',async t=>{
  const f=await fixture(t,true);
  for (const [i,room] of ['Study','Hall'].entries()) {
    await f.chat.propose({...f.utter('Remember the blind for the '+room),...f.save(i,room),intent:'explicit_instruction'});
  }
  const newRef=async(room:string)=>(await f.lookup(room)).matches[0].device!.device_ref;
  const old=await newRef('Study');
  const turn=f.utter('Each morning, open the study blind if I am working there.');
  const fields={device_ref:old,command:'turnOn',purpose:'Each morning when the owner works there',repeat:'as_instructed',utterance_id:turn.utterance_id,owner_text:turn.instruction_text};
  const retained=f.chat.retainOperation(fields,f.source);
  assert.deepEqual(f.chat.retainOperation(fields,f.source),retained);
  assert.throws(()=>f.chat.retainOperation({...fields,purpose:'Another condition'},f.source));
  assert.deepEqual(f.commands,[]);
  const direct={kind:'current_request',utterance_id:fields.utterance_id,owner_text:fields.owner_text};
  await assert.rejects(f.source.operate({device_ref:old,command:'turnOn',operation_intent:direct},f.chat.operationGuard.bind(f.chat)),{reason:'switchbot_operation_intent_unavailable'});
  f.advance(301_000);
  const fresh=await newRef('Study'), other=await newRef('Hall');
  const intent={kind:'standing_instruction' as const,utterance_id:fields.utterance_id,owner_text:fields.owner_text,
    purpose:fields.purpose,instruction_ref:retained.instruction_ref};
  const operate=(ref:string,command:string,i= intent)=>f.source.operate({device_ref:ref,command,operation_intent:i},f.chat.operationGuard.bind(f.chat));
  await assert.rejects(operate(old,'turnOn'));
  await assert.rejects(operate(other,'turnOn'));
  await assert.rejects(operate(fresh,'turnOff'));
  await assert.rejects(operate(fresh,'turnOn',{...intent,purpose:'Every afternoon'}));
  assert.throws(()=>f.chat.retainOperation({...fields,device_ref:fresh},f.source));
  const [one,retry]=await Promise.all([operate(fresh,'turnOn'),operate(fresh,'turnOn')]);
  assert.deepEqual(one,retry); assert.deepEqual(f.commands,['fixture-north turnOn']);
  assert.equal(one.physical_execution,'unverified');
  f.uncertain();
  const next=await newRef('Study');
  await assert.rejects(operate(next,'turnOn'),{reason:'switchbot_command_uncertain'});
  await assert.rejects(operate(next,'turnOn'),{reason:'switchbot_command_uncertain'});
  await assert.rejects(operate(await newRef('Study'),'turnOn'),{reason:'switchbot_command_uncertain'});
  assert.deepEqual(f.commands,['fixture-north turnOn','fixture-north turnOn']);
  f.utter('Stop following this instruction.');
  await assert.rejects(operate(await newRef('Study'),'turnOn'),{reason:'switchbot_operation_intent_unavailable'});
});

test('a one-time operation cannot become a standing instruction after using the original turn',async t=>{
  const f=await fixture(t,true);
  await f.chat.propose({...f.utter('Remember the blind in the study.'),...f.save(0,'Study'),intent:'explicit_instruction'});
  const device_ref=(await f.lookup('Study')).matches[0].device!.device_ref;
  const turn=f.utter('Open the study blind this one time.');
  const original={utterance_id:turn.utterance_id,owner_text:turn.instruction_text};
  await f.source.operate({device_ref,command:'turnOn',operation_intent:{kind:'current_request',...original}},f.chat.operationGuard.bind(f.chat));
  const fresh=(await f.lookup('Study')).matches[0].device!.device_ref;
  await assert.rejects(f.source.operate({device_ref:fresh,command:'turnOn',operation_intent:{kind:'current_request',...original}},f.chat.operationGuard.bind(f.chat)),{reason:'switchbot_operation_consumed'});
  assert.throws(()=>f.chat.retainOperation({device_ref,command:'turnOn',purpose:'Every day',...original},f.source));
  assert.deepEqual(f.commands,['fixture-north turnOn']);
});


test('each operation uses its own setting, condition and complete words',()=>{
  const clause='Set the office blind to 40%',other='at 70% humidity, close the garden blind';
  const text=clause+', then '+other+'.';
  const part={clause,target_words:'office blind',action_words:'Set',parameter_words:'40%'};
  const scope={owner:alice,key:'fixture',version:'v',command:'setPosition',parameter:'0,ff,40',parameterFormat:'curtain position',commands:['setPosition','turnOff']};
  const matches=(target:string)=>target==='office blind';
  assert.equal(operationExcerpt(text,part,scope,matches).start,0);
  const denied={reason:'switchbot_operation_part_unverified'};
  assert.throws(()=>operationExcerpt(text,{...part,parameter_words:'70%'},{...scope,parameter:'0,ff,70'},matches),denied);
  assert.throws(()=>operationExcerpt(text,part,{...scope,parameter:'0,1,40'},matches),denied);
  assert.throws(()=>operationExcerpt(text,part,scope,matches,'at 70% humidity'),denied);
  assert.throws(()=>operationExcerpt(text,{...part,action_words:'off'},scope,matches),denied);
  const ambiguous=clause.replace('40%','40% instead of 50%');
  assert.throws(()=>operationExcerpt(ambiguous,{...part,clause:ambiguous,parameter_words:'40% instead of 50%'},{...scope,parameter:'0,ff,50'},matches),denied);
});

test('a shared target names exactly one current device or confirmed room across clauses',async t=>{
  const f=await fixture(t,true);
  await f.chat.propose({...f.utter('Remember this blind for the study.'),...f.save(0,'Study'),intent:'explicit_instruction'});
  const device_ref=(await f.lookup('Study')).matches[0].device!.device_ref;
  const first='At sunrise open Hall',second='at sunset close it';
  const turn=f.utter(first+', then '+second+'.');
  const retain=(ref:string,utterance:ReturnType<typeof f.utter>,clause:string,target_words:string)=>
    f.chat.retainOperation({device_ref:ref,command:'turnOff',purpose:'at sunset',utterance_id:utterance.utterance_id,
      owner_text:utterance.instruction_text,operation_part:{clause,target_words,action_words:'close'}},f.source);
  assert.equal(retain(device_ref,turn,second,'Hall').status,'retained_in_this_conversation');
  const two=f.utter('At sunrise open Hall and Garden, then '+second+'.');
  assert.throws(()=>retain(device_ref,two,second,'Hall'),{reason:'switchbot_operation_part_unverified'});
  f.rename();
  const renamed=(await f.lookup('Study')).matches[0].device!.device_ref;
  const both=f.utter('At sunrise open Meter, then '+second+'.');
  assert.throws(()=>retain(renamed,both,second,'Meter'),{reason:'switchbot_operation_part_unverified'});
  const oldName=f.utter('At sunrise open Hall, then '+second+'.');
  assert.throws(()=>retain(renamed,oldName,second,'Hall'),{reason:'switchbot_operation_part_unverified'});
  const ownerRoom=f.utter('At sunrise open Study, then '+second+'.');
  assert.equal(retain(renamed,ownerRoom,second,'Study').status,'retained_in_this_conversation');
  assert.deepEqual(f.commands,[]);
});


test('a recorded current request outlives its owner turn only while the original device reference stays valid',async t=>{
  const f=await fixture(t,true);
  await f.chat.propose({...f.utter('Remember the blind in the study.'),...f.save(0,'Study'),intent:'explicit_instruction'});
  const turn=f.utter('Open the study blind now.');
  f.advance(120_000);
  const device_ref=(await f.lookup('Study')).matches[0].device!.device_ref;
  const intent={kind:'current_request',utterance_id:turn.utterance_id,owner_text:turn.instruction_text};
  const args={device_ref,command:'turnOn',operation_intent:intent};
  const operate=(request:unknown)=>f.source.operate(request,f.chat.operationGuard.bind(f.chat));
  const original=await operate(args);
  f.advance(190_000);
  const lists=f.sample().lists;
  assert.deepEqual(await operate(args),original);
  assert.equal(f.sample().lists,lists);
  await assert.rejects(operate({...args,operation_intent:{...intent,owner_text:'Different words.'}}),{reason:'switchbot_operation_conflict'});
  f.advance(120_000);
  await assert.rejects(operate(args),{reason:'switchbot_reference_expired'});
  assert.deepEqual(f.commands,['fixture-north turnOn']);
});
