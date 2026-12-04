import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {Bridge} from '../bridge.ts';
import {ChangeSignal} from '../changes.ts';
import {ToolRejection} from '../tool-response.ts';
import {composeDesignationOffer} from './designation-offer.ts';
import type {PlaceAssociations} from './place-associations.ts';

const uuid=z.uuid();
const words=z.string().trim().min(1).max(4000);
const common={operation:z.enum(['save','correct','alongside','forget']).default('save'), designation_ref:uuid.optional()};
const intent=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('offer'),text:words,answer_text:words.optional(),...common}).strict(),
  z.object({kind:z.literal('instruction'),text:words,purpose_words:words.optional(),target_words:words.optional(),...common}).strict(),
]);
const answer=z.object({proposal:uuid,utterance_id:uuid,reply:words,
  choice:z.enum(['accept','decline','fallback'])}).strict();
const rejected=()=>new ToolRejection('designation_changed','Continue the conversation using the current intent and available evidence.');
const conversationOnly={status:'conversation_only'} as const;

export const placeIntentSchema={type:'object',properties:{
  kind:{enum:['offer','instruction']},text:{type:'string',minLength:1,maxLength:4000},
  answer_text:{type:'string',maxLength:4000,description:'Optional declarative answer to deliver before this one confirmation question in the same reply. Use the returned complete offer verbatim with the appropriate responder.'},
  purpose_words:{type:'string',description:'Words identifying the purpose in a standalone instruction, when its display label is paraphrased.'},
  target_words:{type:'string',description:'Words identifying the chosen target in that instruction, when its display description is paraphrased.'},
  operation:{enum:['save','correct','alongside','forget']},designation_ref:{type:'string',format:'uuid'}},
  required:['kind','text'],additionalProperties:false};
export const placeAnswerTool={
  name:'resolve_place_reply',
  description:'Process the current paired reply to a specific place suggestion. Pass the original proposal, the new utterance_id and the whole unchanged reply. Interpret the meaning in this conversation: accept only when the person chose that designation, decline when they declined or changed the subject. When they want the change but conversation cannot safely finish it, fallback offers the identified owner a single prefilled action. Do not show confirmation for a one-time choice or a refusal. Continue the conversation when saving is unavailable.',
  inputSchema:{type:'object',properties:{proposal:{type:'string',format:'uuid'},utterance_id:{type:'string',format:'uuid'},
    reply:{type:'string',minLength:1,maxLength:4000},choice:{enum:['accept','decline','fallback']}},
    required:['proposal','utterance_id','reply','choice'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
};

type Display={label:string;description:string;detail:string};
type Prepared={id:string;owner:string;origin:string;offer:string;expiresAt:number;action:'save'|'correct'|'alongside'|'forget';
  previous? : Display & {id:string;version:string;revision:string;kind:string;current:()=>boolean};fallback?:()=>boolean};
type Result={status:string;proposal?:string;offer?:string};
type TurnBridge=Pick<Bridge,'authenticatedDesignationTurn'|'claimDesignationDraft'|'answersDesignationOffer'|'matchesDesignationReply'|'currentDesignationQuestion'>;

export class PlaceConversation {
  readonly changes=new ChangeSignal();
  private readonly offers=new Map<string,Prepared>();
  private readonly turns=new Map<string,{signature:string;expiresAt:number;result:Promise<Result>}>();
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
    const result=work();
    this.turns.set(id,{signature,expiresAt,result});
    this.expire();
    return result;
  }

  async propose(raw:unknown) {
    const envelope=z.object({utterance_id:uuid.optional(),intent:intent.optional()}).passthrough().parse(raw);
    const {intent:requested,...fields}=envelope;
    if(!envelope.utterance_id) return conversationOnly;
    if(!requested) return this.places.propose(fields); // Compatible paired companion management.
    const origin=envelope.utterance_id, turn=this.bridge.authenticatedDesignationTurn(origin,true);
    if(!turn || !this.bridge.currentDesignationQuestion(origin)) return conversationOnly;
    if(requested.kind==='instruction' && this.bridge.answersDesignationOffer(origin)) throw rejected();
    const displayed=requested.kind==='offer'?composeDesignationOffer(requested.text,requested.answer_text):requested.text;
    if(displayed===undefined) return conversationOnly;
    const expiresAt=turn.createdAt+300_000;
    const current=()=>this.bridge.authenticatedDesignationTurn(origin,requested.kind==='instruction')?.owner===turn.owner && this.now()<expiresAt;
    const draft={fields:requested.operation==='forget'?{utterance_id:origin}:this.places.parseSuggestion(fields),intent:requested};
    return this.once(origin,draft,expiresAt,async()=>{
      if ((requested.operation==='save')===!!requested.designation_ref) throw rejected();
      const previous=requested.designation_ref ? await this.places.selectedDesignation(turn.owner,requested.designation_ref) : undefined;
      if(requested.designation_ref && !previous) throw rejected();
      if(requested.kind==='instruction'){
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
      if(!this.bridge.claimDesignationDraft(origin,'place',draft,requested.kind==='offer'?displayed:undefined)) throw rejected();
      const card=requested.operation==='forget'?{id:randomUUID(),expiresAt}:await this.places.prepareForConversation(fields);
      if(!current() || previous && !previous.current()) throw rejected();
      const p:Prepared={id:card.id,owner:turn.owner,origin,offer:displayed,expiresAt:card.expiresAt,
        action:requested.operation,previous};
      this.offers.set(p.id,p);
      this.expire();
      if(requested.kind==='instruction') return this.commit(p,current);
      return {status:'ask_in_conversation',offer:p.offer,proposal:p.id};
    });
  }

  async resolve(raw:unknown) {
    const r=answer.parse(raw), turn=this.bridge.authenticatedDesignationTurn(r.utterance_id,true);
    if(!turn || turn.text!==r.reply || !this.bridge.currentDesignationQuestion(r.utterance_id)) return conversationOnly;
    return this.once(r.utterance_id,r,turn.createdAt+300_000,async()=>{
      const p=this.offers.get(r.proposal);
      if(!p || p.owner!==turn.owner || p.origin===r.utterance_id || p.expiresAt<=this.now()) return conversationOnly;
      const current=()=>this.bridge.matchesDesignationReply({owner:p.owner,questionId:p.origin,offer:p.offer,answerId:r.utterance_id,answerText:r.reply});
      if(r.choice==='decline'){
        if(current()) this.discard(p);
        return conversationOnly;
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
      await this.places.control(p.owner,{action:'forget',id:p.previous.id,version:p.previous.version,revision:card.revision},current);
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
    const items=[...this.offers.values()].filter(p=>p.owner===owner && p.fallback?.() && p.expiresAt>this.now() &&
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
