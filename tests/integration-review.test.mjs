import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {coverageCurrent,integrationContext,integrationInputs,integrationMarker,integrationReceipt,reviewContextLimit,verifyIntegrationCoverage,wantsIntegration} from '../scripts/integration-review.mjs';

function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dot-stack-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const git=args=>execFileSync('git',args,{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  const revision=()=>git(['rev-parse','HEAD']).trim();
  const write=(file,body)=>writeFileSync(join(dir,file),body);
  function commit(message) {
    git(['add','-A']);git(['commit','-qm',message]);return revision();
  }
  git(['init','-qb','main']);
  git(['config','user.name','Test']);git(['config','user.email','test@example.invalid']);git(['config','commit.gpgSign','false']);
  write('dispatch','initial\n');
  const main=commit('start'), branch='parent';
  git(['checkout','-qb',branch]);
  const receipts=new Map();
  function layer(number,files) {
    const base=revision();
    git(['checkout','-qb','part-'+number]);
    for(const [name,body] of Object.entries(files)) write(name,body);
    const head=commit('part');
    git(['checkout','-q',branch]);git(['merge','--no-ff','-qm','integrate','part-'+number]);
    const merge=revision();receipts.set(merge,{base,head,merge,pr:number,main,comment:number,run:'123',fingerprint:'f',summary:'verified'});
    return merge;
  }
  const a=layer(1,{'dispatch':'one\n','reader':'old\n'});
  const b=layer(2,{'dispatch':'two\n','other':'new\n'});
  git(['checkout','-qb','current']);write('reader','updated\n');const head=commit('current');
  const read=r=>{
    const receipt=receipts.get(r.merge);
    return r.branch===branch && receipt?.base===r.base && receipt?.head===r.head ? receipt : null;
  };
  const plan=(base,sha,at=main)=>integrationInputs({main:at,base,head:sha,branch},read,git);
  return {git,main,a,b,head,receipts,plan,read,write,commit,branch,layer,revision};
}
test('an exact prior range is traceable and overlapping and fresh code is reassessed',t=>{
  const f=fixture(t),p=f.plan(f.b,f.head);
  assert.deepEqual(p.coverage.segments.map(x=>x.pr),[1,2]);
  assert.deepEqual(p.manifest.fresh,['reader']);
  assert.deepEqual(p.manifest.attachments,[['dispatch','other'],['reader']]);
  assert.deepEqual(p.manifest.shared.sort(),['dispatch','reader']);
  assert.match(p.attachments.join(''),/\+two/);assert.match(p.attachments.join(''),/\+old/);
  assert.match(p.diff,/\+updated/);assert.match(p.attachments.join(''),/\+new/);
  const proof=integrationReceipt(p.coverage);
  assert.equal(coverageCurrent(proof,f.read),true);
  assert.equal(coverageCurrent({...proof,segments:proof.segments.reverse()},f.read),false);
  f.receipts.get(f.b).run='456';
  assert.equal(coverageCurrent(integrationReceipt({...p.coverage,segments:[]}),f.read),false);
});
test('a final integration reassesses the most recent complete layer and its interactions',t=>{
  const f=fixture(t),p=f.plan(f.main,f.b);
  assert.deepEqual(p.coverage.segments.map(s=>s.pr),[1]);assert.match(p.diff,/\+two/);
  assert.match(p.attachments.join(''),/\+one/);assert.deepEqual(p.manifest.fresh,['dispatch','other']);
});
test('missing coverage exposes the entire remaining range as fresh context or stops',t=>{
  const f=fixture(t);
  f.receipts.delete(f.b);
  const p=f.plan(f.b,f.head);assert.deepEqual(p.coverage.segments.map(s=>s.pr),[1]);
  assert.match(p.baseDiff,/\+new/);
  const proof=integrationReceipt(p.coverage);
  f.receipts.get(f.a).comment=701;
  assert.equal(coverageCurrent(proof,f.read),false);
  f.receipts.clear();assert.throws(()=>f.plan(f.b,f.head),/No authenticated/);
});
test('advanced main carries its complete drift and overlapping changes need fresh reconciliation',t=>{
  const f=fixture(t);
  f.git(['checkout','-q','main']); f.write('unrelated','tooling\n');const moved=f.commit('tool');
  assert.match(f.plan(f.b,f.head,moved).baseDiff,/-tooling/);
  f.write('reader','another implementation\n');const overlap=f.commit('overlap');
  assert.throws(()=>f.plan(f.b,f.head,overlap),/Main changed/);
});
test('file and input budgets still apply to uncovered changes',t=>{
  const f=fixture(t);
  for(let i=0;i<51;i++)f.write('new-'+i,'new\n');
  const tooMany=f.commit('files');
  assert.throws(()=>f.plan(f.b,tooMany),/file budget/);
  f.git(['checkout','-qb','large',f.head]);f.write('large','x'.repeat(510_000));const large=f.commit('large');
  assert.throws(()=>f.plan(f.b,large),/budget|readable input|ENOBUFS/);
});
test('a final parent reviews every uncovered path through its head across both bounded inputs',t=>{
  const f=fixture(t);
  f.git(['checkout','-q',f.branch]);
  const files=Object.fromEntries(Array.from({length:47},(_,i)=>['early-'+i,'earlier change\n']));
  files.reader='intermediate\n';
  const previous=f.layer(3,files);
  f.receipts.delete(previous); // This entire range still needs review.
  const latest=Object.fromEntries(Array.from({length:7},(_,i)=>['late-'+i,'latest change\n']));
  latest.reader='final value\n';
  latest['early-0']='changed again\n';
  const head=f.layer(4,latest);
  const p=f.plan(f.main,head), earlier=p.manifest.freshInBase;
  const later=p.manifest.fresh.filter(name=>!earlier.includes(name));
  assert.deepEqual(p.coverage.segments.map(x=>x.pr),[1,2]);
  assert.equal(p.manifest.fresh.length,55);
  assert.equal(earlier.length,46);
  assert.deepEqual(later.sort(),Object.keys(latest).sort());
  const diff=names=>f.git(['--literal-pathspecs','diff','--no-ext-diff','--no-textconv','--no-renames','--full-index','--binary',f.b,head,'--',...names]);
  assert.equal(p.baseDiff,diff(earlier));
  assert.equal(p.diff,diff(later));
  assert.match(p.diff,/^-old\n\+final value$/m);
  for(const [i,names] of [earlier,later].entries()){
    const before=p.manifest.attachments[i];
    assert.equal(p.attachments[i],before.map(name=>f.git(['diff','--no-renames','--full-index','--binary',f.main,f.b,'--',name])).join(''));
    assert.ok(new Set([...names,...before]).size<=50);
    assert.ok(Buffer.byteLength((i?p.diff:p.baseDiff)+p.attachments[i])<=500_000);
  }
  assert.deepEqual(f.plan(f.main,head),p);
  assert.ok(verifyIntegrationCoverage(integrationReceipt(p.coverage),{main:f.main,base:f.main,head,branch:f.branch},f.read,f.git));
});

test('a final split rejects too many earlier paths and an oversized final product merge',t=>{
  const f=fixture(t);
  f.git(['checkout','-q',f.branch]);
  const files=Object.fromEntries(Array.from({length:51},(_,i)=>['first-'+i,'unreviewed\n']));
  const previous=f.layer(3,files);
  f.receipts.delete(previous);
  const head=f.layer(4,{latest:'new\n'});
  assert.throws(()=>f.plan(f.main,head),/file budget/);
  const latest=Object.fromEntries(Array.from({length:51},(_,i)=>[i<3?'first-'+i:'last-'+i,'too many in the final merge\n']));
  assert.throws(()=>f.plan(f.main,f.layer(5,latest)),/file budget/);
});

test('an earlier boundary can fit a mandatory prior patch that neither layer could attach at the latest boundary',t=>{
  const f=fixture(t);
  f.git(['checkout','-q',f.branch]);
  const certified=f.layer(3,{mandatory:'m'.repeat(230_000)+'\n'});
  function group(prefix,count,bytes) {
    return Object.fromEntries(Array.from({length:count},(_,i)=>[prefix+i,(i===0?'x'.repeat(bytes):'new')+'\n']));
  }
  const first=f.layer(4,group('early-',40,240_000));
  f.receipts.delete(first);
  f.layer(5,group('middle-',5,165_000));
  const head=f.layer(6,group('last-',10,285_000));
  const p=f.plan(f.main,head);
  assert.equal(p.coverage.frontier,certified);
  assert.equal(p.manifest.fresh.length,55);
  // The latest cut has about 405 KB and 285 KB: neither has room for
  // the complete 230 KB required attachment. The preceding cut does.
  assert.equal(p.manifest.freshInBase.length,40);
  assert.ok(p.manifest.freshInBase.every(name=>name.startsWith('early-')));
  assert.ok(p.manifest.attachments[0].includes('mandatory'));
  for (const size of Object.values(p.manifest.bytes)) assert.ok(size<=500_000);
});

// A nearly full fresh file map leaves little room to move new paths between layers.
function attachmentFixture(t, sizes) {
  const f=fixture(t);
  f.git(['checkout','-q',f.branch]);
  const previous=Object.fromEntries(sizes.map((size,i)=>['runtime-'+i,'x'.repeat(size)+'\n']));
  previous['earlier.md']='m'.repeat(490_000)+'\n';
  const parent=f.layer(3,previous);
  f.git(['checkout','-qb','fresh',parent]);
  for(let i=0;i<48;i++) f.write('new-'+i,i===0?'z'.repeat(140_000)+'\n':'new\n');
  const head=f.commit('fresh files');
  return {f,run:()=>f.plan(parent,head),parent,head};
}
test('a second bounded placement preserves every mandatory patch and the full fresh diff',t=>{
  // With the usual order, both layers have over 250 KB used by the time
  // runtime-3 (260 KB) is reached. The same bytes fit in a different order.
  const {f,run,parent,head}=attachmentFixture(t,[5_000,250_000,115_000,260_000]);
  const p=run(), earlier=p.manifest.attachments.flat();
  assert.deepEqual([...earlier].sort(),['dispatch','other','reader','runtime-0','runtime-1','runtime-2','runtime-3']);
  assert.deepEqual(p.manifest.priorEvidenceOnly,['earlier.md']);
  assert.deepEqual(p.manifest.prior['earlier.md'],[3]);
  assert.equal(p.manifest.fresh.length,48);
  const patch=(from,to,names)=>f.git(['--literal-pathspecs','diff','--no-ext-diff','--no-textconv','--no-renames','--full-index','--binary',from,to,'--',...names]);
  assert.equal(p.diff,patch(parent,head,p.manifest.fresh));
  for(const [i,names] of p.manifest.attachments.entries()) {
    assert.equal(p.attachments[i],names.map(name=>patch(f.main,parent,[name])).join(''));
    const input=i===0?p.baseDiff:p.diff, paths=i===0?p.manifest.residual:p.manifest.fresh;
    assert.ok(new Set([...names,...paths]).size<=50);
    assert.ok(Buffer.byteLength(input+p.attachments[i])<=500_000);
  }
  assert.deepEqual(run(),p);
});
test('three indivisible mandatory patches that each need a different layer refuse assessment',t=>{
  const {run}=attachmentFixture(t,[260_000,260_000,260_000]);
  assert.throws(run,/Cannot fit the complete integrated implementation/);
});
test('only a complete marker on an in-repository PR opts into coverage',()=>{
  const issue={body:'Body\n'+integrationMarker+'\n'},repo={full_name:'YusukeIt0/dot-link'};
  assert.ok(wantsIntegration(issue,{head:{repo},base:{repo}}));
  assert.ok(!wantsIntegration({...issue,body:'Example '+integrationMarker},{head:{repo},base:{repo}}));
  assert.ok(!wantsIntegration(issue,{head:{repo:{full_name:'example/fork'}},base:{repo}}));
});
test('a nested receipt is current only while all the cited ranges are independently covered',t=>{
  const f=fixture(t);
  const nested=integrationReceipt(f.plan(f.main,f.b).coverage);
  f.receipts.get(f.b).nested=nested;
  const child=f.plan(f.b,f.head);
  assert.deepEqual(child.coverage.segments.map(p=>p.pr),[1,2]);
  const proof=integrationReceipt(child.coverage);
  f.receipts.get(f.a).fingerprint='new-fingerprint';
  assert.equal(coverageCurrent(proof,f.read),false);
  const changed=f.plan(f.b,f.head);
  assert.deepEqual(changed.coverage.segments.map(p=>p.pr),[1]);
  assert.ok(changed.manifest.residual.includes('other'));
});

test('context overflow names whether the evidence or appended integration metadata exceeded the byte budget',()=>{
  const fits={evidence:'x'.repeat(59_970)};
  assert.equal(reviewContextLimit(fits),undefined);
  assert.equal(reviewContextLimit({...fits,integration:{map:'é'.repeat(25)}}),'integration_metadata');
  assert.equal(reviewContextLimit({evidence:'x'.repeat(60_000),integration:{small:true}}),'evidence');
  assert.equal(reviewContextLimit({evidence:'x'.repeat(60_000)}),'evidence');
});

test('a shared filename table preserves the complete integration map and evidence within the same limits',()=>{
  const files=Array.from({length:8},(_,i)=>'server/features/integration/shared-context-for-façade-'+i+'.ts');
  const manifest={prior:{[files[1]]:[4,8],[files[3]]:[4]},shared:files.slice(1,4),residual:files.slice(4),
    upstream:[files[0]],fresh:files.slice(1),freshInBase:files.slice(2,5),priorEvidenceOnly:[files[3]],
    outstandingUpstream:[files[0]],appliedUpstream:[{merge:'upstream',paths:[files[0],files[2]]}],
    attachments:[files.slice(4),files.slice(1,4)],bytes:[210,240]};
  const plan={coverage:{segments:[{pr:4},{pr:8}]},manifest};
  assert.equal(integrationContext({},plan).integration.manifest,manifest);
  const room=60_001-Buffer.byteLength(JSON.stringify({evidence:'',integration:plan}));
  const context={evidence:'x'.repeat(room)};
  const result=integrationContext(context,plan);
  assert.equal(reviewContextLimit(result),undefined);
  assert.equal(result.evidence,context.evidence);
  assert.equal(result.integration.coverage,plan.coverage);
  const {pathTable,...indexed}=result.integration.manifest;
  assert.equal(pathTable.length,files.length);
  const decode=references=>references.map(i=>pathTable[i]);
  const decoded={...indexed,
    prior:Object.fromEntries(Object.entries(indexed.prior).map(([i,owners])=>[pathTable[i],owners])),
    attachments:indexed.attachments.map(decode),
    appliedUpstream:indexed.appliedUpstream.map(entry=>({...entry,paths:decode(entry.paths)}))};
  for (const field of ['shared','residual','upstream','fresh','freshInBase','priorEvidenceOnly','outstandingUpstream']) {
    decoded[field]=decode(indexed[field]);
  }
  assert.deepEqual(decoded,manifest);
  assert.equal(reviewContextLimit(integrationContext({evidence:'x'.repeat(59_970)},plan)),'integration_metadata');
  assert.equal(reviewContextLimit(integrationContext({evidence:'x'.repeat(60_000)},plan)),'evidence');
});

test('a common ancestor outside the shallow fetch is an input limit and Git failures remain errors',t=>{
  const f=fixture(t);
  const directory=mkdtempSync(join(tmpdir(),'dot-stack-shallow-'));
  const remote=join(directory,'checkout');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const shallow=args=>execFileSync('git',args,{cwd:remote,encoding:'utf8',stdio:['ignore','pipe','pipe']});
  // File transport honors the depth restriction. Both endpoint tips are
  // present but their common history is outside the fetched range.
  f.git(['clone','-q','--depth=1','--no-single-branch','file://'+f.git(['rev-parse','--show-toplevel']).trim(),remote]);
  const options={main:f.main,base:f.b,head:f.head,branch:f.branch};
  assert.throws(()=>integrationInputs(options,f.read,shallow),RangeError);
  const missing='e'.repeat(40);
  assert.throws(()=>integrationInputs({...options,base:missing},f.read,shallow),RangeError);
  const failure=Object.assign(new Error('Cannot read repository'),{status:128,stderr:'fatal: unable to read repository'});
  assert.throws(()=>integrationInputs(options,f.read,()=>{throw failure;}),e=>e===failure);
});

function advanceMain(f, file='tooling', contents='upstream\n') {
  f.git(['checkout','-q','main']);
  f.write(file,contents);
  return f.commit('advance main');
}

function syncMain(f, branch=f.branch) {
  f.git(['checkout','-q',branch]);
  f.git(['merge','-q','--no-ff','-m','synchronize main','main']);
  return f.revision();
}

test('applied upstream history stays traceable without consuming the patch budget for outstanding main changes',t=>{
  const f=fixture(t);
  f.git(['checkout','-q','main']);
  const files=Array.from({length:51},(_,i)=>'applied-'+String(i).padStart(2,'0'));
  for(const name of files) f.write(name,name+'\n'+'x'.repeat(10_000)+'\n');
  const syncedMain=f.commit('large upstream change');
  const parent=syncMain(f);
  f.git(['checkout','-q','current']);
  f.git(['merge','--no-ff','-qm','update target',parent]);
  const head=f.revision();
  const initial=f.plan(parent,head,syncedMain);
  assert.equal(initial.baseDiff,'');
  assert.deepEqual(initial.manifest.appliedUpstream,[{merge:parent,paths:files}]);
  assert.deepEqual(initial.manifest.upstream,files);
  assert.deepEqual(initial.manifest.outstandingUpstream,[]);
  assert.deepEqual(initial.coverage.syncs,[{merge:parent,base:f.b,head:syncedMain,previous:f.main}]);

  f.git(['checkout','-q','main']);
  const outstanding=Array.from({length:50},(_,i)=>'pending-'+String(i).padStart(2,'0'));
  for(const name of outstanding) f.write(name,'only on newer main\n');
  const later=f.commit('not synchronized');
  const pending=f.plan(parent,head,later);
  assert.deepEqual(pending.manifest.outstandingUpstream,outstanding);
  assert.deepEqual(pending.manifest.upstream,[...files,...outstanding]);
  assert.deepEqual(pending.manifest.appliedUpstream,initial.manifest.appliedUpstream);
  assert.equal(pending.baseDiff,f.git(['diff','--no-renames','--full-index','--binary',later,syncedMain,'--',...outstanding]));
  assert.match(pending.baseDiff,/^-only on newer main$/m);
  assert.ok(!pending.baseDiff.includes('applied-'));
  f.write('one-more','exceeds the remaining budget\n');
  assert.throws(()=>f.plan(parent,head,f.commit('51 outstanding paths')),/file budget/);
});

test('a small follow-up and a trailing main sync preserve the full unreviewed product patches',t=>{
  const f=fixture(t);
  f.git(['checkout','-q',f.branch]);
  const early=Object.fromEntries(Array.from({length:48},(_,i)=>['early-'+i,'first version\n']));
  const unverified=f.layer(555,early);
  f.receipts.delete(unverified);
  const late=Object.fromEntries(Array.from({length:9},(_,i)=>['late-'+i,'second version\n']));
  const lastChild=f.layer(561,late);
  f.write('early-0','final early value\n');
  f.write('late-0','final late value\n');
  f.write('follow-up','follow-up only\n');
  const followUp=f.commit('small review fix');
  const main=advanceMain(f);
  const head=syncMain(f);
  const p=f.plan(main,head,main);
  assert.deepEqual(p.coverage.segments.map(s=>s.pr),[1,2]);
  assert.deepEqual(p.coverage.freshMerges.map(s=>s.merge),[unverified,lastChild]);
  assert.deepEqual(p.manifest.appliedUpstream,[{merge:head,paths:['tooling']}]);
  const fresh=[...Object.keys(early),...Object.keys(late),'follow-up'].sort();
  assert.deepEqual(p.manifest.fresh,fresh);
  const inBase=p.manifest.freshInBase;
  const inChange=fresh.filter(name=>!inBase.includes(name));
  assert.deepEqual(inChange.sort(),[...Object.keys(late),'early-0','follow-up'].sort());
  for(const [i,names] of [inBase,inChange].entries()) {
    const patch=i?p.diff:p.baseDiff;
    const raw=f.git(['--literal-pathspecs','diff','--no-ext-diff','--no-textconv','--no-renames','--full-index','--binary',f.b,head,'--',...names]);
    assert.equal(patch,raw);
    assert.ok(new Set([...names,...p.manifest.attachments[i]]).size<=50);
    assert.ok(Buffer.byteLength(patch+p.attachments[i])<=500_000);
  }
  assert.ok(verifyIntegrationCoverage(integrationReceipt(p.coverage),{main,base:main,head,branch:f.branch},f.read,f.git));
  assert.throws(()=>f.plan(f.b,followUp),/file budget/);
});

test('a clean main sync keeps the latest product change fresh, and all prior receipts cover its next child',t=>{
  const f=fixture(t);
  const original=f.plan(f.b,f.head);
  const main=advanceMain(f);
  const parent=syncMain(f);
  const final=f.plan(main,parent,main);
  assert.deepEqual(final.coverage.segments.map(s=>s.pr),[1]);
  assert.deepEqual(final.coverage.freshMerges,[{merge:f.b,base:f.a,head:f.receipts.get(f.b).head}]);
  assert.match(final.diff,/\+two/);
  assert.match(final.diff,/\+new/);
  assert.match(final.attachments.join(''),/\+one/);
  const reversed=f.git(['commit-tree',f.git(['rev-parse',parent+'^{tree}']).trim(),
    '-p',main,'-p',f.b,'-m','same tree, opposite parents']).trim();
  assert.throws(()=>f.plan(main,reversed,main),RangeError);
  f.git(['checkout','-q','current']);
  f.git(['merge','--no-ff','-qm','update target',parent]);
  const child=f.plan(parent,f.revision(),main);
  assert.deepEqual(child.coverage.segments,original.coverage.segments);
  assert.deepEqual(child.manifest.fresh,['reader']);
  assert.match(child.diff,/\+updated/);
  assert.ok(!child.diff.includes('upstream'));
});

test('overlapping changes and hand-edited synchronization trees cannot certify prior work',t=>{
  const f=fixture(t);
  const main=advanceMain(f);
  f.git(['checkout','-q',f.branch]);
  f.git(['merge','--no-ff','--no-commit',main]);
  f.write('injected','added while merging\n');
  const contaminated=f.commit('include an unrelated edit in the sync');
  assert.throws(()=>f.plan(main,contaminated,main), RangeError);

  // Both sides independently produce the same blob. Git can merge without a
  // textual conflict, but main touched a covered path.
  const moved=advanceMain(f,'reader','old\n');
  f.git(['checkout','-qb','overlap',f.b]);
  const overlap=syncMain(f,'overlap');
  assert.throws(()=>f.plan(moved,overlap,moved), RangeError);
});

test('successive disjoint main advances each contribute exactly one verified sync',t=>{
  const f=fixture(t);
  const firstMain=advanceMain(f);
  const first=syncMain(f);
  const main=advanceMain(f,'tooling','updated upstream\n');
  const parent=syncMain(f);
  f.git(['checkout','-q','current']);
  f.git(['merge','--no-ff','-qm','update child',parent]);
  const head=f.revision();
  const proof=integrationReceipt(f.plan(parent,head,main).coverage);
  assert.deepEqual(proof.syncs,[
    {merge:first,base:f.b,head:firstMain,previous:f.main},
    {merge:parent,base:first,head:main,previous:firstMain},
  ]);
  const refs={main,base:parent,head,branch:f.branch};
  assert.ok(verifyIntegrationCoverage(proof,refs,f.read,f.git));
  assert.equal(verifyIntegrationCoverage({...proof,syncs:proof.syncs.slice(1)},refs,f.read,f.git),false);
  assert.equal(verifyIntegrationCoverage({...proof,syncs:[...proof.syncs].reverse()},refs,f.read,f.git),false);
});

test('a child reviewed after a sync can certify the next child only with the original evidence and sync lineage',t=>{
  const f=fixture(t);
  const original=integrationReceipt(f.plan(f.b,f.head).coverage);
  assert.equal(original.version,1);
  const main=advanceMain(f);
  const parent=syncMain(f);
  f.git(['checkout','-q','current']);
  f.git(['merge','-q','--no-ff','-m','update target',parent]);
  const head=f.revision();
  const synchronized=integrationReceipt(f.plan(parent,head,main).coverage);
  assert.equal(synchronized.version,2);
  const sync={merge:parent,base:f.b,head:main,previous:f.main};
  assert.deepEqual(synchronized.syncs,[sync]);
  assert.deepEqual(synchronized.segments,original.segments);
  const first={main,base:parent,head,branch:f.branch};
  const current=(proof,options)=>verifyIntegrationCoverage(proof,options,f.read,f.git);
  assert.equal(current(synchronized,first),true);
  assert.equal(current(original,first),false);
  const sameTree=f.git(['commit-tree',f.git(['rev-parse',head+'^{tree}']).trim(),'-p',head,'-m','same product tree']).trim();
  assert.equal(current(synchronized,{...first,head:sameTree}),false);

  f.git(['checkout','-q',f.branch]);
  f.git(['merge','-q','--no-ff','-m','integrate reviewed child',head]);
  const nextBase=f.revision();
  f.receipts.set(nextBase,{base:parent,head,merge:nextBase,pr:3,main,
    comment:3,run:'124',fingerprint:'3',summary:'verified',nested:synchronized});
  f.git(['checkout','-qb','fourth']);
  f.write('feature','another change\n');
  const fourth=f.commit('next child');
  const next={main,base:nextBase,head:fourth,branch:f.branch};
  const evidence=f.plan(nextBase,fourth,main).coverage;
  const proof=integrationReceipt(evidence);
  assert.deepEqual(evidence.segments.map(r=>r.pr),[1,2,3]);
  assert.equal(current(proof,next),true);
  assert.equal(current({...proof,syncs:[sync,sync]},next),false);
  assert.equal(current({...proof,syncs:[{...sync,base:main,head:f.b}]},next),false);
  assert.equal(current({...proof,segments:[...proof.segments,proof.segments.at(-1)]},next),false);
  f.receipts.get(f.a).fingerprint='changed';
  assert.equal(current(proof,next),false);
  f.receipts.get(f.a).fingerprint='f';
  f.receipts.get(nextBase).nested={...synchronized,digest:'0'.repeat(64)};
  assert.equal(current(proof,next),false);
  f.receipts.get(nextBase).nested=synchronized;
  // The latest main now touches code covered by the previous review. The
  // already issued proof cannot verify with these new inputs.
  const changed=advanceMain(f,'reader','different on main\n');
  assert.throws(()=>f.plan(nextBase,fourth,changed),RangeError);
});
