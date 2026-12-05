import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AssertionStore, type AssertionChange, type AssertionEntry} from '../relationships/assertion-store.ts';
import {mentionsDesignationWords} from '../relationships/designation-offer.ts';
import type {DesignationPart} from '../relationships/designation-parts.ts';
import {ToolRejection} from '../tool-response.ts';
import type {SwitchBotDevice} from './provider.ts';
import {SwitchBotContext, validateSwitchBotBinding, type OperationNames} from './context.ts';

const uuid = z.uuid();
const text = (limit:number) => z.string().trim().min(1).max(limit).regex(/^[^\p{Cc}]+$/u);
const room = text(120), description = text(500);
const details = {room,description,device_ref:uuid};
const suggestion = z.discriminatedUnion('action', [
  z.object({action:z.literal('save'),...details}).strict(),
  z.object({action:z.literal('correct'),designation_ref:uuid,...details}).strict(),
  z.object({action:z.literal('forget'),designation_ref:uuid}).strict(),
]);
const target = z.object({device:z.unknown().transform(validateSwitchBotBinding),name:text(160)}).strict();
export const validateHomeTarget = (value:unknown) => target.parse(value);
export type HomeTarget = z.infer<typeof target>;
export interface HomeOwnerInstruction {
  id: string;
  owner: string;
  createdAt: number;
  current: () => boolean;
  part?: DesignationPart;
  choiceWords?:string;
}
export type HomeRedirect = {device_ref:string; target_words:string; purpose_words?:string};
type Entry = AssertionEntry<HomeTarget>;
type Version = {id:string;version:string};
type Selection = Version & {owner:string; expires:number; current:()=>boolean};
type Proposal = {
  owner:string; instruction:HomeOwnerInstruction; revision:string; expiresAt:number; signature:string;
  change:AssertionChange<HomeTarget>; sourceGuard:()=>boolean; rooms:string[]; deviceIds:string[];
};
const ttl = 5*60_000;
const denied = () => new ToolRejection('home_designation_changed','The Home designation or its authorization changed. Use the current conversation and evidence.');
const invalid = () => new ToolRejection('invalid_arguments','Use the declared Home designation arguments.');
const normalized = (word:string) => word.normalize('NFKC').toLowerCase();

const unverified=()=>new ToolRejection('designation_part_unverified','The owner’s clause must identify the actual room or purpose and the selected device.');
const wordsInName=new Intl.Segmenter('und',{granularity:'word'});
function containsWords(field:string,words:string) {
  const text=normalized(field);
  if(text===words) return true;
  if(!text.includes(words)) return false;
  const segments=wordsInName.segment(text);
  for(const {index} of segments) {
    if(!text.startsWith(words,index)) continue;
    const end=index+words.length;
    if(end===text.length || segments.containing(end)?.index===end) return true;
  }
  return false;
}
function matchesPurpose(part:DesignationPart,label:string,description:string) {
  const purpose=normalized(part.purpose_words), room=normalized(label);
  return purpose===room || (containsWords(purpose,room) && containsWords(description,purpose));
}
function confirmedTarget(entry:Entry,words:string) {
  return [entry.target.name,entry.label,entry.description].some(field=>containsWords(field,words));
}

/** Owns the optional room-to-device assertion. Only a trusted owner
 * confirmation adapter calls confirm; preparing a suggestion never persists it. */
export class HomeDesignations {
  private readonly store:AssertionStore<HomeTarget>;
  private readonly source:SwitchBotContext;
  private readonly now:()=>number;
  private readonly selected=new Map<string,Selection>();
  private readonly receipts=new Map<string,number>();
  private readonly proposals=new Map<string,Proposal>();

  constructor(store:AssertionStore<HomeTarget>,source:SwitchBotContext,now:()=>number=Date.now) {
    this.store=store;this.source=source;this.now=now;
  }

  private remember<T>(map:Map<string,T>,value:T,limit:number) {
    const id=randomUUID();
    map.set(id,value);
    if(map.size>limit) map.delete(map.keys().next().value!);
    return id;
  }
  activeOwner() { return this.store.activeOwner(); }
  responseContext(id:string) {
    if ((this.receipts.get(id)??0)<=this.now()) return;
    try { return this.source.responseContext(id); } catch { return; }
  }
  private versionCurrent(owner:string,entry:Version) {
    try { return this.store.entries(owner).some(e=>e.id===entry.id && e.version===entry.version); }
    catch { return false; }
  }
  private selectedEntry(owner:string,ref:string,entries:readonly Entry[]) {
    const view=this.selected.get(ref);
    if(!view || view.owner!==owner || this.now()>=view.expires || !view.current()) throw denied();
    const entry=entries.find(e=>e.id===view.id && e.version===view.version);
    if(!entry) throw denied();
    return entry;
  }

