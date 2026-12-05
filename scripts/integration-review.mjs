// Opt-in review of a first-parent stack. A merged child can account for only its
// exact, authenticated range. The current reviewer assesses the integration.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const integrationMarker = '<!-- dot-link-integration-review:v1 -->';
export const wantsIntegration = (issue, pr) => !!pr && issue.body?.split(/\r?\n/).includes(integrationMarker) &&
  pr.head?.repo?.full_name === 'YusukeIt0/dot-link' && pr.base?.repo?.full_name === pr.head.repo.full_name;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const maxSegments = 12;
const limit = message => { throw new RangeError(message); };
class PatchCapacityError extends RangeError {}
const gitCommand = args => execFileSync('git', args, {encoding:'utf8', maxBuffer:500_001, timeout:45_000});
const diffOptions = ['--no-ext-diff','--no-textconv','--no-renames'];

export function integrationInputs({main, base, head, branch}, readReceipt, git = gitCommand) {
  if (![main, base, head].every(sha) || typeof branch !== 'string' || !branch) throw new Error('Invalid pinned integration refs');
  const child = base !== main;
  function bounded(args) {
    try { return git(args); } catch (e) {
      if (e.code === 'ENOBUFS') throw new PatchCapacityError('Integration input exceeds its budget');
      throw e;
    }
  }
  function sharedAncestor(a,b) {
    let value;
    try {
      value = git(['merge-base','--all',a,b]).trim();
    } catch (error) {
      // Exit 1 is Git's no-common-ancestor result. A valid SHA outside the
      // shallow fetch is a missing object. Preserve other Git failures.
      if (error.status===1 || (error.status===128 &&
          /not a valid (?:commit|object) name|bad object/i.test(String(error.stderr)))) {
        limit('No common ancestor in the bounded history. Update the stack on current main.');
      }
      throw error;
    }
    if (!sha(value)) limit('A unique integrated merge base is required');
    return value;
  }
  function paths(a,b) {
    const raw = bounded(['diff',...diffOptions,'--name-only','-z',a,b,'--']);
    if (!raw) return [];
    if (!raw.endsWith('\0') || raw.includes('\uFFFD')) limit('Cannot identify all path bytes');
    const names = raw.slice(0,-1).split('\0');
    if (names.length > 500) limit('Too many paths to identify exactly');
    return names;
  }
  function patch(a,b,files) {
    if (files?.length === 0) return '';
    const text = bounded(['--literal-pathspecs','diff',...diffOptions,'--full-index','--binary',a,b,'--',...(files??[])]);
    // A binary replacement cannot be characterized from opaque binary patch text.
    if (text.includes('\nGIT binary patch\n') || text.includes('\uFFFD')) limit('Patch exceeds readable input');
    if (Buffer.byteLength(text)>500_000) throw new PatchCapacityError('Patch exceeds readable input');
    return text;
  }
  const tip = child ? base : head;
  if (child && sharedAncestor(head,base) !== base) limit('The head must include its pinned target');
  const common = sharedAncestor(main,tip);
  // An upstream merge changes the DAG merge-base but leaves the original
  // feature baseline and historical receipt ranges on the first-parent line.
  const chain = git(['rev-list','--first-parent','--reverse','--parents','--max-count=33',common+'..'+tip])
    .trim().split('\n').filter(Boolean).map(line => line.split(' '));
  if (!chain.length || chain.length>32) limit('First-parent chain outside the bounded range');
  const anchor = chain[0][1];
  if (!sha(anchor) || sharedAncestor(anchor,common)!==anchor) limit('Unverified first-parent baseline');
  const syncs = [], synchronized = new Map(), upstreamFiles = new Set(), featureFiles = new Set();
  const appliedUpstream = [];
  let lastMain = anchor;
  if (anchor!==common) {
    const mainHistory = git(['rev-list','--first-parent','--max-count=193',main]).trim().split('\n');
    const original = mainHistory.indexOf(anchor);
    if (original<0) limit('First-parent main baseline outside the bounded range');
    const rawDelta = (a,b) => bounded(['diff',...diffOptions,'--no-abbrev','--raw','-z',a,b,'--']);
    let position = original;
    for (const [merge,parent,second,...extra] of chain) {
      if (extra.length) limit('Expected at most two parents on a synchronized feature');
      const next = mainHistory.indexOf(second);
      if (next<0) {
        for (const name of paths(parent,merge)) featureFiles.add(name);
        continue;
      }
      if (next>=position || sharedAncestor(parent,second)!==lastMain ||
          rawDelta(lastMain,second)!==rawDelta(parent,merge)) {
        limit('Upstream sync must preserve both parent trees without conflict resolution');
      }
      const changed = paths(lastMain,second);
      // Raw deltas bind every old/new blob, file mode and path (including
      // deletions). The same path bytes were checked by paths(lastMain,second).
      changed.forEach(name=>upstreamFiles.add(name));
      appliedUpstream.push({merge,paths:changed});
      const sync = {merge,base:parent,head:second,previous:lastMain};
      syncs.push(sync);
      synchronized.set(merge,sync);
      position = next;
      lastMain = second;
    }
    if (lastMain!==common) limit('Upstream history is not a verified first-parent sync');
  }
  const outstanding = paths(lastMain,main);
  outstanding.forEach(name=>upstreamFiles.add(name));
  // The reviewer already has pinned main. Only unapplied drift belongs in
  // the main-to-base patch; verified upstream merges are provenance.
  const upstreamPatch = patch(main,lastMain,outstanding);
  const upstream = [...upstreamFiles];
  const segments = [], owners = new Map();
  let frontier = anchor;
  const priorSyncs = [];
  // A trailing upstream sync must never become the final fresh product layer.
  const lastProduct = chain.findLastIndex(([merge])=>!synchronized.has(merge));
  for (const [merge,parent,second,...extra] of child ? chain : chain.slice(0,lastProduct)) {
    if (parent!==frontier || !sha(second) || extra.length) break;
    if (synchronized.has(merge)) {
      priorSyncs.push(synchronized.get(merge));
      frontier=merge;
      continue;
    }
    if (segments.length === maxSegments) limit('Too many child reviews');
    const range = {merge,base:parent,head:second,branch};
    const receipt = readReceipt(range);
    if (!receipt || !nestedCovered(receipt,segments,branch,priorSyncs)) break;
    if (!sha(receipt.main) || sharedAncestor(receipt.main,main)!==receipt.main ||
        sharedAncestor(receipt.main,anchor)!==anchor) limit('Source review belongs to another main history');
    for (const name of paths(parent,merge)) owners.set(name,[...(owners.get(name)??[]),receipt.pr]);
    segments.push(receipt);
    frontier = merge;
  }
  if (!segments.length) limit('No authenticated child coverage');
  const residualPaths = paths(frontier,tip);
  const changedPaths = paths(child ? base : frontier,head);
  if (child) for (const name of changedPaths) featureFiles.add(name);
  const productPaths = syncs.length ? featureFiles : new Set([...owners.keys(),...residualPaths,...changedPaths]);
  if (upstream.some(name=>productPaths.has(name))) limit('Main changed a covered or pending path');
  const residual = residualPaths.filter(name=>!upstreamFiles.has(name));
  const fresh = changedPaths.filter(name=>!upstreamFiles.has(name));
  const affected = new Set([...residual,...fresh]);
  const shared = [...owners].filter(([name,layers]) => layers.length>1 || affected.has(name)).map(([name])=>name);
  const baseFiles = new Set([...outstanding,...(child ? residual : [])]);
  if (baseFiles.size>50 || (child && fresh.length>50)) limit('Integration layer exceeds its file budget');
  const baseContext = upstreamPatch + (child ? patch(frontier,base,residual) : '');

  // Only uncovered first-parent history may determine placement. Every selected
  // file still carries its complete frontier-to-head patch, including overlaps.
  function* partitions() {
    if (child || fresh.length<=50) {
      yield {earlier:[],later:fresh};
      return;
    }
    const tried = new Set();
    for (let i=lastProduct;i>=0;i--) {
      const [merge,parent] = chain[i];
      if (merge===frontier) break;
      if (synchronized.has(merge)) continue;
      const suffix = new Set(paths(parent,head));
      const earlier = fresh.filter(name=>!suffix.has(name));
      const later = fresh.filter(name=>suffix.has(name));
      if (!later.length || later.length>50 || baseFiles.size+earlier.length>50) continue;
      const key = JSON.stringify(later);
      if (tried.has(key)) continue;
      tried.add(key);
      yield {earlier,later};
    }
  }

  function attach(buckets, item) {
    const {name,contents,size} = item;
    const available = buckets.filter(b=>(b.files.has(name) || b.files.size<50) && b.bytes+size<=500_000)
      .sort((a,b)=>Number(b.files.has(name))-Number(a.files.has(name)) || a.bytes-b.bytes);
    const destination = available[0];
    if (!destination) return false;
    destination.parts.push(contents);destination.included.push(name);
    destination.bytes+=size;destination.files.add(name);
    return true;
  }
  const auxiliary = name=>/^(tests?\/|docs\/)|\.(md|mdx)$/.test(name);
  const sharedNames = new Set(shared);
  const supporting = [...owners.keys()].filter(name=>!sharedNames.has(name)).sort();
  const required = [...shared,...supporting.filter(name=>!auxiliary(name))];
  const capacityError = () => new RangeError('Cannot fit the complete integrated implementation. Narrow the uncovered change or review a smaller complete range.');
  // Changing the boundary only moves whole patches. Check the combined size
  // once, and reuse the mandatory patches when a later placement is tried.
  let requiredItems;
  function mandatoryPatches(freshBytes) {
    if (requiredItems) return requiredItems;
    const items = [];
    let bytes = freshBytes;
    for (const name of required) {
      const contents = patch(anchor,frontier,[name]);
      if (!contents) continue;
      const size = Buffer.byteLength(contents);
      bytes+=size;
      if (items.length===100 || bytes>1_000_000) throw capacityError();
      items.push({name,contents,size});
    }
    requiredItems = items;
    return items;
  }

  function chooseInputs() {
    let lastLimit;
    for (const {earlier,later} of partitions()) {
      const firstFiles = new Set([...baseFiles,...earlier]);
      let baseDiff,diff;
      try {
        baseDiff = baseContext + patch(frontier,head,earlier);
        diff = patch(child ? base : frontier,head,later);
        if (!diff.trim()) limit('Empty current review or oversized integration context');
        if (Buffer.byteLength(baseDiff)>500_000) throw new PatchCapacityError('Empty current review or oversized integration context');
      } catch (error) {
        if (!(error instanceof PatchCapacityError)) throw error;
        lastLimit=error;
        continue;
      }
      const items = mandatoryPatches(Buffer.byteLength(baseDiff)+Buffer.byteLength(diff));
      const newBuckets = () => [
        {files:new Set(firstFiles),bytes:Buffer.byteLength(baseDiff),parts:[],included:[]},
        {files:new Set(later),bytes:Buffer.byteLength(diff),parts:[],included:[]},
      ];
      let buckets = newBuckets();
      if (!items.every(item=>attach(buckets,item))) {
        buckets=newBuckets();
        if (!items.slice().sort((a,b)=>a.size-b.size).every(item=>attach(buckets,item))) {
          lastLimit = capacityError();
          continue;
        }
      }
      return {baseDiff,diff,buckets,freshInBase:earlier};
    }
    if (lastLimit) throw lastLimit;
    limit('Integration layer exceeds its file budget');
  }
  const {baseDiff,diff,buckets,freshInBase} = chooseInputs();
  // Process optional evidence once, after every required patch has a home.
  const omitted = [];
  for (const name of supporting.filter(auxiliary)) {
    const contents = patch(anchor,frontier,[name]);
    if (contents && !attach(buckets,{name,contents,size:Buffer.byteLength(contents)})) omitted.push(name);
  }
  const attachments = buckets.map(b=>b.parts.join(''));
  const coveredMerges = new Set([...segments.map(s=>s.merge),...synchronized.keys()]);
  const freshMerges = chain.filter(line=>line.length===3 && !coveredMerges.has(line[0]))
    .map(([merge,base,head])=>({merge,base,head}));
  const coverage = {version:1,branch,main,base,head,anchor,frontier,segments,
    ...(syncs.length ? {syncs} : {}),...(freshMerges.length ? {freshMerges} : {})};
  const manifest = {prior: Object.fromEntries(owners),upstream,shared,residual:child?residual:[],fresh,
    ...(freshInBase.length ? {freshInBase} : {}),
    ...(appliedUpstream.length ? {appliedUpstream,outstandingUpstream:outstanding} : {}),
    attachments:buckets.map(b=>b.included),priorEvidenceOnly:omitted,
    bytes:{context:buckets[0].bytes,change:buckets[1].bytes}};
  if (Buffer.byteLength(JSON.stringify(manifest))>32_000) limit('Oversized integration file map');
  return {baseDiff,diff,coverage,manifest,attachments};
}

