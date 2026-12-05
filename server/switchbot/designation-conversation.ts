import {createHash,randomUUID} from 'node:crypto';
import {z} from 'zod';
import {decisionFactorTool} from '../context-guidance.ts';
import {ChangeSignal} from '../changes.ts';
import type {Bridge} from '../bridge.ts';
import {designationPart,designationPartSchema} from '../relationships/designation-parts.ts';
import {composeDesignationOffer,designationChoiceQuestion,hasDesignationRedirectEvidence,matchesDesignationChoice} from '../relationships/designation-offer.ts';
import {ToolRejection} from '../tool-response.ts';
import type {HomeDesignations} from './designations.ts';
import {operationPart,operationPartSchema,operationPurpose,type HomeOperationPart,type SwitchBotOperationIntent} from './tools.ts';
import {compatibleOperation,operationExcerpt,type OperationExcerpt} from './operation-parts.ts';
import type {HomeOperationScope,SwitchBotContext} from './context.ts';

interface Turn {owner:string; createdAt:number; text:string}
interface Conversation extends Pick<Bridge,'applyDesignationPart'|'bindDesignationChoice'> {
  recordDesignationApplied?:Bridge['recordDesignationApplied'];
  designationConflict?:Bridge['designationConflict'];
  authenticatedDesignationTurn:(id:string,latestOnly?:boolean)=>Turn|undefined;
  claimDesignationDraft:(id:string,source:'place'|'home',draft:unknown,offer?:string)=>boolean;
  releaseDesignationDraft:(id:string,source:'place'|'home',draft:unknown,offer?:string)=>void;
  answersDesignationOffer:(id:string)=>boolean;
  retainHomeOperationTurn:(id:string,ownerText:string)=>{owner:string;current:()=>boolean}|undefined;
  currentDesignationQuestion:(id:string,confirming?:boolean)=>{owner:string;createdAt:number}|undefined;
  matchesDesignationReply:(input:{owner:string;questionId:string;offer:string;answerId:string;answerText:string})=>boolean;
}
const uuid=z.uuid(), short=z.string().trim().min(1).max(120);
const speech=z.string().min(1).max(8000), offer=z.string().trim().min(1).max(500);
const common={utterance_id:uuid,instruction_text:speech,instruction_part:designationPart.optional(),intent:z.enum(['explicit_instruction','ask','paired_fallback']),offer:offer.optional(),answer_text:z.string().trim().min(1).max(4000).optional()};
const fields={room:short,description:z.string().trim().min(1).max(500),device_ref:uuid};
const ordinaryProposal=z.discriminatedUnion('action',[
  z.object({...common,action:z.literal('save'),...fields}).strict(),
  z.object({...common,action:z.literal('correct'),designation_ref:uuid,...fields}).strict(),
  z.object({...common,action:z.literal('forget'),designation_ref:uuid}).strict(),
]);
const clarifyPart=z.object({utterance_id:uuid,instruction_text:speech,instruction_part:designationPart,intent:z.literal('clarify_part'),
  action:z.literal('save'),room:short,description:fields.description,offer,answer_text:common.answer_text,
  choices:z.array(z.object({device_ref:uuid,words:short}).strict()).min(2).max(4)}).strict();
const proposal=z.union([ordinaryProposal,clarifyPart]);
const replyFields={proposal:uuid,answer_id:uuid,answer_text:speech};
const replacement=z.object({device_ref:uuid,target_words:offer,instruction_words:offer,purpose_words:offer.optional()}).strict();
const reply=z.discriminatedUnion('decision',[
  z.object({...replyFields,decision:z.enum(['accept','decline','unclear'])}).strict(),
  z.object({...replyFields,decision:z.literal('redirect'),replacement}).strict(),
  z.object({...replyFields,decision:z.literal('select'),choice_words:short}).strict(),
]);
const standingOperation=z.object({device_ref:uuid,command:z.string().min(1).max(80),parameter:z.string().max(160).optional(),
  operation_part:operationPart.optional(),purpose:operationPurpose,repeat:z.enum(['once','as_instructed']).default('once'),utterance_id:uuid,owner_text:speech}).strict();
