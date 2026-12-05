import assert from 'node:assert/strict';
import test from 'node:test';
import {readIntegrationReceipt} from '../scripts/integration-review-receipt.mjs';
import {acceptanceMarker, hash, policy} from '../scripts/review-evidence.mjs';
import {grok, reviewMarker, adjudicationMarker, reviewDigest} from '../scripts/grok-review.mjs';

const base='a'.repeat(40), head='b'.repeat(40), merge='c'.repeat(40), tree='d'.repeat(40);
const main='e'.repeat(40), fingerprint='2'.repeat(64), branch='feature/parent', range={base,head,merge,branch};
const repo='YusukeIt0/dot-link', bot={type:'Bot',login:'dotsweeper[bot]',id:12345};
const owner={...policy.trustedMaintainers[0],type:'User'}, stamp='2026-11-01T12:00:00Z';
const record={version:1,head,scope:{approved:true,issue:536,digest:'3'.repeat(64)},
  requirements:[{id:'R1',expected:'Preserve the selected source.'}],
  evidence:[{kind:'automated',details:'Projected source observed.',result:'pass',requirements:['R1'],reference:'Branch integration test at the reviewed head.'}],product_decisions:[]};
const body=(marker,value)=>[marker,'```json',JSON.stringify(value),'```'].join('\n');
const ref={full_name:repo};
function fixture(){
  const source={number:540,state:'closed',merged:true,merged_at:'2026-11-01T13:00:00Z',
    merge_commit_sha:merge,head:{sha:head,repo:ref},base:{sha:base,ref:branch,repo:ref},labels:[]};
  const quality={version:1,findings:0,acceptance:{status:'ready',comment_id:2,digest:hash(record),scope_digest:record.scope.digest},
    assessment:{scope:'aligned',device:'not-required',requirements:[{id:'R1',status:'covered',reason:'Source tests.'}],gaps:[],architecture:[],related:[]}};
  const makeReview=()=>['<!-- dot-link-opus-review:v1 -->','<!-- dot-link-review-owner:100:1 -->','## dotsweeper review · Complete','',
    `<!-- dot-link-review-input:head=${head};main=${main};input=${fingerprint} -->`,'',
    `<!-- dot-link-review-base:ref=${encodeURIComponent(branch)};sha=${base} -->`,'',
    `<!-- dot-link-review-quality:${Buffer.from(JSON.stringify(quality)).toString('base64url')} -->`,'',
    'Reviewed PR head: synthetic · [Run](https://github.com/YusukeIt0/dot-link/actions/runs/100)','',
    'Only selected observations are returned.','', '### Findings','No findings.'].join('\n');
  const row=(id,user,text)=>({id,node_id:'comment'+id,user,body:text,updated_at:stamp,issue_url:'https://api.github.com/repos/'+repo+'/issues/540'});
  const rows=[row(2,owner,body(acceptanceMarker,record)),row(3,bot,makeReview())];
  const commits={[`git/commits/${merge}`]:{sha:merge,parents:[{sha:base},{sha:head}],tree:{sha:tree}},
    [`git/commits/${head}`]:{sha:head,tree:{sha:tree}}};
  const run={id:100,run_attempt:1,path:'.github/workflows/claude-review.yml',repository:ref,status:'completed',conclusion:'success'};
  const jobs=['intake','review','report'].map(name=>({name,run_id:run.id,status:'completed',conclusion:'success'}));
  const linked=[structuredClone(source)], events=[], state={rows,source,quality,run,jobs,linked,events,commits,makeReview,row};
  Object.defineProperty(source,'comments',{get:()=>rows.length});
  const comparison={status:'ahead',merge_base_commit:{sha:base},base_commit:{sha:base}};
  state.comparison=comparison;
  const dependencies={botId:bot.id,api(path){
    if(path===`compare/${base}...${head}?per_page=1`)return comparison;
    if(path in commits)return commits[path];
    if(path==='pulls/540')return source;
    if(path==='actions/runs/100')return run;
    throw new Error('Unexpected endpoint');
  },pages(path){
    if(path===`commits/${merge}/pulls?per_page=100`)return linked;
    if(path==='issues/540/comments?per_page=100')return rows;
    if(path==='issues/540/events?per_page=100')return events;
    if(path==='actions/runs/100/jobs?filter=latest&per_page=100')return [{jobs,total_count:jobs.length}];
    throw new Error('Unexpected listing');
  },readNode(id){const r=rows.find(r=>r.node_id===id);
    return {id,body:r.body,updatedAt:r.updated_at,lastEditedAt:null,
      author:{__typename:r.user.type,login:r.user.login.replace(/\[bot\]$/,''),databaseId:r.user.id}};
  }};
  return Object.assign(state,{deps:dependencies,read:()=>readIntegrationReceipt(range,dependencies)});
}
test('returns a bounded authenticated summary only for the merged immutable child range',()=>{
  const f=fixture();f.linked.push({...f.linked[0],number:600,merged_at:null});
  const receipt=f.read();
  assert.deepEqual(receipt,{base,head,merge,main,pr:540,comment:3,run:'100',fingerprint,summary:'PR #540. No findings. Covered: R1. Independent review: not selected. Only selected observations are returned.'});
  f.rows[1].body=f.makeReview().replace('Only selected observations are returned.','展示'.repeat(700));
  assert(Buffer.byteLength(f.read().summary)<=1200);
});
test('an exact child code review can carry its scope without claiming historical product observation currency',()=>{
  const f=fixture();f.quality.acceptance.status='stale';f.rows[1].body=f.makeReview();
  assert.match(f.read().summary,/Historical product acceptance was marked stale/);
  f.quality.acceptance.status='missing';f.rows[1].body=f.makeReview();
  assert.equal(f.read(),null);
});

