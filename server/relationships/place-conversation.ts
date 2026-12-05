import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Bridge} from '../bridge.ts';
import {ChangeSignal} from '../changes.ts';
import {ToolRejection} from '../tool-response.ts';
import {designationPart,sameDesignationWords} from './designation-parts.ts';
import {composeDesignationOffer,hasDesignationRedirectEvidence} from './designation-offer.ts';
import type {PlaceAssociations} from './place-associations.ts';

const uuid=z.uuid();
const words=z.string().trim().min(1).max(4000);
const common={operation:z.enum(['save','correct','alongside','forget']).default('save'), designation_ref:uuid.optional()};
const intent=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('offer'),text:words,answer_text:words.optional(),...common}).strict(),
  z.object({kind:z.literal('instruction'),text:words,purpose_words:words.optional(),target_words:words.optional(),instruction_words:words.optional(),...common}).strict(),
]);
const response={proposal:uuid,utterance_id:uuid,reply:words};
const replacement=z.object({target:z.unknown(),target_words:words,instruction_words:words}).strict();
const answer=z.discriminatedUnion('choice',[
  z.object({...response,choice:z.enum(['accept','decline','fallback'])}).strict(),
  z.object({...response,choice:z.literal('redirect'),replacement}).strict(),
]);
const rejected=()=>new ToolRejection('designation_changed','Continue the conversation using the current intent and available evidence.');
const conversationOnly={status:'conversation_only'} as const;

export const placeIntentSchema={type:'object',properties:{
  kind:{enum:['offer','instruction']},text:{type:'string',minLength:1,maxLength:4000},
  answer_text:{type:'string',maxLength:4000,description:'Optional declarative answer to deliver before this one confirmation question in the same reply. Use the returned complete offer verbatim with the appropriate responder.'},
  purpose_words:{type:'string',description:'Words identifying the purpose in a standalone instruction, when its display label is paraphrased.'},
  instruction_words:{type:'string',description:'Verbatim words instructing a distinct ongoing change after a suggestion.'},
  target_words:{type:'string',description:'Words identifying the chosen target in that instruction, when its display description is paraphrased.'},
  operation:{enum:['save','correct','alongside','forget']},designation_ref:{type:'string',format:'uuid'}},
  required:['kind','text'],additionalProperties:false};