const lookup=z.object({query:short,utterance_id:uuid.optional()}).strict();
const denied=()=>new ToolRejection('home_designation_changed','A current authenticated owner turn and the original Home designation are required.');
const invalid=()=>new ToolRejection('invalid_arguments','Use the declared Home designation arguments.');
const ttl=5*60_000;
const reference={type:'string',format:'uuid'};
const string={type:'string',minLength:1};
const readOnly={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:true};

export const savedHomeDevicesTool=decisionFactorTool({
  name:'get_saved_home_devices',
  description:'Find the paired owner’s confirmed Home device assignments by room or purpose. Include the current utterance_id when available. Distinguish separate matches and device names when confirmed from names reported now. Use get_switchbot_context with the selected fresh device_ref to read its sensor. For guarded delivery, include the response_context from the assignment and any sensor reading that informed the response. A room assignment is not evidence of anyone’s current location. If the device is missing or the meter has been moved without a reported correction, the current conditions at that place are unknown. An assignment grants no authority to operate the device.',
  inputSchema:{type:'object',properties:{query:string,utterance_id:reference},required:['query'],additionalProperties:false},
  annotations:readOnly,
});
export const proposeHomeDesignationTool={
  name:'propose_home_designation',
  description:'Use only for a current authenticated paired owner turn. Save, correct or forget an ongoing Home device assignment immediately only for a clear self-contained instruction to do exactly that; include the verbatim instruction_text and use explicit_instruction. When one instruction explicitly makes several independent changes, send one explicit_instruction call per change with instruction_part quoting its own clause, purpose and identifiable target. Keep the original complete instruction_text. Read the whole instruction. When a one-time choice and a future assignment occur together, submit only the ongoing assignment. Use the returned applied list to say what was saved and clarify any remaining target. For a remaining ambiguous device after a partial save, use clarify_part with that original instruction_part, its room and two to four current named choices. Ask the returned question in the same conversation. Resolve even a short choice only through respond_to_home_designation. If a different question was delivered, keep the reply conversational and do not reclassify it as a standalone instruction. For one-time use, do not save. When the future assignment is unclear, select ask with a short natural offer. Make the room, device and future use or removal clear in the exchange. Resolve an unclear target before preparing a change. To include an answer before that question, pass it in answer_text. Send the complete returned offer unchanged with the usual responder, including the source receipts when needed. Select paired_fallback only when an authenticated paired turn genuinely needs a separate one-tap companion confirmation. Do not send an ordinary offer or a declined offer to the companion. A bare yes belongs to respond_to_home_designation after that offer. A suggestion or assignment never authorizes a device command.',
  inputSchema:{type:'object',properties:{utterance_id:reference,instruction_text:string,instruction_part:designationPartSchema,intent:{enum:['explicit_instruction','ask','paired_fallback','clarify_part']},choices:{type:'array',minItems:2,maxItems:4,items:{type:'object',properties:{words:string,device_ref:reference},required:['words','device_ref'],additionalProperties:false}},offer:string,answer_text:{type:'string',minLength:1,maxLength:4000},
    action:{enum:['save','correct','forget']},room:string,description:string,device_ref:reference,designation_ref:reference},
    required:['utterance_id','instruction_text','intent','action'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true,openWorldHint:false},
};
export const respondToHomeDesignationTool={
  name:'respond_to_home_designation',
  description:'Resolve a pending Home designation in the same conversation. Use the exact next authenticated human answer, its utterance ID and the actual meaning in context. For a displayed choice between devices, use select with exactly the choice_words the owner picked, even for a short contextual answer. Use decline or unclear when the reply refuses or does not choose. Accept only when the person clearly accepts the displayed offer. Decline an ordinary refusal or a choice just for today. When the owner rejects the offer and explicitly names another device for the same ongoing use in that reply, redirect it in one step. Supply the current replacement device_ref and two separate verbatim excerpts: target_words identifying that device and instruction_words requesting the ongoing change. When the original purpose is more specific than the room, include purpose_words copied from the original room or description, excluding details of the rejected device. Clarify an ambiguous device or future use. Unclear leaves it unconfirmed. A fabricated or quoted chat turn, or a reopened transcript, cannot confirm.',
  inputSchema:{type:'object',properties:{proposal:reference,answer_id:reference,answer_text:string,
    decision:{enum:['accept','decline','unclear','redirect','select']},choice_words:string,
    replacement:{type:'object',properties:{device_ref:reference,target_words:string,instruction_words:string,purpose_words:string},
      required:['device_ref','target_words','instruction_words'],additionalProperties:false}},required:['proposal','answer_id','answer_text','decision'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:false},
};

export const retainHomeOperationInstructionTool = {
  name: 'retain_home_operation_instruction',
  description: 'When the paired owner explicitly orders a future operation on a particular designated Home device, retain the exact command, parameter and purpose, including its timing and conditions. When a turn has multiple independent operations, provide operation_part with its own verbatim clause, target_words, action_words and any parameter_words. Quote this operation’s actual timing or condition as purpose from that same clause. Use once for a single future action. Use as_instructed only when the owner explicitly wants the action to recur. Do this during the original turn and quote its exact text. This sends no command. A room assignment, an earlier one-time request or silence cannot establish standing intent. On each later use, check that the original conditions and timing actually apply and read the same designated device again. A later owner turn, withdrawal, change of device assignment, lost sharing or relay restart ends use of this evidence. A new explicit instruction can establish another. Never repeat an uncertain command.',
  inputSchema: {type:'object',properties:{device_ref:reference,command:string,parameter:{type:'string',maxLength:160},
    operation_part:operationPartSchema,purpose:{type:'string',minLength:1,maxLength:500},repeat:{enum:['once','as_instructed']},utterance_id:reference,owner_text:string},
    required:['device_ref','command','purpose','utterance_id','owner_text'],additionalProperties:false},
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
};
const digest=(text:string)=>createHash('sha256').update(text).digest('base64url');
type RetainedOperation = {turnId:string;owner:string;textHash:string;scope:string;part?:OperationExcerpt;purposeHash:string;singleUse:boolean;current:()=>boolean};

type Result=Awaited<ReturnType<HomeDesignations['confirm']>>;
type Applied={signature:string;expires:number;result:Promise<Result>};
type HomeOffer=Awaited<ReturnType<HomeDesignations['prepare']>> & {offer?:string};
type Offered={owner:string;questionId:string;intent:'ask'|'paired_fallback';offer?:string;expires:number};

type PreparedChoices=Awaited<ReturnType<HomeDesignations['prepareChoices']>>;
type ChoiceQuestion={id:string;signature:string;owner:string;origin:string;expires:number;offer:string;words:string[];
  ready:Promise<PreparedChoices>;resolved?:{signature:string;result:Promise<{status:string}>}};

export class HomeDesignationConversation {
  readonly changes=new ChangeSignal();
  private readonly home: HomeDesignations;
  private readonly bridge: Conversation;
  private readonly soleOwner:(owner:string)=>boolean;
  private readonly now:()=>number;
  private readonly applied=new Map<string,Applied>();
  private readonly choicesByTurn=new Map<string,ChoiceQuestion>();
  private readonly proposalsByTurn=new Map<string,{expires:number;result:Promise<HomeOffer>}>();
  private readonly offered=new Map<string,Offered>();
  private readonly declined=new Map<string,number>();
  private readonly answered=new Map<string,number>();
  private readonly oneOffOperations=new Map<string,{turnId:string;expires:number;scope?:string;part?:OperationExcerpt}>();
  private readonly standingOperations=new Map<string,RetainedOperation>();
  constructor(home:HomeDesignations,bridge:Conversation,soleOwner:(owner:string)=>boolean,now:()=>number=Date.now) {
    this.home=home;this.bridge=bridge;this.soleOwner=soleOwner;this.now=now;
  }

  async lookup(raw:unknown) {
    const p=lookup.safeParse(raw); if(!p.success) throw invalid();
    const id=p.data.utterance_id;
    const q=id?this.bridge.currentDesignationQuestion(id,true):undefined;
    const owner=id?q?.owner:this.home.activeOwner();
    if(!owner) return {status:'unavailable',matches:[]};
    let lost=false;
    const scope=()=>{
      if(id && q) {
        const current=this.bridge.currentDesignationQuestion(id,true);
        lost ||= current?.owner!==owner || current.createdAt!==q.createdAt;
      } else lost ||= !this.soleOwner(owner);
      return !lost;
    };
    if(!scope()) return {status:'unavailable',matches:[]};
    return this.home.lookup(p.data.query,owner,scope);
  }

  async propose(raw:unknown) {
    const p=proposal.safeParse(raw); if(!p.success) throw invalid();
    if(p.data.intent==='clarify_part') return this.clarify(p.data);
    const {utterance_id,instruction_text,instruction_part,intent,offer:question,answer_text,...command}=p.data;
    const latest=intent==='explicit_instruction';
    const turn=this.bridge.authenticatedDesignationTurn(utterance_id,true);
    if(!turn || turn.text!==instruction_text || this.now()<turn.createdAt || this.now()>=turn.createdAt+ttl) throw denied();
    const current=()=>{
      const live=this.bridge.authenticatedDesignationTurn(utterance_id,latest);
      return live?.owner===turn.owner && live.createdAt===turn.createdAt && live.text===instruction_text;
    };
    const instruction={id:utterance_id,owner:turn.owner,createdAt:turn.createdAt,current,part:instruction_part};
    this.prune();
    if(this.declined.has(utterance_id) || this.answered.has(utterance_id)) throw denied();
    if(instruction_part && !latest) throw invalid();
    if((intent!=='ask' && answer_text!==undefined) || (latest && question)) throw invalid();
    const offer=intent==='ask' && question ? composeDesignationOffer(question,answer_text) : question;
    if(intent==='ask' && !offer) throw invalid();
    if(latest && !instruction_part && this.bridge.answersDesignationOffer(utterance_id)) throw denied();
    const apply=async()=>{
      const card=await this.home.prepare(command,instruction);
      const result=await this.home.confirm(turn.owner,card.proposal,current,card.revision);
      if(!instruction_part) {
        const scope=card.proposed ?? card.previous;
        if(scope) this.bridge.recordDesignationApplied?.(utterance_id,'home',{purpose:scope.room,target:scope.name},command);
      }
      return result;
    };
    if(instruction_part) return this.bridge.applyDesignationPart(utterance_id,'home',instruction_part,command,apply);
    const preparedOffer=intent==='ask'?offer:undefined;
    const cache=latest?this.applied:this.proposalsByTurn;
    if(!cache.has(utterance_id) && cache.size>=96) throw denied();
    if(!this.bridge.claimDesignationDraft(utterance_id,'home',p.data,preparedOffer)) {
      const conflict=this.bridge.designationConflict?.(utterance_id);
      if(conflict) return conflict;
      throw denied();
    }
    const release=()=>this.bridge.releaseDesignationDraft(utterance_id,'home',p.data,preparedOffer);
    if(intent==='ask' || intent==='paired_fallback') {
      const existing=this.proposalsByTurn.get(utterance_id);
      if(existing) {
        const card=await existing.result;
        if(!current() || !this.home.pending(turn.owner).some(p=>p.proposal===card.proposal && p.revision===card.revision)) throw denied();
        return card;
      }
      const result=this.home.prepare(command,instruction).then(card=>{
        if(!current()) throw denied();
        this.offered.set(card.proposal,{owner:turn.owner,questionId:utterance_id,intent,offer,expires:card.expiresAt});
        if(intent==='paired_fallback') this.changes.emit();
        return {...card,...(offer?{offer}:{})};
      });
      this.proposalsByTurn.set(utterance_id,{expires:turn.createdAt+ttl,result});
      try { return await result; }
      catch(error) { this.proposalsByTurn.delete(utterance_id); release(); throw error; }
    }
    const signature=JSON.stringify(command);
    const prior=this.applied.get(utterance_id);
    if(prior) {
      if(prior.signature!==signature) throw denied();
      await prior.result;
      return {status:'already_applied'};
    }
    const result=apply();
    this.applied.set(utterance_id,{signature,expires:turn.createdAt+ttl,result});
    try { return await result; }
    catch(error) { this.applied.delete(utterance_id); release(); throw error; }
  }

  private async clarify(p:z.infer<typeof clarifyPart>) {
    this.prune();
    const {utterance_id:id,instruction_part:part,choices}=p;
    const turn=this.bridge.authenticatedDesignationTurn(id,true);
    if(!turn || turn.text!==p.instruction_text) throw denied();
    const words=choices.map(choice=>choice.words);
    const offer=designationChoiceQuestion(p.offer,part.purpose_words,words,p.answer_text);
    if(!offer) throw invalid();
    const signature=digest(JSON.stringify(p));
    const prior=this.choicesByTurn.get(id);
    if(prior) {
      if(prior.signature!==signature || !(await prior.ready).current()) throw denied();
      return {status:'awaiting_owner_confirmation',offer,proposal:prior.id};
    }
    if(this.choicesByTurn.size>=96) throw denied();
    const current=()=>this.bridge.authenticatedDesignationTurn(id)?.owner===turn.owner;
    const instruction={id,owner:turn.owner,createdAt:turn.createdAt,current};
    const ready=this.home.prepareChoices(instruction,part,p.room,p.description,choices).then(options=>{
      if(!options.current() || !this.bridge.bindDesignationChoice(id,'home',part,p,offer)) throw denied();
      return options;
    });
    const question:ChoiceQuestion={id:randomUUID(),origin:id,owner:turn.owner,words,offer,signature,expires:turn.createdAt+ttl,ready};
    this.choicesByTurn.set(id,question);
    try {await ready;return {status:'awaiting_owner_confirmation',offer,proposal:question.id};}
    catch(error) {this.choicesByTurn.delete(id);throw error;}
  }

  private async respondChoice(question:ChoiceQuestion,p:z.infer<typeof reply>) {
    if(p.decision!=='select' && p.decision!=='decline' && p.decision!=='unclear') throw denied();
    const current=()=>this.bridge.matchesDesignationReply({owner:question.owner,questionId:question.origin,offer:question.offer,
      answerId:p.answer_id,answerText:p.answer_text});
    const options=await question.ready;
    if(!current()) throw denied();
    const signature=digest(JSON.stringify(p));
    if(question.resolved) {
      if(question.resolved.signature!==signature) throw denied();
      return question.resolved.result;
    }
    if(p.decision==='select' && !matchesDesignationChoice(p.answer_text,p.choice_words,question.words)) throw denied();
    const result=p.decision==='select'?options.select(p.choice_words,current):Promise.resolve({status:p.decision==='decline'?'declined':'unconfirmed'});
    question.resolved={signature,result};
    try { return await result; }
    catch(error) {delete question.resolved;throw error;}
  }

  async respond(raw:unknown) {
    const p=reply.safeParse(raw); if(!p.success) throw invalid();
    this.prune();
    const {proposal,answer_id,answer_text,decision}=p.data;
    const choice=[...this.choicesByTurn.values()].find(item=>item.id===proposal);
    if(choice) return this.respondChoice(choice,p.data);
    if(decision==='select') throw denied();
    const original=this.offered.get(proposal);
    if(!original || original.intent!=='ask' || !original.offer) throw denied();
    const offer=original.offer;
    const authenticated=()=>this.bridge.matchesDesignationReply({owner:original.owner,questionId:original.questionId,
      offer,answerId:answer_id,answerText:answer_text});
    if(!authenticated() || this.answered.has(answer_id)) throw denied();
    if(decision==='decline') {
      // Keep the original scope so this same reply can still specify its own
      // replacement. The declined target can never subsequently be accepted.
      this.declined.set(original.questionId,original.expires);
      this.declined.set(answer_id,original.expires);
      return {status:'declined'};
    }
    if(decision!=='redirect' && this.declined.has(original.questionId)) throw denied();
    if(decision==='unclear') {
      this.answered.set(answer_id,original.expires);
      return {status:'unconfirmed'};
    }
    if(p.data.decision==='redirect') {
      const {target_words,instruction_words}=p.data.replacement;
      if(!hasDesignationRedirectEvidence(answer_text,target_words,instruction_words)) throw invalid();
      if(!this.bridge.claimDesignationDraft(answer_id,'home',p.data)) throw denied();
      this.declined.set(original.questionId,original.expires);
    }
    this.answered.set(answer_id,original.expires);
    try {
      const replacement=p.data.decision==='redirect'?p.data.replacement:undefined;
      const result=await this.home.confirm(original.owner,proposal,authenticated,undefined,replacement);
      this.offered.delete(proposal);
      return result;
    } catch(error) {
      this.answered.delete(answer_id);
      if(decision==='redirect') this.bridge.releaseDesignationDraft(answer_id,'home',p.data);
      throw error;
    }
  }

  private operationPart(owner:string,text:string,part:HomeOperationPart|undefined,scope:HomeOperationScope|undefined,purpose?:string) {
    if(!part) return;
    return operationExcerpt(text,part,scope,(words,shared)=>!!scope && this.home.identifiesOperationTarget(owner,scope.version,words,scope.names,shared),purpose);
  }

  /** Retain only a scoped proof from the fresh paired turn in this process. */
  retainOperation(raw:unknown,source:SwitchBotContext) {
    const args=standingOperation.safeParse(raw);
    if (!args.success) throw invalid();
    this.prune();
    const {device_ref,command,parameter,purpose,repeat,utterance_id,owner_text,operation_part}=args.data;
    const textHash=digest(owner_text), purposeHash=digest(purpose), singleUse=repeat==='once';
    const original=this.bridge.retainHomeOperationTurn(utterance_id,owner_text);
    if (!original) throw denied();
    const scope=source.operationScope(device_ref,command,parameter);
    if (!scope || scope.owner!==original.owner || !original.current()) throw denied();
    const part=this.operationPart(original.owner,owner_text,operation_part,scope,purpose);
    const next={scope:scope.key,part,retained:true};
    for(const prior of this.oneOffOperations.values()) if(prior.turnId===utterance_id) {
      compatibleOperation({...prior,retained:false},next);
      if(!prior.part || !part) throw denied();
    }
    for (const [ref,prior] of this.standingOperations) {
      if (!prior.current()) { this.standingOperations.delete(ref); continue; }
      if (prior.turnId!==utterance_id) continue;
      compatibleOperation({...prior,retained:true},next);
      if(part && prior.part && prior.scope!==scope.key) continue;
      if(prior.scope!==scope.key || prior.purposeHash!==purposeHash || prior.textHash!==textHash || prior.singleUse!==singleUse) {
        if(part) throw new ToolRejection('switchbot_operation_lifetime_conflict','Retry the exact retained instruction and repetition scope.');
        throw denied();
      }
      return {status:'retained_in_this_conversation',instruction_ref:ref};
    }
    if (this.standingOperations.size>=96) throw denied();
    const ref=randomUUID();
    this.standingOperations.set(ref,{turnId:utterance_id,owner:original.owner,textHash,scope:scope.key,part,purposeHash,singleUse,current:original.current});
    return {status:'retained_in_this_conversation',instruction_ref:ref};
  }

  /** Dot judges the actual instruction and its conditions. A saved room
   * supplies identity only; the source checks this turn again before dispatch. */
  operationGuard(owner:string,intent:SwitchBotOperationIntent,scope?:HomeOperationScope) {
    if ('instruction_ref' in intent) {
      const original=this.standingOperations.get(intent.instruction_ref);
      if (!original || original.owner!==owner || original.turnId!==intent.utterance_id ||
          original.textHash!==digest(intent.owner_text) || original.scope!==scope?.key || original.purposeHash!==digest(intent.purpose)) return ()=>false;
      return Object.assign(()=>original.current(),{singleUse:original.singleUse});
    }
    const turn=this.bridge.authenticatedDesignationTurn(intent.utterance_id,true);
    if(turn?.owner!==owner || turn.text!==intent.owner_text) return ()=>false;
    this.prune();
    const part=this.operationPart(owner,intent.owner_text,intent.operation_part,scope);
    const next={scope:scope?.key,part,retained:false};
    for(const prior of this.standingOperations.values()) if(prior.turnId===intent.utterance_id) {
      compatibleOperation({...prior,retained:true},next);
      if(!prior.part || !part) return ()=>false;
    }
    for(const prior of this.oneOffOperations.values()) if(prior.turnId===intent.utterance_id) {
      compatibleOperation({...prior,retained:false},next);
    }
    const key=JSON.stringify([intent.utterance_id,scope?.key]);
    if(this.oneOffOperations.size>=96 && !this.oneOffOperations.has(key)) return ()=>false;
    this.oneOffOperations.set(key,{turnId:intent.utterance_id,expires:turn.createdAt+ttl,scope:scope?.key,part});
    return ()=>{
      const current=this.bridge.authenticatedDesignationTurn(intent.utterance_id,true);
      return current?.owner===owner && current.createdAt===turn.createdAt && current.text===intent.owner_text;
    };
  }
  responseContext(id:string) { return this.home.responseContext(id); }

  fallback(owner:string) {
    this.prune();
    const cards:ReturnType<HomeDesignations['pending']>=[];
    if(![...this.offered.values()].some(item=>item.owner===owner && item.intent==='paired_fallback')) return cards;
    for(const card of this.home.pending(owner)) {
      const target=this.offered.get(card.proposal);
      if(target?.owner===owner && target.intent==='paired_fallback' && !this.declined.has(target.questionId) &&
          this.bridge.authenticatedDesignationTurn(target.questionId,true)?.owner===owner) cards.push(card);
    }
    return cards;
  }
  async fallbackChoice(owner:string,raw:unknown,paired:()=>boolean) {
    const p=z.object({action:z.enum(['confirm','dismiss']),proposal:uuid,revision:uuid}).strict().safeParse(raw);
    if(!p.success) throw invalid();
    if(!paired()) throw denied();
    const {action,proposal,revision}=p.data;
    const target=this.offered.get(proposal);
    if(!target || target.owner!==owner || target.intent!=='paired_fallback' ||
        !this.fallback(owner).some(card=>card.proposal===proposal && card.revision===revision)) throw denied();
    const allowed=()=>paired() && this.offered.get(proposal)===target && !this.declined.has(target.questionId) &&
      this.bridge.authenticatedDesignationTurn(target.questionId,true)?.owner===owner;
    const result=action==='confirm' ? await this.home.confirm(owner,proposal,allowed,revision) : this.home.dismiss(owner,proposal,allowed,revision);
    if(action==='dismiss') this.declined.set(target.questionId,target.expires);
    this.offered.delete(proposal);this.changes.emit();
    return result;
  }

  private prune() {
    const now=this.now();
    for(const [id,question] of this.choicesByTurn) if(question.expires<=now) this.choicesByTurn.delete(id);
    for(const [id,turn] of this.proposalsByTurn) if(turn.expires<=now) this.proposalsByTurn.delete(id);
    for(const [id,turn] of this.applied) if(turn.expires<=now) this.applied.delete(id);
    for(const [id,item] of this.offered) if(item.expires<=now) this.offered.delete(id);
    for(const [id,operation] of this.oneOffOperations) if(operation.expires<=now) this.oneOffOperations.delete(id);
    for(const map of [this.declined,this.answered]) for(const [id,expires] of map) if(expires<=now) map.delete(id);
  }
}