export function integrationReceipt(coverage) {
  const {branch, main, base, head, segments, syncs} = coverage;
  const ranges = segments.map(({merge,base,head})=>({merge,base,head}));
  if (syncs?.length) return {version:2,branch,main,base,head,segments:ranges,syncs,digest:digest({segments,syncs})};
  return {version:1,branch,segments:ranges,digest:digest(segments)};
}

export function validIntegrationReceipt(proof) {
  if (!proof || ![1,2].includes(proof.version) || !proof.branch || typeof proof.branch!=='string' ||
      !/^[a-f0-9]{64}$/.test(proof.digest) || !Array.isArray(proof.segments) ||
      !proof.segments.length || proof.segments.length>maxSegments) return false;
  const range = (r,keys) => r && Object.keys(r).length===keys.length && keys.every(k=>sha(r[k]));
  if (!proof.segments.every(r=>range(r,['merge','base','head']))) return false;
  if (proof.version===1) return Object.keys(proof).length===4;
  return Object.keys(proof).length===8 && [proof.main,proof.base,proof.head].every(sha) && Array.isArray(proof.syncs) && proof.syncs.length>0 &&
    proof.syncs.length+proof.segments.length<=32 && proof.syncs.every(r=>range(r,['merge','base','head','previous']));
}

// Nested proofs refer only to the already authenticated first-parent prefix.
function nestedCovered(receipt, prefix, branch, syncs=[]) {
  const proof = receipt.nested;
  if (!proof) return true;
  if (!validIntegrationReceipt(proof) || proof.branch!==branch) return false;
  if (proof.version===1) return coverageCurrent(proof,
    r=>prefix.find(p=>p.merge===r.merge && p.head===r.head && p.base===r.base),true);
  const sources = prefix.slice(0,proof.segments.length);
  return sameReceipt(integrationReceipt({branch,main:receipt.main,base:receipt.base,head:receipt.head,
    segments:sources,syncs:syncs.slice(0,proof.syncs.length)}),proof);
}

