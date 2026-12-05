import {createHash} from 'node:crypto';
import {mentionsDesignationWords} from '../relationships/designation-offer.ts';
import {ToolRejection} from '../tool-response.ts';
import type {HomeOperationScope} from './context.ts';
import type {HomeOperationPart} from './tools.ts';

export type OperationExcerpt={start:number;end:number;signature:string};
export type OperationUse={scope?:string;part?:OperationExcerpt;retained:boolean};
const unverified=()=>new ToolRejection('switchbot_operation_part_unverified','Quote the actual target, action, setting and applicable condition from this owner instruction.');
const exactWords=(text:string,words:string)=>text.includes(words) && mentionsDesignationWords(text,words);
const compact=(word:string)=>word.replace(/\s+/gu,'').toLowerCase();
function settingMatches(scope:HomeOperationScope,words:string) {
  if(words===scope.parameter) return true;
  if(scope.parameterFormat==='curtain position') {
    const position=/^0,ff,(\d+)$/.exec(scope.parameter)?.[1];
    return position!==undefined && /^(\d+)\s*[%％]?$/u.exec(words)?.[1]===position;
  }
  return false;
}

/** Dot interprets the words; the source binds each distinct quoted command to
 * one exact device, capability, parameter, lifetime and (when retained) purpose. */
export function operationExcerpt(text:string,part:HomeOperationPart,scope:HomeOperationScope|undefined,
  identifies:(words:string,sharedTurn?:string)=>boolean,purpose?:string):OperationExcerpt {
  const {clause,action_words,target_words,parameter_words}=part;
  const start=text.indexOf(clause);
  const targetInClause=exactWords(clause,target_words);
  if(!scope || start<0 || text.indexOf(clause,start+1)>=0 || !exactWords(clause,action_words) ||
      !exactWords(text,target_words) || !identifies(target_words,targetInClause?undefined:text) ||
      (purpose!==undefined && !exactWords(clause,purpose))) throw unverified();
  if(targetInClause) {
    const action=clause.indexOf(action_words),target=clause.indexOf(target_words);
    if(action<target+target_words.length && target<action+action_words.length) throw unverified();
  }
  const literal=scope.commands.find(command=>compact(command)===compact(action_words));
  if(literal && literal!==scope.command) throw unverified();
  if(scope.parameter!=='default') {
    const setting=parameter_words ?? scope.parameter;
    if(!exactWords(clause,setting) || !settingMatches(scope,setting)) throw unverified();
  } else if(parameter_words!==undefined) throw unverified();
  return {start,end:start+clause.length,signature:createHash('sha256').update(JSON.stringify(part)).digest('base64url')};
}

export function compatibleOperation(prior:OperationUse,next:OperationUse) {
  if(!prior.part && !next.part) return;
  if(!prior.part || !next.part) {
    throw new ToolRejection('switchbot_operation_part_required','Each distinct operation in one instruction needs its own quoted clause.');
  }
  const overlaps=prior.part.start<next.part.end && next.part.start<prior.part.end;
  if(prior.scope===next.scope && prior.retained!==next.retained) {
    throw new ToolRejection('switchbot_operation_lifetime_conflict','The same operation cannot be converted between current and retained authority.');
  }
  if((overlaps || prior.scope===next.scope) && (prior.scope!==next.scope || prior.part.signature!==next.part.signature)) {
    throw new ToolRejection('switchbot_operation_part_conflict','This clause or operation scope is already bound to a different instruction.');
  }
}