  /** Scope is provided by authenticated source/host context, never by a model-supplied owner ID. */
  async lookup(query:string, owner:string, scope:()=>boolean) {
    if(!room.safeParse(query).success) throw invalid();
    if(!scope()) throw denied();
    const state=await this.store.state(owner);
    if(!scope()) throw denied();
    const term=normalized(query.trim());
    const entries=state.entries.filter(entry=>(normalized(entry.label).includes(term) || normalized(entry.description).includes(term)) &&
      this.source.bindingStatus(owner,entry.target.device)==='active');
    if(entries.length>8) return {status:'partial',matches:[],guidance:'Narrow the room or purpose to distinguish the matches.'};
    const requests=entries.map(entry=>({target:entry.target.device, designationVersion:entry.version, versionGuard:()=>
      scope() && this.versionCurrent(owner,entry) && this.source.bindingStatus(owner,entry.target.device)==='active'}));
    let devices:Awaited<ReturnType<SwitchBotContext['resolveDesignations']>>=[];
    try { if (requests.length) devices=await this.source.resolveDesignations(owner,requests); }
    catch(error) { if(!(error instanceof ToolRejection)) throw error; }
    const matches=entries.map((entry,index)=>{
      const active=requests[index].versionGuard;
      if(!active()) throw denied();
      const designation_ref=this.remember(this.selected,{owner,id:entry.id,version:entry.version,expires:this.now()+ttl,current:active},96);
      const evidence=this.source.designationReceipt(owner,entry.target.device,active);
      const receipt=evidence.arguments.switchbot_read_ids[0];
      this.receipts.set(receipt,this.now()+ttl);
      if(this.receipts.size>256) this.receipts.delete(this.receipts.keys().next().value!);
      const response_context={tool:'respond_to_context',arguments:{factor_read_ids:{get_saved_home_devices:[receipt]}},
        expires_no_later_than:evidence.expires_no_later_than};
      const assertion={designation_ref,response_context,room:entry.label,description:entry.description,confirmed_at:new Date(entry.confirmedAt).toISOString(),
        provenance:'owner_confirmation',device_name_at_confirmation:entry.target.name};
      const device=devices[index];
      return {...assertion,status:device?'available':'device_unavailable',device};
    });
    if(!scope()) throw denied();
    return {status:matches.length>1?'ambiguous':matches[0]?.status??'empty',matches};
  }

  private matchingDevice(owner:string,entries:readonly Entry[],targetWords:string) {
    const words=normalized(targetWords);
    const known=entries.filter(entry=>confirmedTarget(entry,words) && this.source.bindingStatus(owner,entry.target.device)==='active');
    return (device:SwitchBotDevice)=>containsWords(device.name,words) || known.some(({target})=>
      target.device.id===device.id && target.device.type===device.type && target.device.kind===device.kind);
  }

  identifiesOperationTarget(owner:string,version:string,words:string,names?:OperationNames,sharedTurn?:string) {
    const entries=this.store.entries(owner).filter(entry=>this.source.bindingStatus(owner,entry.target.device)==='active');
    const selected=entries.find(entry=>entry.version===version);
    if(!selected) return false;
    const term=normalized(words),id=selected.target.device.id;
    const named=names && containsWords(names.inventory[names.selected],term);
    if(!named && ![selected.label,selected.description].some(field=>containsWords(field,term))) return false;
    if(names?.inventory.some((name,index)=>index!==names.selected && (containsWords(name,term) || (sharedTurn && mentionsDesignationWords(sharedTurn,name))))) return false;
    return !entries.some(entry=>entry.target.device.id!==id && (confirmedTarget(entry,term) ||
      (sharedTurn && [entry.label,entry.target.name].some(field=>mentionsDesignationWords(sharedTurn,field)))));
  }

  async prepareChoices(instruction:HomeOwnerInstruction,part:DesignationPart,roomName:string,detail:string,
    options:readonly {words:string;device_ref:string}[]) {
    if(!matchesPurpose(part,roomName,detail) || !instruction.current()) throw unverified();
    const owner=instruction.owner,state=await this.store.state(owner);
    if(instruction.createdAt<=state.forgotAt) throw denied();
    const requests=options.map(option=>({ref:option.device_ref,identifies:this.matchingDevice(owner,state.entries,option.words)}));
    const devices=await this.source.bindDesignations(owner,requests);
    if(new Set(devices.map(item=>item.binding.id)).size!==options.length) throw unverified();
    const current=()=>instruction.current() && this.now()<instruction.createdAt+ttl &&
      this.store.view(owner).revision===state.revision && devices.every(device=>device.guard());
    if(!current()) throw denied();
    return {current,select:async(words:string,replyCurrent:()=>boolean)=>{
      const option=options.find(candidate=>candidate.words===words);
      if(!option) throw unverified();
      const allowed=()=>current() && replyCurrent();
      if(!allowed()) throw denied();
      const card=await this.prepare({action:'save',room:roomName,description:part.purpose_words+' · '+words,device_ref:option.device_ref},
        {...instruction,current:allowed,choiceWords:words});
      return this.confirm(owner,card.proposal,allowed,card.revision);
    }};
  }

