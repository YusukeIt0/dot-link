import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {z} from 'zod';
import {decisionFactorTool} from '../context-guidance.ts';
import type {EnvironmentHistory} from '../history/environment-history.ts';
import type {FactorSources} from '../http.ts';
import {ToolRejection} from '../tool-response.ts';
import {placeIntentSchema} from './place-conversation.ts';
import {designationPartSchema,sameDesignationWords} from './designation-parts.ts';
import {AssertionStore, type AssertionChange, type AssertionEntry} from './assertion-store.ts';
import type {TraversalProvider} from './traversal.ts';

const id = z.uuid();
const label = z.string().trim().min(1).max(120).regex(/^[^\p{Cc}]+$/u);
const description = z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u);
const coordinates = z.object({latitude:z.number().min(-90).max(90), longitude:z.number().min(-180).max(180)}).strict();
const endpoint = z.discriminatedUnion('kind', [
  coordinates.extend({kind:z.literal('point')}),
  z.object({kind:z.literal('plan'), binding:z.string().min(1).max(3900)}).strict(),
  z.object({kind:z.literal('place'), entry:id}).strict(),
]);
const schema = z.object({subject:id, endpoint}).strict();
export type PlaceTarget = z.infer<typeof schema>;
export const validatePlace = (value: unknown) => schema.parse(value);
const placeSuggestionTarget=z.discriminatedUnion('kind',[coordinates.extend({kind:z.literal('point')}),
  z.object({kind:z.literal('plan'),plan_ref:id}).strict(),z.object({kind:z.literal('place'),place_ref:id}).strict()]);
const suggestion = z.object({utterance_id:id,label,description,target:placeSuggestionTarget}).strict();
const edit = {revision:id, proposal:id, label:label.optional(), description:description.optional()};
const command = z.discriminatedUnion('action', [
  z.object({action:z.literal('save'), ...edit, alongside:id.optional(), version:id.optional()}).strict(),
  z.object({action:z.literal('correct'), ...edit, id, version:id}).strict(),
  z.object({action:z.literal('forget'), revision:id, id, version:id}).strict(),
]);
const ttl = 5 * 60_000;
const denied = () => new ToolRejection('place_access_changed','This designation or its source changed. Reconsider the currently available evidence.');
const bad = () => new ToolRejection('invalid_arguments','Use the published fields and an authorized starting reference.');
const pointText = (p: {latitude:number; longitude:number}) => [p.latitude,p.longitude].join(', ');
const purposeKey = (name:string) => name.normalize('NFKC').toLowerCase();
type Entry = AssertionEntry<PlaceTarget>;
type Question = {owner:string; createdAt:number};
type Proposal = {conversation?:boolean; owner:string; utterance:string; sourceRef:string; revision:string; label:string; description:string; endpoint:PlaceTarget['endpoint']; detail:string; point:string; expiresAt:number; guard:()=>boolean};
type Path = {point:{latitude:number; longitude:number}; entries:Entry[]; planGuard?:()=>boolean; archiveId?:string};
type Handle = {pointTag:(point:Path['point'])=>string; owner:string; subject:string; expiresAt:number; versions:string; guard:()=>boolean; recall:()=>boolean};
const textProp = {type:'string'};
const uuidProp = {type:'string',format:'uuid'};

export const savedPlacesTool = decisionFactorTool({
  name:'get_saved_places',
  description:"Find owner-confirmed place designations by a short relevant label. When answering a paired question, supply its current utterance_id to select the right owner. A direct lookup works only when the relay can establish one authorized pairing owner. Treat names as search terms. Each match identifies a separate purpose; inspect its distinct grounds, coordinates, provenance and confirmation time. Ordinary conversation needs no saved place. Never revive a forgotten designation from a past conversation. Use a fresh place_ref with read_related_context when historical weather at its designated point matters. Match each forecast row's applies_to_point to a ground's point_tag from that lookup. A tag identifies spatial applicability within that lookup only. Use the current conversation to identify the intended destination. Ask which place the person means only when the remaining choices would change the answer.",
  inputSchema:{type:'object',properties:{query:{type:'string',minLength:1,maxLength:120},utterance_id:uuidProp},required:['query'],additionalProperties:false},
  annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false},
});

