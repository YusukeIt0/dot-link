import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {coverageCurrent,integrationInputs,integrationMarker,integrationReceipt,reviewContextLimit,wantsIntegration} from '../scripts/integration-review.mjs';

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
  const read=r=>receipts.get(r.merge)??null;
  const plan=(base,sha,at=main)=>integrationInputs({main:at,base,head:sha,branch},read,git);
  return {git,main,a,b,head,receipts,plan,read,write,commit,branch};
}
test('an exact prior range is traceable and overlapping and fresh code is reassessed',t=>{
  const f=fixture(t),p=f.plan(f.b,f.head);
  assert.deepEqual(p.coverage.segments.map(x=>x.pr),[1,2]);
  assert.deepEqual(p.manifest.fresh,['reader']);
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