  async prepare(raw:unknown,instruction:HomeOwnerInstruction) {
    const parsed=suggestion.safeParse(raw);
    if(!parsed.success) throw invalid();
    if(!instruction.current() || this.now()<instruction.createdAt || this.now()>=instruction.createdAt+ttl) throw denied();
    const owner=instruction.owner;
    const state=await this.store.state(owner);
    const command=parsed.data, part=instruction.part, signature=JSON.stringify([command,part]);
    for(const [id,item] of this.proposals) {
      if(item.owner===owner && item.instruction.id===instruction.id && item.signature===signature && item.revision===state.revision &&
          this.now()<item.expiresAt && item.sourceGuard() && item.instruction.current()) return this.review(id,item,state.entries);
    }
    if(instruction.createdAt <= state.forgotAt || !instruction.current()) throw denied();
    const previous=command.action==='save' ? undefined : this.selectedEntry(owner,command.designation_ref,state.entries);
    let identifies=instruction.choiceWords?this.matchingDevice(owner,state.entries,instruction.choiceWords):undefined;
    if(part) {
      const words=normalized(part.target_words);
      if(previous && !matchesPurpose(part,previous.label,previous.description)) throw unverified();
      if(command.action==='forget') {
        const matches=state.entries.filter(entry=>matchesPurpose(part,entry.label,entry.description) &&
          confirmedTarget(entry,words) && this.source.bindingStatus(owner,entry.target.device)==='active');
        if(matches.length!==1 || matches[0]!==previous) throw unverified();
      } else {
        if(!matchesPurpose(part,command.room,command.description)) throw unverified();
        identifies=this.matchingDevice(owner,state.entries,part.target_words);
      }
    }
    let change:AssertionChange<HomeTarget>,sourceGuard:()=>boolean;
    if(command.action==='forget' && previous) {
      change={action:'forget',id:previous.id,version:previous.version};
      sourceGuard=()=>this.source.bindingStatus(owner,previous.target.device)==='active';
    } else if(command.action!=='forget') {
      const current=await this.source.bindDesignation(owner,command.device_ref,identifies);
      sourceGuard=current.guard;
      // Preserve only this clause's supported purpose and target. Caller prose
      // may also describe the other room included in the same utterance.
      const detail=part?description.safeParse(part.purpose_words+' · '+part.target_words):undefined;
      if(detail && !detail.success) throw unverified();
      const data={label:command.room,description:detail?.data ?? command.description,target:{device:current.binding,name:current.name}};
      change=previous?{action:'correct',id:previous.id,version:previous.version,...data}:{action:'save',...data};
    } else throw denied();
    if(!sourceGuard() || !instruction.current() || this.now()>=instruction.createdAt+ttl) throw denied();
    const rooms=previous?[normalized(previous.label)]:[];
    const deviceIds=previous?[previous.target.device.id]:[];
    if(change.action==='save' || change.action==='correct') {
      rooms.push(normalized(change.label)); deviceIds.push(change.target.device.id);
    }
    const item:Proposal={owner,instruction,revision:state.revision,signature,expiresAt:instruction.createdAt+ttl,change,sourceGuard,rooms,deviceIds};
    const latest=this.store.view(owner);
    if(latest.revision!==state.revision) throw denied();
    const id=this.remember(this.proposals,item,24);
    return this.review(id,item,latest.entries);
  }

  private review(id:string,p:Proposal,entries:readonly Entry[]) {
    const change=p.change;
    const existing=change.action==='save'?undefined:entries.find(e=>e.id===change.id && e.version===change.version);
    const next=p.change.action==='save'||p.change.action==='correct'?p.change:undefined;
    return {proposal:id,revision:p.revision,status:'awaiting_owner_confirmation',action:p.change.action,expiresAt:p.expiresAt,
      ...(existing?{previous:{room:existing.label,description:existing.description,name:existing.target.name}}:{}),
      ...(next?{proposed:{room:next.label,description:next.description,name:next.target.name}}:{})};
  }
  pending(owner:string) {
    const pending:ReturnType<HomeDesignations['review']>[]=[];
    try {
      const current=this.store.view(owner);
      for(const [id,item] of this.proposals) {
        if(item.owner!==owner) continue;
        if(item.revision!==current.revision || this.now()>=item.expiresAt || !item.instruction.current() || !item.sourceGuard()) {
          this.proposals.delete(id); continue;
        }
        pending.push(this.review(id,item,current.entries));
      }
    } catch { return []; } // A locked optional source cannot interrupt ordinary updates.
    return pending;
  }