export const proposePlaceTool = {
  name:'propose_place_association',
  description:"When remembering, correcting or forgetting a place matters, prepare the whole change in conversation. Use intent.operation=forget and the selected ground’s designation_ref to forget it. Use the current paired utterance_id. For a clear standalone instruction include intent.kind=instruction and its whole text. After declining a suggestion, use resolve_place_reply with choice=redirect if the owner explicitly designated another ongoing target in that same reply. If the labels are paraphrased, identify the person's own purpose_words and target_words. An everyday reply such as ‘yes, same place next time’ belongs to its preceding offer. Otherwise supply one natural yes/no question about that specific change in intent.kind=offer. To include an answer in the same message, pass it separately as intent.answer_text. Send the whole returned offer verbatim through the usual responder. If more than one choice is open, clarify first. Use resolve_place_reply with the person's next answer. Identify the purpose and target, and both old and new targets for a correction; use the old ground's designation_ref. No routine suggestion for a one-time choice, declined offer, inferred habit or reopened transcript. A forgotten relationship requires a fresh designation. A selected plan stays plan-dependent, a saved-place link uses its reference, and independent coordinates require an independently specified point. For multiple independent explicit assignments in one turn, use instruction_part on every call. Quote a unique passage pairing that purpose and target. Read the whole instruction. An opening instruction about future use can cover several passages. When the person mixes a choice for today and a choice for the future, submit only the ongoing designation. Use an identifiable existing place or plan, or coordinates the person actually specified. Report the returned applied changes; clarify only an unresolved item. In a host chat without a verified owner turn, continue the conversation without claiming to save.",
  inputSchema:{type:'object', properties:{utterance_id:uuidProp,instruction_part:designationPartSchema,intent:placeIntentSchema,label:textProp,description:textProp,target:{
    oneOf:[{type:'object',properties:{kind:{const:'point'},latitude:{type:'number'},longitude:{type:'number'}},required:['kind','latitude','longitude'],additionalProperties:false},
      ...[['plan','plan_ref'],['place','place_ref']].map(([kind,field])=>({type:'object',properties:{kind:{const:kind},[field]:uuidProp},required:['kind',field],additionalProperties:false}))]}},
    anyOf:[{required:['label','description','target']},{required:['intent'],properties:{intent:{required:['operation'],properties:{operation:{const:'forget'}}}}},
      {required:['target','intent'],properties:{intent:{required:['kind','target_words','instruction_words'],properties:{kind:{const:'instruction'}}}}}],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
};

function remember<T extends {expiresAt:number}>(map:Map<string,T>, value:T, now:number, limit:number) {
  for (const [key,item] of map) if (item.expiresAt <= now) map.delete(key);
  while (map.size >= limit) map.delete(map.keys().next().value!);
  const key = randomUUID(); map.set(key,value); return key;
}

export class PlaceAssociations {
  private readonly store:AssertionStore<PlaceTarget>;
  private readonly archives?:EnvironmentHistory;
  private readonly question:(id:string, confirming?:boolean)=>Question|undefined;
  private readonly now:()=>number;
  private readonly soleOwner:(owner:string)=>boolean;
  private readonly proposals=new Map<string,Proposal>();
  private readonly entryRefs=new Map<string,{owner:string;id:string;version:string;expiresAt:number;guard:()=>boolean}>();
  private readonly handles=new Map<string,Handle>();
  private readonly reads=new Map<string,Handle>();

  constructor(store:AssertionStore<PlaceTarget>, archives:EnvironmentHistory|undefined, question:(id:string, confirming?:boolean)=>Question|undefined,
    now=Date.now, soleOwner:(owner:string)=>boolean=()=>false) {
    this.store=store; this.archives=archives; this.question=question; this.now=now; this.soleOwner=soleOwner;
  }

  // Keep a link to one explicit designation. Identical names never join two records.
  private paths(owner:string, entry:Entry, entries:Entry[], visited:string[]=[]):Path[] {
    if (visited.length >= 4 || visited.includes(entry.id)) return [];
    const target=entry.target.endpoint;
    if (target.kind==='point') return [{point:{latitude:target.latitude,longitude:target.longitude},entries:[entry]}];
    if (target.kind==='plan') {
      const plan=this.archives?.readDesignatedPlan(owner,target.binding);
      return plan ? [{point:{latitude:plan.latitude,longitude:plan.longitude},entries:[entry],planGuard:plan.guard,archiveId:plan.receiptId}] : [];
    }
    const next=entries.find(other=>other.id===target.entry);
    return next ? this.paths(owner,next,entries,[...visited,entry.id]).map(path=>({...path,entries:[entry,...path.entries]})) : [];
  }

  // No archive receipts are issued while checking a cached result or rendering settings.
  private dependencyState(owner:string, entry:Entry, entries:Entry[], visited:string[]=[]):'current'|'retired'|'unavailable' {
    if (visited.length>=4 || visited.includes(entry.id)) return 'unavailable';
    const target=entry.target.endpoint;
    if (target.kind==='point') return 'current';
    if (target.kind==='plan') return this.archives?.bindingStatus(owner,target.binding)??'unavailable';
    const next=entries.find(other=>other.id===target.entry);
    return next ? this.dependencyState(owner,next,entries,[...visited,entry.id]) : 'retired';
  }

  private valid(owner:string, entry:Entry, entries:Entry[]) {
    return this.dependencyState(owner,entry,entries)==='current';
  }

  private presentation(owner:string, entry:Entry, entries:Entry[], visited:string[]=[]):{label:string;description:string;detail:string;point:string}|undefined {
    if (visited.length >= 4 || visited.includes(entry.id)) return;
    const endpoint = entry.target.endpoint;
    if (endpoint.kind === 'plan') {
      const plan = this.archives?.planLabel(owner, endpoint.binding);
      if (!plan) return;
      return {label:plan.label, description:plan.description, detail:[plan.requestedAt, pointText(plan)].filter(Boolean).join(' · '), point:pointText(plan)};
    }
    if (endpoint.kind === 'point') return {label:entry.label, description:entry.description, detail:pointText(endpoint), point:pointText(endpoint)};
    const target = entries.find(e => e.id === endpoint.entry);
    const linked = target && this.presentation(owner, target, entries, [...visited,entry.id]);
    if (!linked) return;
    return {label:entry.label, description:entry.description, detail:[linked.label,linked.description,linked.detail].join(' · '),point:linked.point};
  }

  private resolve(owner:string,subject:string) {
    const entries=this.store.entries(owner);
    return entries.filter(e=>e.target.subject===subject).flatMap(entry=>this.paths(owner,entry,entries));
  }

  private signature(owner:string,subject:string) {
    const entries=this.store.entries(owner);
    const relevant=new Map<string,string>();
    const include=(e:Entry)=>{
      if(relevant.has(e.id)) return;
      relevant.set(e.id,e.version);
      if(e.target.endpoint.kind==='place'){
        const nextId=e.target.endpoint.entry, next=entries.find(x=>x.id===nextId);
        if(next) include(next);
      }
    };
    for(const entry of entries.filter(e=>e.target.subject===subject && this.valid(owner,e,entries))) include(entry);
    return JSON.stringify([...relevant].sort(([a],[b])=>a.localeCompare(b)));
  }

  private handle(owner:string,subject:string,paths:Path[], scoped:()=>boolean) {
    const versions=this.signature(owner,subject);
    const current=()=>{try{return scoped() && this.store.activeOwner()===owner && this.signature(owner,subject)===versions;}catch{return false;}};
    const expiresAt=this.now()+ttl;
    const key=randomBytes(32);
    const pointTag=(point:Path['point'])=>createHmac('sha256',key).update(JSON.stringify([point.latitude,point.longitude])).digest('hex').slice(0,32);
    const handle:Handle={pointTag,owner,subject,versions,expiresAt,recall:current,guard:()=>this.now()<expiresAt && current() && paths.every(p=>!p.planGuard || p.planGuard())};
    if (!paths.length || !handle.guard()) throw denied();
    return {pointTag,place_ref:remember(this.handles,handle,this.now(),96),receipt:remember(this.reads,handle,this.now(),96)};
  }

  responseContext(id:string) {
    const h=this.reads.get(id);
    if(!h || !h.guard()) return;
    return {owner:h.owner,guard:()=>this.reads.get(id)===h && h.guard(),recallAllowed:h.recall};
  }

  open(reference:string) {
    const handle=this.handles.get(reference);
    if (!handle || !handle.guard()) return;
    const paths=this.resolve(handle.owner,handle.subject);
    if (!paths.length || paths.length>8 || !handle.guard()) return;
    const receipt=remember(this.reads,handle,this.now(),96);
    const entries=this.store.entries(handle.owner);
    const partial=entries.some(e=>e.target.subject===handle.subject && this.dependencyState(handle.owner,e,entries)==='unavailable');
    return {owner:handle.owner,subject:handle.subject,paths,pointTag:handle.pointTag,partial,guard:handle.guard,receipt};
  }

  lookup(raw:unknown) {
    const parsed=z.object({query:label,utterance_id:id.optional()}).strict().safeParse(raw);
    if(!parsed.success) throw bad();
    const owner=this.store.activeOwner();
    const unavailable=()=>({status:'unavailable',matches:[]});
    if (!owner) return unavailable();
    const questionId=parsed.data.utterance_id;
    const question=questionId ? this.question(questionId) : undefined;
    if (questionId && question?.owner!==owner) return unavailable();
    // Bind the original scope to every reference and receipt. A later explicit
    // question cannot rescue a handle issued by an ambiguous direct lookup.
    let lost=false;
    const scoped=()=>{
      if (lost) return false;
      if (questionId && question) {
        const live=this.question(questionId,true);
        lost=live?.owner!==owner || live.createdAt!==question.createdAt;
      } else lost=!this.soleOwner(owner);
      return !lost;
    };
    if (!scoped()) return unavailable();
    const entries=this.store.entries(owner);
    const term=purposeKey(parsed.data.query);
    const deadline = performance.now() + 1000;
    const limited = (guidance:string) => scoped() ? {status:'partial',matches:[],guidance} : unavailable();
    const bounded = () => limited('The search did not finish within its work budget.');
    let incomplete = false;
    const subjects = new Set<string>();
    for (const entry of entries) {
      if (performance.now() > deadline) return bounded();
      const display = this.presentation(owner,entry,entries);
      if (display && purposeKey(display.label).includes(term)) subjects.add(entry.target.subject);
      if (!display && this.dependencyState(owner,entry,entries)==='unavailable') incomplete = true;
    }
    if (subjects.size>8) return limited('Narrow the purpose to distinguish the matches.');
    const matches=[];
    for(const subject of subjects){
      const paths=this.resolve(owner,subject);
      if(paths.length>8) return limited('Too many independent designations to support this answer.');
      if(!paths.length) continue;
      const {place_ref,receipt,pointTag}=this.handle(owner,subject,paths,scoped);
      const archive=[...new Set(paths.flatMap(p=>p.archiveId ? [p.archiveId]:[]))];
      const grounds=paths.map(({entries:chain, point})=>{
        const e=chain[0], display=this.presentation(owner,e,entries);
        if (!display) throw denied();
        const selected=this.handles.get(place_ref)!;
        const designation_ref=remember(this.entryRefs,{owner,id:e.id,version:e.version,expiresAt:selected.expiresAt,guard:selected.guard},this.now(),192);
        return {purpose:display.label,description:display.description,designation_ref,kind:e.target.endpoint.kind,
          provenance:'owner_confirmation',confirmed_at:new Date(e.confirmedAt).toISOString(),requested_point:point,point_tag:pointTag(point),
          via:chain.map(link=>({kind:link.target.endpoint.kind,confirmed_at:new Date(link.confirmedAt).toISOString()}))};
      });
      matches.push({place_ref,grounds,status:new Set(paths.map(p=>pointText(p.point))).size>1?'ambiguous':'available',
        response_context:{tool:'respond_to_context',arguments:{factor_read_ids:{get_saved_places:[receipt]},...(archive.length?{archive_read_ids:archive}:{})}}});
    }
    if (!scoped()) return unavailable();
    if (performance.now() > deadline || Buffer.byteLength(JSON.stringify(matches)) > 48*1024) return bounded();
    return {status:matches.length>1?'ambiguous':incomplete?'partial':matches[0]?.status??'empty',matches,
      ...(incomplete?{coverage:'partial'}:{})};
  }

  async selectedDesignation(owner:string,ref:string){
    const selected=this.entryRefs.get(ref);
    if(!selected || selected.owner!==owner || !selected.guard()) return;
    const state=await this.store.state(owner), entries=state.entries;
    const entry=entries.find(e=>e.id===selected.id && e.version===selected.version);
    const display=entry && this.presentation(owner,entry,entries);
    if(!entry || !display) return;
    const current=()=>this.entryRefs.get(ref)===selected && selected.guard();
    return {id:selected.id,version:selected.version,revision:state.revision,kind:entry.target.endpoint.kind,...display,current};
  }

  async propose(raw:unknown) {
    const card=await this.prepare(raw,false);
    return {status:'awaiting_owner_confirmation',expires_at:new Date(card.expiresAt).toISOString()};
  }

  parseSuggestion(raw:unknown) {
    const parsed=suggestion.safeParse(raw);
    if(!parsed.success) throw bad();
    return parsed.data;
  }

  parseRedirectTarget(raw:unknown) { return placeSuggestionTarget.parse(raw); }
  prepareForConversation(raw:unknown,targetWords?:string) { return this.prepare(raw,true,targetWords); }

  discardConversation(owner:string,id:string) {
    const p=this.proposals.get(id);
    if(p?.conversation && p.owner===owner) this.proposals.delete(id);
  }
  differentConversationTargets(owner:string,first:string,second:string) {
    const from=this.proposals.get(first),to=this.proposals.get(second);
    if(!from?.conversation || !to?.conversation || from.owner!==owner || to.owner!==owner ||
        !from.guard() || !to.guard()) return false;
    const a=from.endpoint,b=to.endpoint;
    // A bare point has no source identity to distinguish it from the same
    // coordinates on the declined plan or saved place.
    if(b.kind==='point') return from.point!==to.point;
    if(a.kind==='place' && b.kind==='place') return a.entry!==b.entry;
    if(a.kind==='plan' && b.kind==='plan') return this.archives?.compareDesignatedPlans(owner,a.binding,b.binding)==='different';
    return true;
  }

  conversationCard(owner:string,id:string) {
    const p=this.proposals.get(id);
    if(p?.owner!==owner || !p.conversation || this.now()>=p.expiresAt || !p.guard()) return;
    return {id,revision:p.revision,label:p.label,description:p.description,detail:p.detail,kind:p.endpoint.kind,expiresAt:p.expiresAt};
  }
  private namedEntry(owner:string,entries:Entry[],words:string) {
    const matches=entries.filter(entry=>{
      const display=this.presentation(owner,entry,entries);
      return display && (sameDesignationWords(words,display.label) || sameDesignationWords(words,display.description));
    });
    return matches.length===1?matches[0]:undefined;
  }

  private namedPlanTarget(owner:string,binding:string,entries:Entry[],words:string) {
    const named=this.namedEntry(owner,entries,words)?.target.endpoint;
    return named?.kind==='plan' && this.archives?.compareDesignatedPlans(owner,binding,named.binding)==='same';
  }

  private async prepare(raw:unknown,conversation:boolean,targetWords?:string) {
    const {utterance_id,label,description,target}=this.parseSuggestion(raw);
    const q=this.question(utterance_id);
    if (!q) throw denied();
    const {owner}=q;
    const state=await this.store.state(owner);
    const unverified=()=>new ToolRejection('designation_part_unverified','Identify this target and its purpose in the current instruction.');
    const sourceRef=target.kind==='point'?pointText(target):target.kind==='plan'?target.plan_ref:target.place_ref;
    for(const [id,item] of this.proposals) {
      if(targetWords===undefined && item.conversation===conversation && item.owner===owner && item.utterance===utterance_id && item.label===label && item.description===description &&
          item.endpoint.kind===target.kind && item.sourceRef===sourceRef && item.revision===state.revision &&
          item.expiresAt>this.now() && item.guard()) {
        return {id,expiresAt:item.expiresAt};
      }
    }
    // An identical card carried through an unrelated forget can still be
    // reviewed. An older question cannot construct or change a suggestion.
    if(q.createdAt<=state.forgotAt) throw denied();
    let endpoint:PlaceTarget['endpoint'],detail:string,point:string;
    let sourceGuard=()=>true;
    if(target.kind==='plan'){
      const source=this.archives?.sealPlan(target.plan_ref);
      if(!source || source.owner!==owner || !source.guard()) throw denied();
      if(targetWords!==undefined && !this.namedPlanTarget(owner,source.binding,state.entries,targetWords) &&
          !sameDesignationWords(targetWords,pointText(source))) throw unverified();
      endpoint={kind:'plan',binding:source.binding}; point=pointText(source); detail=[source.requestedAt,point].filter(Boolean).join(' · '); sourceGuard=source.guard;
    }else if(target.kind==='place'){
      const h=this.handles.get(target.place_ref);
      if(!h || h.owner!==owner || !h.guard()) throw denied();
      const entries=state.entries.filter(e=>e.target.subject===h.subject && this.valid(owner,e,state.entries));
      if(entries.length!==1) throw denied();
      const display=this.presentation(owner,entries[0],state.entries);
      if (!display) throw denied();
      if(targetWords!==undefined && this.namedEntry(owner,state.entries,targetWords)?.id!==entries[0].id) throw unverified();
      endpoint={kind:'place',entry:entries[0].id};
      detail=[display.label,display.description,display.detail].join(' · '); point=display.point; sourceGuard=h.guard;
    }else{
      endpoint=target;point=pointText(target);detail=point;
      if(targetWords!==undefined && !sameDesignationWords(targetWords.replace(/\s*,\s*/gu,', '),point)) throw unverified();
    }
    const guard=()=>this.question(utterance_id,true)?.owner===owner && sourceGuard();
    if(!guard()) throw denied();
    const expiresAt=Math.min(q.createdAt+ttl,this.now()+ttl);
    if(expiresAt<=this.now()) throw denied();
    const proposal={conversation,owner,utterance:utterance_id,sourceRef,revision:state.revision,label,description,endpoint,detail,point,expiresAt,guard};
    for(const [id,item] of this.proposals) if(item.owner===owner && item.utterance===utterance_id && purposeKey(item.label)===purposeKey(label)) this.proposals.delete(id);
    return {id:remember(this.proposals,proposal,this.now(),24),expiresAt};
  }

  async settings(owner:string) {
    const state=await this.store.state(owner);
    const entries=state.entries.flatMap(e=>{
      const display=this.presentation(owner,e,state.entries);
      if (!display) {
        if (this.dependencyState(owner,e,state.entries)!=='unavailable') return [];
        // The paired owner may erase an inaccessible record without reopening its source.
        return [{id:e.id,version:e.version,label:e.target.endpoint.kind==='plan'?'':e.label,description:e.target.endpoint.kind==='plan'?'':e.description,detail:'',kind:e.target.endpoint.kind,confirmedAt:e.confirmedAt}];
      }
      return [{id:e.id,version:e.version,label:display.label,description:display.description,detail:display.detail,kind:e.target.endpoint.kind,confirmedAt:e.confirmedAt}];
    });
    const proposals=[];
    for(const [id,p] of this.proposals) {
      if(p.owner!==owner) continue;
      if(p.expiresAt<=this.now() || !p.guard()){this.proposals.delete(id);continue;}
      // A concurrent change can finish its store write before it advances the
      // independent cards. A settings refresh cannot discard those cards.
      if(p.revision!==state.revision || p.conversation) continue;
      proposals.push({id,label:p.label,description:p.description,kind:p.endpoint.kind,detail:p.detail,expiresAt:p.expiresAt});
    }
    return {protocol:1,revision:state.revision,entries,proposals};
  }

  async control(owner:string,raw:unknown,paired:()=>boolean,fromConversation:true):Promise<void>;
  async control(owner:string,raw:unknown,paired:()=>boolean,fromConversation?:false):Promise<Awaited<ReturnType<PlaceAssociations['settings']>>>;
  async control(owner:string,raw:unknown,paired:()=>boolean,fromConversation=false):Promise<void|Awaited<ReturnType<PlaceAssociations['settings']>>> {
    const c=command.parse(raw);
    if(c.action==='forget'){
      const before=await this.store.state(owner);
      const forgotten=before.entries.find(e=>e.id===c.id && e.version===c.version);
      if(before.revision!==c.revision || !forgotten) throw denied();
      const display=this.presentation(owner,forgotten,before.entries);
      const purpose=display && purposeKey(display.label);
      await this.change(owner,c.revision,{action:'forget',id:c.id,version:c.version},paired,
        p=>!!display && purposeKey(p.label)!==purpose && p.point!==display.point);
    }else{
      const p=this.proposals.get(c.proposal);
      if(!p || !!p.conversation!==fromConversation || p.owner!==owner || p.revision!==c.revision) throw denied();
      const allowed=()=>paired() && this.proposals.get(c.proposal)===p && this.now()<p.expiresAt && p.guard();
      if(!allowed()) throw denied();
      const entries=(await this.store.state(owner)).entries;
      const existing=c.action==='correct'?entries.find(e=>e.id===c.id):c.alongside?entries.find(e=>e.id===c.alongside):undefined;
      if(c.action==='correct' || c.alongside || c.version) if(!existing || existing.version!==c.version) throw denied();
      if(p.endpoint.kind==='place'){
        let next=entries.find(e=>p.endpoint.kind==='place' && e.id===p.endpoint.entry);
        const visited=new Set<string>();
        while(next){
          if(visited.has(next.id) || visited.size>=3 || (c.action==='correct' && next.id===c.id)) throw denied();
          visited.add(next.id);
          const t=next.target.endpoint;
          if(t.kind!=='place') break;
          next=entries.find(e=>e.id===t.entry);
        }
      }
      const target={subject:existing?.target.subject??randomUUID(),endpoint:p.endpoint};
      let name=c.label??p.label, detail=c.description??p.description;
      if (target.endpoint.kind==='plan') {
        const binding=this.archives?.withPlanLabel(owner,target.endpoint.binding,name,detail);
        if (!binding) throw denied();
        target.endpoint={kind:'plan',binding};
        // Even owner-entered descriptions of a dependent plan stay behind the mobility grant.
        name='Plan'; detail='';
      }
      const data={label:name,description:detail,target};
      const op=c.action==='correct'?{action:'correct' as const,id:c.id,version:c.version,...data}:{action:'save' as const,...data};
      const purposes=new Set([purposeKey(p.label),purposeKey(c.label??p.label)]);
      if(existing) {
        const previous=this.presentation(owner,existing,entries);
        if(previous) purposes.add(purposeKey(previous.label));
      }
      await this.change(owner,c.revision,op,allowed,other=>other!==p && !purposes.has(purposeKey(other.label)));
    }
    if(!fromConversation) return this.settings(owner);
  }

  // A fresh companion revision is required after every write. Preserve the card
  // ID only if its purpose and original source still support that confirmation.
  private async change(owner:string, previous:string, update:AssertionChange<PlaceTarget>,
    allowed:()=>boolean=()=>true, independent:(p:Proposal)=>boolean=()=>true) {
    const state=await this.store.change(owner,previous,update,allowed);
    for (const [id,p] of this.proposals) {
      if (p.owner!==owner || p.revision!==previous) continue;
      try {
        if (p.expiresAt>this.now() && independent(p) && p.guard()) {p.revision=state.revision;continue;}
      } catch { /* A closed source cannot certify that its card remains usable. */ }
      this.proposals.delete(id);
    }
    return state;
  }

  async maintain(){
    await this.store.maintain();
    for(const map of [this.proposals,this.handles,this.reads,this.entryRefs]) for(const [key,value] of map) if(value.expiresAt<=this.now()) map.delete(key);
    const owner=this.store.activeOwner();
    if(!owner) return;
    let state=await this.store.state(owner);
    // Remove retired source links only after confirmed withdrawal, expiry or deletion.
    // A temporarily locked archive may become readable again.
    for(let pass=0;pass<4;pass++){
      const dead=state.entries.find(e=>{
        const t=e.target.endpoint;
        return t.kind==='plan'?this.archives?.bindingStatus(owner,t.binding)==='retired':t.kind==='place' && !state.entries.some(x=>x.id===t.entry);
      });
      if(!dead) break;
      state=await this.change(owner,state.revision,{action:'retire',id:dead.id,version:dead.version});
    }
  }
  close(){this.entryRefs.clear();this.proposals.clear();this.handles.clear();this.reads.clear();this.store.close();}
}

export const placeTraversal:TraversalProvider<FactorSources>={
  version:1,
  roots:[{kind:'saved_place',field:'get_saved_places.matches[].place_ref',open({places},ref){
    const selected=places?.open(ref);
    if(!selected) return;
    return {kind:'saved_place',owner:selected.owner,identity:selected.subject,value:{paths:selected.paths,pointTag:selected.pointTag,partial:selected.partial},guard:selected.guard,
      receipts:{factor_read_ids:{get_saved_places:[selected.receipt]}}};
  }}],
  edges:[{from:'saved_place',relation:'designated_destination',to:'requested_point',follow(_sources,node){
    const {paths,pointTag,partial}=node.value as {paths:Path[];pointTag:Handle['pointTag'];partial:boolean};
    const points=new Map<string,Path[]>();
    for (const path of paths) {
      const key=JSON.stringify([path.point.latitude,path.point.longitude]);
      const existing=points.get(key);
      if (existing) existing.push(path);
      else points.set(key,[path]);
    }
    return {status:partial?'partial':'complete',nodes:[...points].map(([identity,support])=>{
      const archive=[...new Set(support.flatMap(p=>p.archiveId?[p.archiveId]:[]))];
      return {kind:'requested_point',identity,owner:node.owner,value:{...support[0].point,point_tag:pointTag(support[0].point)},
        guard:()=>node.guard() && support.every(p=>!p.planGuard || p.planGuard()),
        receipts:{...node.receipts,...(archive.length?{archive_read_ids:archive}:{})}};
    })};
  }}],
};
