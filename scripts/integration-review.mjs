// Opt-in review of a first-parent stack. A merged child can account for only its
// exact, authenticated range. The current reviewer assesses the integration.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';

export const integrationMarker = '<!-- dot-link-integration-review:v1 -->';
export const wantsIntegration = (issue, pr) => !!pr && issue.body?.split(/\r?\n/).includes(integrationMarker) &&
  pr.head?.repo?.full_name === 'YusukeIt0/dot-link' && pr.base?.repo?.full_name === pr.head.repo.full_name;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const maxSegments = 12;
const limit = message => { throw new RangeError(message); };
const gitCommand = args => execFileSync('git', args, {encoding:'utf8', maxBuffer:500_001, timeout:45_000});
const diffOptions = ['--no-ext-diff','--no-textconv','--no-renames'];

export function integrationInputs({main, base, head, branch}, readReceipt, git = gitCommand) {
  if (![main, base, head].every(sha) || typeof branch !== 'string' || !branch) throw new Error('Invalid pinned integration refs');
  const child = base !== main;
  function bounded(args) {
    try { return git(args); } catch (e) {
      if (e.code === 'ENOBUFS') limit('Integration input exceeds its budget');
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
    if (text.includes('\nGIT binary patch\n') || text.includes('\uFFFD') || Buffer.byteLength(text)>500_000) limit('Patch exceeds readable input');
    return text;
  }
  const tip = child ? base : head;
  if (child && sharedAncestor(head,base) !== base) limit('The head must include its pinned target');
  const anchor = sharedAncestor(main,tip);
  const chain = git(['rev-list','--first-parent','--reverse','--parents','--max-count=33',anchor+'..'+tip]).trim().split('\n').filter(Boolean);
  if (!chain.length || chain.length>32) limit('First-parent chain outside the bounded range');
  const segments = [], owners = new Map();
  let frontier = anchor;
  // Reassess at least the last layer of a final integration, even if it already
  // has a child review. Later direct commits and merge resolutions are raw input.
  for (const line of child ? chain : chain.slice(0,-1)) {
    const [merge,parent,second,...extra] = line.split(' ');
    if (parent!==frontier || !sha(second) || extra.length) break;
    if (segments.length === maxSegments) limit('Too many child reviews');
    const range = {merge,base:parent,head:second,branch};
    const receipt = readReceipt(range);
    if (!receipt || !nestedCovered(receipt,segments,branch)) break;
    if (!sha(receipt.main) || sharedAncestor(receipt.main,main)!==receipt.main ||
        sharedAncestor(receipt.main,anchor)!==anchor) limit('Source review belongs to another main history');
    for (const name of paths(parent,merge)) owners.set(name,[...(owners.get(name)??[]),receipt.pr]);
    segments.push(receipt);
    frontier = merge;
  }
  if (!segments.length) limit('No authenticated child coverage');
  const upstream = paths(anchor,main);
  const residual = paths(frontier,tip);
  const fresh = paths(child ? base : frontier,head);
  const affected = new Set([...residual,...fresh]);
  const shared = [...owners].filter(([name,layers]) => layers.length>1 || affected.has(name)).map(([name])=>name);
  // Changes made on main after the original branching point are shown in full.
  // Overlapping upstream paths need reconciliation on a freshly based stack.
  if (upstream.some(path => owners.has(path) || affected.has(path))) limit('Main changed a covered or pending path');
  const baseFiles = new Set([...upstream,...(child ? residual : [])]);
  if (baseFiles.size>50 || fresh.length>50) limit('Integration layer exceeds its file budget');
  const baseParts = [patch(main,anchor,upstream)];
  if (child) baseParts.push(patch(frontier,base,residual));
  const baseDiff = baseParts.join('');
  const diff = patch(child ? base : frontier,head,fresh);
  if (!diff.trim() || Buffer.byteLength(baseDiff)>500_000) limit('Empty current review or oversized integration context');
  // Keep previously certified code available for cross-file reasoning. Attach
  // an earlier change to the same layer as its fresh change when possible.
  const buckets = [
    {files:baseFiles,bytes:Buffer.byteLength(baseDiff),parts:[],included:[]},
    {files:new Set(fresh),bytes:Buffer.byteLength(diff),parts:[],included:[]},
  ];
  const auxiliary = name=>/^(tests?\/|docs\/)|\.(md|mdx)$/.test(name);
  const supporting = [...owners.keys()].filter(name=>!shared.includes(name))
    .sort((a,b)=>Number(auxiliary(a))-Number(auxiliary(b)) || (a<b?-1:1));
  const omitted = [];
  for (const name of [...shared,...supporting]) {
    const available = buckets.filter(b=>b.files.has(name) || b.files.size<50).sort((a,b)=>Number(b.files.has(name))-Number(a.files.has(name)) || a.bytes-b.bytes);
    const contents = patch(anchor,frontier,[name]);
    if (!contents) continue;
    const size = Buffer.byteLength(contents);
    const destination = available.find(b=>b.bytes+size<=500_000);
    if (!destination) {
      // The reviewer needs the actual runtime and contract changes, including
      // the producers and consumers introduced by separate child PRs.
      if (shared.includes(name) || !auxiliary(name)) limit('Cannot fit the complete integrated implementation');
      omitted.push(name);
      continue;
    }
    destination.parts.push(contents);destination.included.push(name);
    destination.bytes+=size;destination.files.add(name);
  }
  const attachments = buckets.map(b=>b.parts.join(''));
  const coverage = {version:1,branch,main,base,head,anchor,frontier,segments};
  const manifest = {prior: Object.fromEntries(owners),upstream,shared,residual:child?residual:[],fresh,
    attachments:buckets.map(b=>b.included),priorEvidenceOnly:omitted,
    bytes:{context:buckets[0].bytes,change:buckets[1].bytes}};
  if (Buffer.byteLength(JSON.stringify(manifest))>32_000) limit('Oversized integration file map');
  return {baseDiff,diff,coverage,manifest,attachments};
}

export function integrationReceipt(coverage) {
  return {version:1,branch:coverage.branch,segments:coverage.segments.map(({merge,base,head})=>({merge,base,head})),
    digest:digest(coverage.segments)};
}

// A child can itself have used integration coverage. Every dependency of that
// receipt must already be in this authenticated prefix. No recursive API walk.
function nestedCovered(receipt, prefix, branch) {
  if (!receipt.nested) return true;
  if (receipt.nested.branch!==branch) return false;
  return coverageCurrent(receipt.nested,
    r=>prefix.find(p=>p.merge===r.merge && p.head===r.head && p.base===r.base),true);
}

export function coverageCurrent(proof, readReceipt, prefixVerified=false) {
  if (proof?.version!==1 || typeof proof.branch!=='string' || !Array.isArray(proof.segments) ||
      !proof.segments.length || proof.segments.length>maxSegments) return false;
  const current = [];
  for (const range of proof.segments) {
    if (![range.merge,range.base,range.head].every(sha) || (current.length && current.at(-1).merge!==range.base)) return false;
    const certified = readReceipt({...range,branch:proof.branch});
    if (!certified || (!prefixVerified && !nestedCovered(certified,current,proof.branch))) return false;
    current.push(certified);
  }
  return digest(current)===proof.digest;
}

// Distinguish an oversized acceptance context from one that fits until the
// integration file map and verified ranges are attached.
export function reviewContextLimit(context) {
  if (Buffer.byteLength(JSON.stringify(context))<=60_000) return;
  const {integration,...evidence}=context;
  return integration && Buffer.byteLength(JSON.stringify(evidence))<=60_000 ? 'integration_metadata' : 'evidence';
}