  /** Called after a fresh authenticated confirmation, typically the next owner turn.
   * Recheck that exact turn and the original source through the encrypted-store commit. */
  async confirm(owner:string,proposal:string,authenticated:()=>boolean,expectedRevision?:string,redirect?:HomeRedirect) {
    const p=this.proposals.get(proposal);
    if(!p || p.owner!==owner || (expectedRevision!==undefined && expectedRevision!==p.revision)) throw denied();
    let replacementCurrent: (()=>boolean) | undefined;
    const allowed=()=>authenticated() && this.proposals.get(proposal)===p && this.now()<p.expiresAt &&
      p.instruction.current() && p.sourceGuard() && (replacementCurrent?.() ?? true);
    if(!allowed()) throw denied();
    let change=p.change;
    if(redirect) {
      if(change.action!=='save' && change.action!=='correct') throw denied();
      const purpose=redirect.purpose_words ?? change.label;
      if(!change.description.includes(purpose) && !change.label.includes(purpose)) throw invalid();
      // The old description may identify the rejected device, even if the two
      // provider names are the same. Keep just the inherited use and new target.
      const updated=description.safeParse(purpose+' · '+redirect.target_words);
      if(!updated.success) throw invalid();
      const replacement=await this.source.bindDesignation(owner,redirect.device_ref);
      replacementCurrent=replacement.guard;
      const previous=change.target.device, next=replacement.binding;
      if(!allowed() || (previous.id===next.id && previous.kind===next.kind)) throw denied();
      change={...change,description:updated.data,target:{device:next,name:replacement.name}};
    }
    if(change.action==='save') {
      const snapshot=this.store.view(owner), requested=change.target.device;
      if(snapshot.revision!==p.revision) throw denied();
      const exists=snapshot.entries.some(entry=>{
        const current=entry.target.device;
        return normalized(entry.label)===normalized(change.label) && normalized(entry.description)===normalized(change.description) &&
          current.accountGeneration===requested.accountGeneration && current.grant===requested.grant &&
          current.id===requested.id && current.kind===requested.kind && current.type===requested.type;
      });
      if(exists) {
        if(!allowed()) throw denied();
        this.proposals.delete(proposal);
        return {status:'already_saved',revision:snapshot.revision};
      }
    }
    const result=await this.store.change(owner,p.revision,change,allowed);
    this.proposals.delete(proposal);
    for(const [id,other] of this.proposals) {
      if(other.owner!==owner || other.revision!==p.revision) continue;
      const unrelated=!other.rooms.some(room=>p.rooms.includes(room)) &&
        (p.change.action!=='forget' || !other.deviceIds.some(device=>p.deviceIds.includes(device)));
      try {
        if(unrelated && other.expiresAt>this.now() && other.instruction.current() && other.sourceGuard()) {
          other.revision=result.revision; continue;
        }
      } catch { /* Losing a different proposal never changes this committed outcome. */ }
      this.proposals.delete(id);
    }
    return {status:p.change.action==='forget'?'forgotten':p.change.action==='correct'?'corrected':'saved',revision:result.revision};
  }

  dismiss(owner:string,proposal:string,authenticated:()=>boolean,expectedRevision?:string) {
    const p=this.proposals.get(proposal);
    if(!p || p.owner!==owner || (expectedRevision!==undefined && expectedRevision!==p.revision) || !authenticated()) throw denied();
    this.proposals.delete(proposal);
    return {status:'declined'};
  }

  async maintain() {
    await this.store.maintain();
    const owner=this.store.activeOwner();
    if(!owner) return;
    let state=await this.store.state(owner);
    for(const entry of state.entries) {
      if(this.source.bindingStatus(owner,entry.target.device)!=='retired') continue;
      const retired=()=>this.source.bindingStatus(owner,entry.target.device)==='retired';
      state=await this.store.change(owner,state.revision,{action:'retire',id:entry.id,version:entry.version},retired);
    }
    this.pending(owner);
  }

  close() { this.selected.clear();this.receipts.clear();this.proposals.clear();this.store.close(); }
}
