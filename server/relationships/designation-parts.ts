import {createHash} from 'node:crypto';
import {z} from 'zod';
import {ToolRejection} from '../tool-response.ts';

const words=z.string().trim().min(1).max(500);
export const designationPart=z.object({clause:z.string().trim().min(1).max(4000),purpose_words:words,target_words:words}).strict();
export type DesignationPart=z.infer<typeof designationPart>;
export const designationPartSchema={type:'object',properties:{
  clause:{type:'string',minLength:1,maxLength:4000,description:'One unambiguous verbatim excerpt pairing this purpose with this target. Excerpts for independent changes must not overlap.'},
  purpose_words:{type:'string',minLength:1,maxLength:500},target_words:{type:'string',minLength:1,maxLength:500},
},required:['clause','purpose_words','target_words'],additionalProperties:false};

type Source='place'|'home';
type Applied={source:Source;clause:string} | {source:Source;purpose?:string;target?:string};
type PartReason='designation_part_unverified'|'designation_part_overlap'|'designation_part_required'|'designation_part_limit'|'designation_offer_bound'|'designation_source_changed';
export function designationClarification(reason:PartReason,applied:Applied[]=[]) {
  return {status:'needs_clarification' as const,reason,applied_count:applied.length,applied};
}

export function sameDesignationWords(left:string,right:string) {
  return left.trim().normalize('NFC').toLowerCase()===right.trim().normalize('NFC').toLowerCase();
}

function uniqueRange(text:string,quote:string) {
  const start=text.indexOf(quote);
  if(start<0 || text.indexOf(quote,start+1)>=0) return;
  return {start,end:start+quote.length};
}
function overlap(a:{start:number;end:number},b:{start:number;end:number}) {
  return a.start<b.end && b.start<a.end;
}

function partRange(text:string,part:DesignationPart) {
  const where=uniqueRange(text,part.clause);
  const purpose=uniqueRange(part.clause,part.purpose_words), target=uniqueRange(part.clause,part.target_words);
  return where && purpose && target && !overlap(purpose,target)?where:undefined;
}

function originalRange(text:string,words:string) {
  // Match the casing of the paired utterance while preserving its character offsets.
  const literal=words.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const matches=text.matchAll(new RegExp(literal,'giu'));
  const first=matches.next();
  if(first.done || !matches.next().done) return;
  return {start:first.value.index,end:first.value.index+first.value[0].length};
}

export const designationDraftHash=(source:Source,draft:unknown)=>createHash('sha256').update(JSON.stringify([source,draft])).digest('hex');
export type AppliedUnscoped={source:Source;purpose:string;target?:string};
// A legacy single call may have selected a device by reference. Report only
// what the person actually named when describing previously completed work.
export function earlierDesignationSummary(text:string,change:AppliedUnscoped):Applied {
  const purpose=originalRange(text,change.purpose),target=change.target && originalRange(text,change.target);
  return {source:change.source,...(purpose?{purpose:text.slice(purpose.start,purpose.end)}:{}),
    ...(target?{target:text.slice(target.start,target.end)}:{})};
}
type Completed={start:number;end:number;source:Source;signature:string;clause:string;result:{status:string};unscoped?:boolean};

/** The original paired turn owns this in-memory queue. Each mutation checks
 * its source when it reaches the front, so independent changes can use the
 * latest storage revision. A prior result never authorizes another mutation. */
export class DesignationParts {
  private completed:Completed[]=[];
  private queue=Promise.resolve();
  private pending=0;
  get inUse() {return this.pending>0 || this.completed.length>0;}
  applied() {return this.completed.map(({source,clause})=>({source,clause}));}

  replay(text:string,source:Source,part:DesignationPart,draft:unknown) {
    const where=partRange(text,part);
    if(!where) return;
    const hash=designationDraftHash(source,draft);
    const done=this.completed.find(item=>item.signature===hash && item.start===where.start && item.end===where.end);
    if(done) return {...done.result,applied_count:this.completed.length,applied:this.applied()};
  }

  canClarify(text:string,part:DesignationPart) {
    if(this.pending || !this.completed.length || this.completed.length>=8) return false;
    const where=partRange(text,part);
    return !!where && !this.completed.some(item=>overlap(where,item));
  }

  includeEarlier(text:string,change:AppliedUnscoped,signature:string) {
    if(this.completed.some(item=>item.unscoped)) return true;
    if(!change.target) return false;
    const purpose=originalRange(text,change.purpose),target=originalRange(text,change.target);
    if(!purpose || !target || overlap(purpose,target)) return false;
    const start=Math.min(purpose.start,target.start),end=Math.max(purpose.end,target.end);
    this.completed.push({start,end,source:change.source,signature,clause:text.slice(start,end),unscoped:true,result:{status:'already_applied'}});
    return true;
  }

  apply(idText:string,source:Source,part:DesignationPart,draft:unknown,current:()=>boolean,work:()=>Promise<{status:string}>) {
    if(this.pending>=16) return Promise.resolve(designationClarification('designation_part_limit',this.applied()));
    this.pending++;
    const run=this.queue.then(async()=>{
      if(!current()) throw new ToolRejection('designation_changed','The original paired owner turn is no longer current.');
      const clarify=(reason:PartReason)=>designationClarification(reason,this.applied());
      const where=partRange(idText,part);
      if(!where) return clarify('designation_part_unverified');
      const existing=this.completed.find(item=>overlap(where,item));
      const signature=designationDraftHash(source,draft);
      if(existing) {
        const sameRange=existing.unscoped ? where.start<=existing.start && where.end>=existing.end : where.start===existing.start && where.end===existing.end;
        return existing.signature===signature && sameRange
          ? {...existing.result,applied_count:this.completed.length,applied:this.applied()} : clarify('designation_part_overlap');
      }
      if(this.completed.length>=8) return clarify('designation_part_limit');
      try {
        const result=await work();
        if(!['saved','already_saved','already_applied','corrected','forgotten'].includes(result.status)) return clarify('designation_part_unverified');
        this.completed.push({...where,source,clause:part.clause,signature,result});
        if(!current()) throw new ToolRejection('designation_changed','The original paired owner turn is no longer current.');
        return {...result,applied_count:this.completed.length,applied:this.applied()};
      } catch(error) {
        if(!current() || !(error instanceof ToolRejection)) throw error;
        return clarify(error.reason==='designation_part_unverified'?'designation_part_unverified':'designation_source_changed');
      }
    });
    this.queue=run.then(()=>{},()=>{});
    return run.finally(()=>{this.pending--;});
  }
}