test('retains only a supported bounded nested proof and rejects ambiguous review construction',()=>{
  const f=fixture(),proof={version:1,branch,segments:[{base,head,merge}],digest:'a'.repeat(64)};
  f.quality.integration=proof;f.rows[1].body=f.makeReview();assert.deepEqual(f.read().nested,proof);
  const sync={base,head,merge,previous:tree};
  const upstream={...proof,version:2,base,head,main,syncs:[sync]};
  f.quality.integration=upstream;f.rows[1].body=f.makeReview();assert.deepEqual(f.read().nested,upstream);
  for(const change of [{syncs:[]},{syncs:Array(32).fill(sync)},{syncs:[{...sync,previous:'unknown'}]},{main:'main'}]){
    f.quality.integration={...upstream,...change};f.rows[1].body=f.makeReview();assert.equal(f.read(),null);
  }
  for(const value of [null,{...proof,extra:'opaque'},{...proof,version:9},{...proof,segments:[]},{...proof,segments:Array(13).fill(proof.segments[0])},{...proof,segments:[{...proof.segments[0],other:'arbitrary'}]}]){
    f.quality.integration=value;f.rows[1].body=f.makeReview();assert.equal(f.read(),null);
  }
  delete f.quality.integration;f.rows[1].body=f.makeReview();
  f.source.body='<!-- dot-link-integration-review:v1 -->';
  assert.equal(f.read(),null);
});

test('links to the child acceptance only after the owning review has passed all checks',()=>{
  const f=fixture(),published=[];
  f.deps.onVerifiedAcceptance=id=>published.push(id);
  assert.ok(f.read());
  assert.deepEqual(published,[2]);
  f.jobs.at(-1).conclusion='failure';
  assert.equal(f.read(),null);
  assert.deepEqual(published,[2]);
});

test('rejects a different graph, result tree, repository, ambiguous PR or target',()=>{
  for(const mutate of [
    f=>f.comparison.merge_base_commit.sha=main,f=>f.comparison.status='diverged',
    f=>f.commits[`git/commits/${merge}`].parents.reverse(),
    f=>f.commits[`git/commits/${merge}`].parents.push({sha:tree}),
    f=>f.commits[`git/commits/${head}`].tree.sha=base,
    f=>f.source.head.repo={full_name:'example/other'},
    f=>f.source.base.sha=main,f=>f.source.base.ref='another',
    f=>f.linked.push({...f.linked[0],number:541}),f=>f.source.merged=false,
    f=>f.source.merge_commit_sha=head,f=>f.linked[0].head.sha=main,
  ]) {const f=fixture();mutate(f);assert.equal(f.read(),null);}
});
test('rejects a stale, edited, incomplete or superseded receipt and insufficient quality',()=>{
  for(const mutate of [
    f=>{const node=f.deps.readNode;f.deps.readNode=id=>({...node(id),lastEditedAt:stamp,editor:{__typename:'User',login:'outsider',databaseId:987}});},
    f=>{f.rows.push({...f.rows[1],id:90,body:'<!-- dot-link-opus-review:v1 -->\nfailed'});},
    f=>{f.rows[1].updated_at='2026-11-02T19:30:00Z';},
    f=>{f.rows[1].body=f.rows[1].body.replace('sha='+base,'sha='+main);},
    f=>{f.rows[1].body=f.rows[1].body.replace('head='+head,'head='+main);},
    f=>{f.rows[0].issue_url+='0';}, f=>{f.rows[0].body=body(acceptanceMarker,{...record,head:main});},
    f=>{f.quality.findings=1;f.rows[1].body=f.makeReview();},
    f=>{f.quality.acceptance.digest='9'.repeat(64);f.rows[1].body=f.makeReview();},
    f=>{f.quality.assessment.gaps=['Missing evidence'];f.rows[1].body=f.makeReview();},
    f=>{f.quality.assessment.requirements[0].status='missing';f.rows[1].body=f.makeReview();},
    f=>{f.run.path='.github/workflows/unrelated.yml';},f=>{f.jobs[2].run_id=200;},
    f=>{f.jobs[1].conclusion='failure';},f=>{f.jobs.push({...f.jobs[0]});},f=>{f.jobs.pop();},
  ]){const f=fixture();mutate(f);assert.equal(f.read(),null);}
});
test('requires and authenticates independent review and adjudication when selected at merge',()=>{
  const f=fixture();f.events.push({id:1,event:'labeled',label:{name:grok.label},created_at:stamp},
    {id:2,event:'unlabeled',label:{name:grok.label},created_at:'2026-11-02T12:00:00Z'});
  assert.equal(f.read(),null);
  const review=f.row(4,{id:grok.botId,type:'Bot',login:grok.login},body(reviewMarker,{version:1,head,reviewer:'Second reviewer',duration_seconds:30,read_scope:['Projected source'],limitations:[],findings:[]}));
  review.performed_via_github_app={id:grok.appId};f.rows.push(review);
  assert.equal(f.read(),null);
  f.rows.push(f.row(5,owner,body(adjudicationMarker,{version:1,head,review_comment_id:4,review_digest:reviewDigest(review),status:'completed',findings:[],summary:'Clear.'})));
  assert.match(f.read().summary,/adjudicated/);
  f.rows[3].body=f.rows[3].body.replace('completed','pending');
  assert.equal(f.read(),null);
});

test('retrieval failures stop verification rather than certifying a different review range',()=>{
  for(const endpoint of ['api','pages','readNode']){
    const f=fixture();f.deps[endpoint]=()=>{throw Error('Private backend text');};
    assert.throws(f.read,/^Error: GitHub could not verify the historical review\.$/);
  }
});