function sameReceipt(a,b) {
  // JSON property order is not part of the public receipt format.
  const rangesEqual = (xs,ys,fields) => xs.length===ys.length && xs.every((x,i)=>fields.every(k=>x[k]===ys[i][k]));
  return a.version===b.version && a.branch===b.branch && a.digest===b.digest &&
    rangesEqual(a.segments,b.segments,['merge','base','head']) &&
    (a.version===1 || (a.main===b.main && a.base===b.base && a.head===b.head &&
      rangesEqual(a.syncs,b.syncs,['merge','base','head','previous'])));
}

export function coverageCurrent(proof, readReceipt, prefixVerified=false) {
  if (!validIntegrationReceipt(proof) || proof.version!==1) return false;
  const current = [];
  for (const range of proof.segments) {
    if (current.length && current.at(-1).merge!==range.base) return false;
    const certified = readReceipt({...range,branch:proof.branch});
    if (!certified || (!prefixVerified && !nestedCovered(certified,current,proof.branch))) return false;
    current.push(certified);
  }
  return digest(current)===proof.digest;
}

// Intake, report and the local read-only merge gate run in separate checkouts.
// Rebuild the plan at their independently obtained live, immutable refs. Never
// trust a supplied sync or a version-one proof that omitted a required sync.
export function verifyIntegrationCoverage(proof, refs, readReceipt, git) {
  if (!validIntegrationReceipt(proof) || proof.branch!==refs.branch ||
      ![refs.main,refs.base,refs.head].every(sha)) return false;
  function verify(run) {
    try { return sameReceipt(integrationReceipt(integrationInputs(refs,readReceipt,run).coverage),proof); }
    catch (error) {
      if (error instanceof RangeError) return false;
      throw error;
    }
  }
  if (git) return verify(git);
  const directory = mkdtempSync(join(tmpdir(),'dot-link-review-'));
  const run = args => execFileSync('git',['-C',directory,'-c','core.hooksPath=/dev/null',...args],
    {encoding:'utf8',maxBuffer:500_001,timeout:60_000,stdio:['ignore','pipe','pipe']});
  try {
    run(['init','--bare','--quiet']);
    run(['fetch','--no-tags','--no-recurse-submodules','--depth=192','https://github.com/YusukeIt0/dot-link.git',
      ...new Set([refs.main,refs.base,refs.head])]);
    return verify(run);
  } finally { rmSync(directory,{recursive:true,force:true}); }
}