export const placeAnswerTool={
  name:'resolve_place_reply',
  description:'Process the current paired reply to a specific place suggestion. Pass the original proposal, the new utterance_id and the whole unchanged reply. Interpret the meaning in this conversation: accept only when the person chose that designation, decline when they declined, changed the subject or chose something only for today. If they explicitly direct a different target for this purpose going forward, use redirect, even if you already declined the original offer on this same reply. Pass the replacement point or source reference plus distinct verbatim target_words and instruction_words. Never redirect from an assent, a one-time preference or an inferred habit. When they want the change but conversation cannot safely finish it, fallback offers the identified owner a single prefilled action. Do not show confirmation for a one-time choice or a refusal. Continue the conversation when saving is unavailable.',
  inputSchema:{type:'object',properties:{proposal:{type:'string',format:'uuid'},utterance_id:{type:'string',format:'uuid'},
    reply:{type:'string',minLength:1,maxLength:4000},choice:{enum:['accept','decline','fallback','redirect']},
    replacement:{type:'object',properties:{target:{type:'object',description:'The newly designated point (kind, latitude, longitude), plan (kind, plan_ref), or saved place (kind, place_ref).'},
      target_words:{type:'string'},instruction_words:{type:'string'}},required:['target','target_words','instruction_words'],additionalProperties:false}},
    required:['proposal','utterance_id','reply','choice'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
};

type Display={label:string;description:string;detail:string};
type Prepared={id:string;owner:string;origin:string;offer:string;expiresAt:number;declinedBy?:string;action:'save'|'correct'|'alongside'|'forget';
  previous? : Display & {id:string;version:string;revision:string;kind:string;current:()=>boolean};fallback?:()=>boolean};
type Result={status:string;proposal?:string;offer?:string};
type TurnBridge=Pick<Bridge,'authenticatedDesignationTurn'|'applyDesignationPart'|'recordDesignationApplied'|'designationConflict'|'claimDesignationDraft'|'releaseDesignationDraft'|'answersDesignationOffer'|'matchesDesignationReply'|'currentDesignationQuestion'>;

export class PlaceConversation {
  readonly changes=new ChangeSignal();
  private readonly offers=new Map<string,Prepared>();
  private readonly turns=new Map<string,{signature:string;expiresAt:number;result:Promise<Result>;redirect?:{proposal:string;label:string}}>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly bridge:TurnBridge;
  private readonly places:PlaceAssociations;
  private readonly now:()=>number;
  constructor(places:PlaceAssociations,bridge:TurnBridge,now=Date.now){this.places=places;this.bridge=bridge;this.now=now;}

  private expire() {
    clearTimeout(this.timer);
    const now=this.now();
    let next=Infinity, removed=false;
    for(const [id,turn] of this.turns){
      if(turn.expiresAt<=now) this.turns.delete(id);
      else next=Math.min(next,turn.expiresAt);
    }
    for(const [id,p] of this.offers){
      if(p.expiresAt<=now){
        this.offers.delete(id);
        this.places.discardConversation(p.owner,id);
        removed ||= !!p.fallback;
      }else next=Math.min(next,p.expiresAt);
    }
    if(Number.isFinite(next)){
      this.timer=setTimeout(()=>this.expire(),Math.max(1,next-now));
      this.timer.unref();
    }
    if(removed) this.changes.emit();
  }

  close(){
    clearTimeout(this.timer);
    for(const p of this.offers.values()) this.places.discardConversation(p.owner,p.id);
    this.offers.clear(); this.turns.clear();
  }

  private once(id:string,request:unknown,expiresAt:number,work:()=>Promise<Result>) {
    this.expire();
    const signature=createHash('sha256').update(JSON.stringify(request)).digest('hex');
    const previous=this.turns.get(id);
    if(previous){
      if(previous.signature!==signature) throw rejected();
      return previous.result;
    }
    if(this.turns.size>=128) throw rejected();
    const forgetFailed=()=>{if(this.turns.get(id)?.result===result) this.turns.delete(id);};
    const result:Promise<Result>=work().then(value=>{
      if(value.status==='conversation_only') forgetFailed();
      return value;
    },error=>{forgetFailed();throw error;});
    this.turns.set(id,{signature,expiresAt,result});
    this.expire();
    return result;
  }

  private async withDraft(id:string,draft:unknown,offer:string|undefined,work:()=>Promise<Result>) {
    if(!this.bridge.claimDesignationDraft(id,'place',draft,offer)) throw rejected();
    try {
      const result=await work();
      if(result.status==='conversation_only') this.bridge.releaseDesignationDraft(id,'place',draft,offer);
      return result;
    } catch(error) {
      this.bridge.releaseDesignationDraft(id,'place',draft,offer);
      throw error;
    }
  }

  async propose(raw:unknown) {
    const envelope=z.object({utterance_id:uuid.optional(),intent:intent.optional(),instruction_part:designationPart.optional()}).passthrough().parse(raw);
    const {intent:requested,instruction_part:part,...fields}=envelope;
    if(!envelope.utterance_id) return conversationOnly;
    if(part && (requested?.kind!=='instruction' || requested.text!==this.bridge.authenticatedDesignationTurn(envelope.utterance_id,true)?.text)) throw rejected();
    if(!requested) return this.places.propose(fields); // Compatible paired companion management.
    const origin=envelope.utterance_id, turn=this.bridge.authenticatedDesignationTurn(origin,true);
    if(!turn || !this.bridge.currentDesignationQuestion(origin)) return conversationOnly;
    const displayed=requested.kind==='offer'?composeDesignationOffer(requested.text,requested.answer_text):requested.text;
    if(displayed===undefined) return conversationOnly;
    const expiresAt=turn.createdAt+300_000;
    const current=()=>this.bridge.authenticatedDesignationTurn(origin,requested.kind==='instruction')?.owner===turn.owner && this.now()<expiresAt;
    if(!part && requested.kind==='instruction') {
      const answering=[...this.offers.values()].find(p=>p.owner===turn.owner && this.bridge.matchesDesignationReply({
        owner:p.owner,questionId:p.origin,offer:p.offer,answerId:origin,answerText:turn.text}));
      const resolved=this.turns.get('resolve:'+origin);
      if(!answering && !resolved && this.bridge.answersDesignationOffer(origin)) throw rejected();
      if(answering || resolved) {
        const targetWords=requested.target_words??(requested.operation==='forget'?requested.purpose_words:undefined);
        if(requested.text!==turn.text || !targetWords || !requested.instruction_words ||
            !hasDesignationRedirectEvidence(turn.text,targetWords,requested.instruction_words)) return conversationOnly;
        const proposal=answering?.id??resolved?.redirect?.proposal;
        if(proposal && requested.operation==='save' && !requested.designation_ref) {
          const label=answering?this.card(answering)?.label:resolved?.redirect?.label;
          if(!label || (fields.label!==undefined && fields.label!==label)) return conversationOnly;
          return this.resolve({proposal,utterance_id:origin,reply:turn.text,choice:'redirect',
            replacement:{target:fields.target,target_words:targetWords,instruction_words:requested.instruction_words}});
        }
      }
    }
    const draft={fields:requested.operation==='forget'?{utterance_id:origin}:this.places.parseSuggestion(fields),intent:requested};
    const apply=async()=>{
      if ((requested.operation==='save')===!!requested.designation_ref) throw rejected();
      const previous=requested.designation_ref ? await this.places.selectedDesignation(turn.owner,requested.designation_ref) : undefined;
      if(requested.designation_ref && !previous) throw rejected();
      if(part){
        const purpose=previous?.label??('label' in draft.fields?draft.fields.label:undefined);
        if(!purpose || !sameDesignationWords(part.purpose_words,purpose) ||
            (requested.operation==='forget' && (!previous || !sameDesignationWords(part.target_words,previous.description)))) {
          throw new ToolRejection('designation_part_unverified','Identify the saved purpose and target in this part of the instruction.');
        }
      } else if(requested.kind==='instruction'){
        // A standalone instruction names what the person chose. A contextual
        // assent must answer its original offer instead of creating a new one.
        if(requested.text!==turn.text) return conversationOnly;
        if(requested.operation==='forget'){
          if(!previous || !turn.text.includes(requested.purpose_words??previous.label)) return conversationOnly;
        }else{
          const {label,description}=z.object({label:words,description:words}).parse(fields);
          const purpose=requested.purpose_words??label, target=requested.target_words??description;
          if(purpose===target || !turn.text.includes(purpose) || !turn.text.includes(target)) return conversationOnly;
        }
      }
      const grounded=part && 'description' in draft.fields ? {...draft.fields,label:part.purpose_words,
        description:part.clause.includes(draft.fields.description)?draft.fields.description:part.target_words} : fields;
      const card=requested.operation==='forget'?{id:randomUUID(),expiresAt}:await this.places.prepareForConversation(grounded,part?.target_words);
      if(!current() || previous && !previous.current()) throw rejected();
      const p:Prepared={id:card.id,owner:turn.owner,origin,offer:displayed,expiresAt:card.expiresAt,
        action:requested.operation,previous};
      this.offers.set(p.id,p);
      this.expire();
      if(requested.kind==='instruction') return this.commit(p,current);
      return {status:'ask_in_conversation',offer:p.offer,proposal:p.id};
    };
    if(part) return this.bridge.applyDesignationPart(origin,'place',part,draft,apply);
    try {
      return await this.once('propose:'+origin,draft,expiresAt,async()=>{
        const result=await this.withDraft(origin,draft,requested.kind==='offer'?displayed:undefined,apply);
        if(requested.kind==='instruction' && ['saved','forgotten'].includes(result.status)) {
          const purpose='label' in draft.fields?draft.fields.label:requested.purpose_words;
          if(purpose) this.bridge.recordDesignationApplied(origin,'place',{purpose,target:'description' in draft.fields?draft.fields.description:undefined},draft);
        }
        return result;
      });
    } catch(error) {
      if(requested.kind==='instruction' && error instanceof ToolRejection) {
        const clarification=this.bridge.designationConflict(origin);
        if(clarification) return clarification;
      }
      throw error;
    }
  }

  async resolve(raw:unknown) {
    const r=answer.parse(raw), turn=this.bridge.authenticatedDesignationTurn(r.utterance_id,true);
    if(!turn || turn.text!==r.reply || !this.bridge.currentDesignationQuestion(r.utterance_id)) return conversationOnly;
    const matching=()=>{
      const p=this.offers.get(r.proposal);
      if(!p || p.owner!==turn.owner || p.origin===r.utterance_id || p.expiresAt<=this.now()) return;
      return this.bridge.matchesDesignationReply({owner:p.owner,questionId:p.origin,offer:p.offer,answerId:r.utterance_id,answerText:r.reply})?p:undefined;
    };
    if(r.choice==='decline'){
      const p=matching();
      if(p){p.declinedBy=r.utterance_id; p.fallback=undefined; this.changes.emit();}
      return conversationOnly;
    }
    if(r.choice!=='redirect' && this.offers.get(r.proposal)?.declinedBy) return conversationOnly;
    const redirectTarget=r.choice==='redirect'?this.places.parseRedirectTarget(r.replacement.target):undefined;
    const request=r.choice==='redirect'?{...r,replacement:{...r.replacement,target:redirectTarget}}:r;
    return this.once('resolve:'+r.utterance_id,request,turn.createdAt+300_000,async()=>{
      const p=matching();
      if(!p || (p.declinedBy && (r.choice!=='redirect' || p.declinedBy!==r.utterance_id))) return conversationOnly;
      const current=()=>matching()===p && (!p.declinedBy || (r.choice==='redirect' && p.declinedBy===r.utterance_id));
      if(r.choice==='redirect'){
        if(p.action==='forget' || !hasDesignationRedirectEvidence(r.reply,r.replacement.target_words,r.replacement.instruction_words)) return conversationOnly;
        const original=this.card(p);
        if(!original) throw rejected();
        return this.withDraft(r.utterance_id,request,undefined,async()=>{
          const fresh=await this.places.prepareForConversation({utterance_id:r.utterance_id,label:original.label,description:r.replacement.target_words,target:redirectTarget});
          const allowed=()=>current() && this.card(p)?.revision===original.revision;
          const changed:Prepared={...p,id:fresh.id,origin:r.utterance_id,expiresAt:Math.min(p.expiresAt,fresh.expiresAt),fallback:undefined,declinedBy:undefined};
          this.offers.set(changed.id,changed);
          try {
            if(!this.places.differentConversationTargets(p.owner,p.id,changed.id)) throw rejected();
            const resolved=this.turns.get('resolve:'+r.utterance_id);
            if(!resolved) throw rejected();
            resolved.redirect={proposal:p.id,label:original.label};
            const value=await this.commit(changed,allowed);
            this.discard(p);
            return value;
          } catch(error) {this.discard(changed); throw error;}
        });
      }
      if(r.choice==='accept') return current()?this.commit(p,current):conversationOnly;
      // Even a fallback must relate to the same live exchange. It can resolve
      // an unclear answer, but it cannot assign a host-only chat to a household.
      if(!current()) return conversationOnly;
      p.fallback=current;
      this.changes.emit();
      return {status:'awaiting_owner_choice'};
    });
  }

  private discard(p:Prepared) {
    this.offers.delete(p.id);
    this.places.discardConversation(p.owner,p.id);
    this.changes.emit();
  }

  private card(p:Prepared) {
    if(p.action==='forget' && p.previous){
      const {label,description,detail,kind,revision}=p.previous;
      return {id:p.id,expiresAt:p.expiresAt,revision,label,description,detail,kind};
    }
    return this.places.conversationCard(p.owner,p.id);
  }

  private async commit(p:Prepared,allowed:()=>boolean):Promise<Result> {
    const current=()=>this.offers.get(p.id)===p && this.now()<p.expiresAt && allowed() && (!p.previous || p.previous.current());
    if(!current()) throw rejected();
    const card=this.card(p);
    if(!card) throw rejected();
    if(p.action==='forget' && p.previous){
      await this.places.control(p.owner,{action:'forget',id:p.previous.id,version:p.previous.version,revision:card.revision},current,true);
      this.discard(p);
      return {status:'forgotten'};
    }
    const target=p.previous, command=target ? p.action==='correct'
      ? {action:'correct',id:target.id,version:target.version} : {action:'save',alongside:target.id,version:target.version} : {action:'save'};
    await this.places.control(p.owner,{...command,proposal:p.id,revision:card.revision},current,true);
    this.discard(p);
    return {status:'saved'};
  }

  fallback(owner:string) {
    const items=[...this.offers.values()].filter(p=>p.owner===owner && !p.declinedBy && p.fallback?.() && p.expiresAt>this.now() &&
      (!p.previous || p.previous.current()) && this.card(p));
    if(items.length!==1) return;
    const p=items[0],card=this.card(p)!;
    const old=p.previous;
    return {...card,action:p.action,...(old?{previous:{label:old.label,description:old.description,detail:old.detail}}:{})};
  }

  async choose(owner:string,raw:unknown,paired:()=>boolean){
    const c=z.object({action:z.enum(['approve','dismiss']),revision:uuid,proposal:uuid}).strict().parse(raw);
    const card=this.fallback(owner), p=this.offers.get(c.proposal);
    if(!paired() || !p || card?.id!==p.id || card.revision!==c.revision) throw rejected();
    if(c.action==='dismiss') this.discard(p);
    else await this.commit(p,()=>paired() && !!p.fallback?.());
    return {status:'handled'};
  }
}