// Keep every path and association when the full evidence fits but repeated
// filenames push the file map over the combined review-context budget.
export function integrationContext(context, {coverage,manifest}) {
  const full = {...context,integration:{coverage,manifest}};
  if (reviewContextLimit(full)!=='integration_metadata') return full;
  const indices = new Map();
  function index(path) {
    if (!indices.has(path)) indices.set(path,indices.size);
    return indices.get(path);
  }
  const paths = names => names.map(index);
  const indexed = {...manifest,
    prior:Object.fromEntries(Object.entries(manifest.prior).map(([name,owners])=>[index(name),owners])),
    attachments:manifest.attachments.map(paths)};
  for (const field of ['upstream','shared','residual','fresh','freshInBase','priorEvidenceOnly','outstandingUpstream']) {
    if (manifest[field]) indexed[field]=paths(manifest[field]);
  }
  if (manifest.appliedUpstream) {
    indexed.appliedUpstream=manifest.appliedUpstream.map(entry=>({...entry,paths:paths(entry.paths)}));
  }
  indexed.pathTable=[...indices.keys()];
  const compact = {...context,integration:{coverage,manifest:indexed}};
  return reviewContextLimit(compact) ? full : compact;
}

// Distinguish an oversized acceptance context from one that fits until the
// integration file map and verified ranges are attached.
export function reviewContextLimit(context) {
  if (Buffer.byteLength(JSON.stringify(context))<=60_000) return;
  const {integration,...evidence}=context;
  return integration && Buffer.byteLength(JSON.stringify(evidence))<=60_000 ? 'integration_metadata' : 'evidence';
}
