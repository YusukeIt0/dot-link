import {validateTriage, planLabels} from './review-labels.mjs';
import {execFileSync} from 'node:child_process';
import {appendFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {latestReceipt, assertReviewRun} from './review-receipt.mjs';
import {collectPriorReviews} from './review-provenance.mjs';
import {publicReviewDecision} from './review-quota.mjs';
import {marker as watchMarker} from './check-pinned-runtimes.mjs';
import {hash, reviewInput, acceptanceMarker, acceptanceFromComments, trustedUser, dependencyBot, gatherContext, validateAssessment, acceptanceBlockers, scopeRevision, reviewDiscussion, authenticateComments, commentRevisionQuery} from './review-evidence.mjs';

import {integrationInputs, integrationReceipt, verifyIntegrationCoverage, wantsIntegration, reviewContextLimit, integrationContext} from './integration-review.mjs';
import {readIntegrationReceipt} from './integration-review-receipt.mjs';

const repo = process.env.GITHUB_REPOSITORY;
if (repo !== 'YusukeIt0/dot-link') throw new Error('This workflow is restricted to public Dot Link');
const mode = process.argv[2];
const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const number = String(process.env.ITEM_NUMBER || event.issue?.number || event.pull_request?.number || event.inputs?.item_number || '');
if (!/^[1-9]\d{0,8}$/.test(number)) throw new Error('Expected a positive issue or PR number');
const root = `repos/${repo}`;
const endpoint = `${root}/issues/${number}`;
const gh = args => execFileSync('gh', args, {encoding: 'utf8', maxBuffer: 3_000_000});
const get = path => JSON.parse(gh(['api', path]));
const send = (path, body, method = 'POST') => JSON.parse(execFileSync('gh', ['api', path, '-X', method, '--input', '-'], {
  input: JSON.stringify(body), encoding: 'utf8', maxBuffer: 3_000_000,
  env: {...process.env, GH_TOKEN: process.env.REVIEW_WRITE_TOKEN},
}) || 'null');
const output = (key, value) => appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
const marker = '<!-- dot-link-opus-review:v1 -->';
const botId = process.env.REVIEW_BOT_ID || '';
if (!/^[1-9]\d*$/.test(botId)) throw new Error('Configure the dotsweeper bot identity for every review stage');
if (['intake', 'report'].includes(mode) && !process.env.REVIEW_WRITE_TOKEN) {
  throw new Error('Configure the dotsweeper bot identity and publishing credential');
}
const owned = row => String(row.user?.id) === botId && row.user?.login === 'dotsweeper[bot]' && row.user?.type === 'Bot' && row.body?.startsWith(marker);
function integrationRefs(s) {
  return {main:s.data.main,base:s.data.base?.sha ?? s.data.main,head:s.data.head,branch:s.data.base?.ref ?? s.pr.head.ref};
}
function readSegment(range, onVerifiedAcceptance) {
  return readIntegrationReceipt(range, {
    api: path => get(`${root}/${path}`),
    pages: path => JSON.parse(gh(['api', `${root}/${path}`, '--paginate', '--slurp'])).flat(),
    readNode: id => JSON.parse(gh(['api','graphql','-f',`query=${commentRevisionQuery}`,'-F',`id=${id}`])).data.node,
    botId,onVerifiedAcceptance,
  });
}
function comments() {
  const pages = JSON.parse(gh(['api', `${endpoint}/comments?per_page=100`, '--paginate', '--slurp']));
  return authenticateComments(pages.flat(), id => JSON.parse(gh(['api', 'graphql', '-f',
    `query=${commentRevisionQuery}`, '-F', `id=${id}`])).data.node, botId);
}
function snapshot() {
  const issue = get(endpoint);
  const pr = issue.pull_request ? get(`${root}/pulls/${number}`) : null;
  const reason = issue.locked ? 'The item is locked.'
    : issue.state !== 'open' ? (pr?.merged ? 'The PR was merged.' : 'The item was closed.')
    : pr?.draft ? 'The PR was converted to draft.'
    : pr && (pr.state !== 'open' || pr.base.repo?.full_name !== repo) ? 'The PR is no longer open against this repository.' : '';
  const rows = comments();
  if (reason) return {issue, pr, rows, reason};
  const main = get(`${root}/commits/main`).sha;
  const base = pr && pr.base.ref !== 'main'
    ? {ref: pr.base.ref, sha: get(`${root}/commits/${encodeURIComponent(pr.base.ref)}`).sha} : undefined;
  const priorReviews = pr && collectPriorReviews(pr, rows, path => get(`${root}/${path}`), path =>
    JSON.parse(gh(['api', `${root}/${path}`, '--paginate', '--slurp'])).flat(), id =>
    JSON.parse(gh(['api', 'graphql', '-f', `query=${commentRevisionQuery}`, '-F', `id=${id}`])).data.node, botId);
  const scope = pr && scopeRevision(rows, pr.head.sha, path => get(`${root}/${path}`), path =>
    JSON.parse(gh(['api', `${root}/${path}`, '--paginate', '--slurp'])).flat(), priorReviews);
  const feedback = pr && reviewDiscussion(pr.number, path => JSON.parse(gh(['api', `${root}/${path}`, '--paginate', '--slurp'])).flat());
  const data = reviewInput(issue, pr, main, rows, base, scope, feedback);
  const fingerprint = hash(data);
  return {issue, pr, rows, data, fingerprint, priorReviews};
}
function publish(rows, body) {
  const existing = rows.filter(owned).at(-1);
  const payload = {body: marker + '\n' + ownershipMarker + '\n' + body};
  const response = existing ? send(`${root}/issues/comments/${existing.id}`, payload, 'PATCH') : send(`${endpoint}/comments`, payload);
  console.log(`Review status: ${response.html_url}`);
}
const runUrl = `https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;
const owner = mode === 'intake' ? `${process.env.GITHUB_RUN_ID}:${process.env.GITHUB_RUN_ATTEMPT || '1'}` : process.env.REVIEW_OWNER;
if (!/^[1-9]\d*:[1-9]\d*$/.test(owner || '')) throw new Error('Missing review ownership token');
const ownershipMarker = `<!-- dot-link-review-owner:${owner} -->`;
const ownsRun = rows => rows.filter(owned).at(-1)?.body.includes(ownershipMarker);
const summary = body => appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + '\n');
const help = 'For another review, the author or a maintainer can comment `/dotlink review`.';
// Expected lifecycle transitions are dispositions, not infrastructure failures.
// Unexpected API/authentication errors deliberately propagate to Actions.
function disposition(s) {
  if (!ownsRun(s.rows)) return {state: 'Superseded', reason: 'Another run owns the review comment, or it was removed.'};
  if (s.reason) return {state: 'Skipped', reason: s.reason};
  if (s.fingerprint !== process.env.REVIEW_FINGERPRINT) return {state: 'Outdated', reason: 'The item, discussion, PR head, target branch or main changed during review.' +
    (Number(process.env.GITHUB_RUN_ATTEMPT || 1) > 1 ? ' Re-run failed jobs reuses the original intake input. Comment `/dotlink review` or choose Re-run all jobs for fresh intake.' : '')};
  return null;
}
function finishWithoutFindings(s, d) {
  const body = `## dotsweeper review · ${d.state}\n\n${d.reason} Findings and further label changes were withheld.\n\n[Run](${runUrl})\n\n${help}`;
  // No writes to a locked target or a comment claimed by another run.
  if (d.state !== 'Superseded' && !s.issue.locked && ownsRun(s.rows)) publish(s.rows, body);
  summary(body);
  console.log(`Review disposition: ${d.state}`);
}
class InvalidResult extends Error {}
class IncompleteIntegration extends InvalidResult {}
const actionsBot = {id: 41898282, login: 'github-actions[bot]'};
function watchIssueRequest(actor, s) {
  return actor.id === actionsBot.id && actor.login === actionsBot.login && !s.pr && s.issue.state === 'open' &&
    s.issue.user?.type === 'Bot' && s.issue.user?.id === actionsBot.id && typeof s.issue.body === 'string' && s.issue.body.startsWith(watchMarker);
}
function authorized(s) {
  const name = process.env.GITHUB_EVENT_NAME;
  const actor = event.sender;
  // A dependency bot may start review only for its own non-draft PR events.
  // The weekly pinned-runtime watch may request review of its own open tracking issue only (#368).
  if (actor?.type === 'Bot') return (name === 'workflow_dispatch' && watchIssueRequest(actor, s)) ||
    (name === 'pull_request_target' && dependencyBot(actor) && dependencyBot(s.issue.user)
    && ['opened', 'ready_for_review', 'synchronize'].includes(event.action));
  if (actor?.type !== 'User') return false;
  if (name === 'issue_comment') {
    const live = get(`${root}/issues/comments/${event.comment.id}`);
    const acceptanceUpdate = s.pr && trustedUser(actor) && live.body?.startsWith(acceptanceMarker);
    if (live.user?.id !== actor.id || (live.body !== '/dotlink review' && !acceptanceUpdate) || live.issue_url !== `https://api.github.com/${endpoint}`) return false;
    if (actor.id === s.issue.user.id) return true;
    const p = get(`${root}/collaborators/${encodeURIComponent(actor.login)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p.permission);
  }
  if (name === 'workflow_dispatch') {
    const p = get(`${root}/collaborators/${encodeURIComponent(actor.login)}/permission`);
    return ['admin', 'maintain', 'write'].includes(p.permission);
  }
  return (name === 'issues' && event.action === 'opened') ||
    (name === 'pull_request_target' && (['opened', 'ready_for_review'].includes(event.action) ||
      (event.action === 'synchronize' && trustedUser(actor) && (trustedUser(s.issue.user) || dependencyBot(s.issue.user)))));
}
// The per-item workflow queue serializes automatic requests. Preserve the
// existing publication owner before a redundant request can claim the comment.
function equivalentCompletedReview(s) {
  const name = process.env.GITHUB_EVENT_NAME;
  const automatic = name === 'pull_request_target' ||
    (name === 'issue_comment' && event.comment?.body?.startsWith(acceptanceMarker));
  if (!s.pr || !automatic || Number(process.env.GITHUB_RUN_ATTEMPT || 1) > 1) return null;
  let receipt;
  try { receipt = latestReceipt(s.rows, botId); } catch { return null; }
  if (receipt.head !== s.data.head || receipt.main !== s.data.main ||
      receipt.fingerprint !== s.fingerprint || JSON.stringify(receipt.base) !== JSON.stringify(s.data.base)) return null;
  // API failures fail intake without overwriting the completed comment.
  const run = get(`${root}/actions/runs/${receipt.runId}`);
  const jobs = JSON.parse(gh(['api', `${root}/actions/runs/${receipt.runId}/jobs?filter=latest&per_page=100`,
    '--paginate', '--slurp'])).flatMap(page => page.jobs);
  try { assertReviewRun(receipt, run, jobs); } catch { return null; }
  if (wantsIntegration(s.issue,s.pr) &&
      !verifyIntegrationCoverage(receipt.quality?.integration,integrationRefs(s),readSegment)) return null;
  return receipt;
}
// Public requests share durable daily bounds before the model or comment is claimed (docs/ai-review.md).
function publicQuota(s) {
  const name = process.env.GITHUB_EVENT_NAME, actor = event.sender;
  if (actor?.type !== 'User' || trustedUser(actor) || name === 'workflow_dispatch') return {allowed: true};
  const command = name === 'issue_comment';
  // Classify from what authorization accepted, never the original event body: a
  // public author's only authorized comment request is the live review command.
  // Non-authors are authorized only with write access, checked below.
  if (command && actor.id !== s.issue.user?.id) return {allowed: true};
  if (!command && !['issues', 'pull_request_target'].includes(name)) return {allowed: true};
  const permission = get(`${root}/collaborators/${encodeURIComponent(actor.login)}/permission`).permission;
  if (['admin', 'maintain', 'write'].includes(permission)) return {allowed: true};
  const since = encodeURIComponent('>=' + new Date(Date.now() - 86_400_000).toISOString());
  const request = command ? 'command' : name === 'pull_request_target' && event.action === 'ready_for_review' ? 'ready' : 'opened';
  return publicReviewDecision({request, item: s.issue, actor,
    isPublic: user => user?.type === 'User' && !trustedUser(user),
    listItems: page => get(`${root}/issues?state=all&sort=created&direction=desc&per_page=100&page=${page}`),
    listRequestRuns: page => get(`${root}/actions/workflows/claude-review.yml/runs?actor=${encodeURIComponent(actor.login)}&created=${since}&per_page=100&page=${page}`),
    listRunJobs: id => JSON.parse(gh(['api', `${root}/actions/runs/${id}/jobs?filter=latest&per_page=100`, '--paginate', '--slurp'])).flatMap(page => page.jobs ?? []),
    currentRunId: Number(process.env.GITHUB_RUN_ID),
    listTimeline: () => JSON.parse(gh(['api', `${endpoint}/timeline?per_page=100`, '--paginate', '--slurp'])).flat()});
}
function boundedInput(s) {
  const input = JSON.stringify(s.data, null, 2);
  if (Buffer.byteLength(input) > 150_000) throw new RangeError('The discussion exceeds the 150,000-byte review limit.');
  let diff = '';
  if (s.pr && !wantsIntegration(s.issue,s.pr)) {
    diff = gh(['api', `${root}/pulls/${number}`, '-H', 'Accept: application/vnd.github.diff']);
    if (!diff.trim()) throw new RangeError('The PR has no reviewable change.');
    if (Buffer.byteLength(diff)>500_000) throw new RangeError('The PR diff exceeds 500,000 bytes.');
    if (s.pr.changed_files>50) throw new RangeError('The PR changes more than 50 files.');
  }
  return {input, diff};
}
const safeText = value => {
  if (typeof value !== 'string' || value.length > 12_000) throw new InvalidResult('Invalid review text');
  if (/sk-ant-|gh[pousr]_[A-Za-z0-9]{15}|github_pat_|-----BEGIN .*PRIVATE KEY/.test(value)) throw new InvalidResult('Credential-like output withheld');
  return value.replace(/@/g, '@\u200b').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
};
function render(s) {
  const raw = process.env.REVIEW_JSON || '';
  if (Buffer.byteLength(raw) > 40_000) throw new InvalidResult('Oversized result');
  let result;
  try { result = JSON.parse(raw); } catch { throw new InvalidResult('Invalid JSON'); }
  if (!result || typeof result !== 'object') throw new InvalidResult('Invalid result');
  if (!Array.isArray(result.findings) || result.findings.length > 10) throw new InvalidResult('Invalid findings');
  let triage = null;
  if (!s.pr) {
    try { triage = validateTriage(result.triage, safeText); } catch { throw new InvalidResult('Invalid triage'); }
  }
  const files = s.pr ? new Set((wantsIntegration(s.issue,s.pr)
    ? JSON.parse(gh(['api',`${root}/pulls/${number}/files?per_page=100`,'--paginate','--slurp'])).flat()
    : get(`${root}/pulls/${number}/files?per_page=100`)).map(row => row.filename)) : null;
  const blocks = result.findings.map(f => {
    if (!f || !['high', 'medium', 'low'].includes(f.severity)) throw new InvalidResult('Invalid severity');
    // A PR finding names a changed file. Line 0 marks a file-level finding, such as
    // one about a deleted file, which has no new-side line (#505).
    if (s.pr && (!files.has(f.file) || !Number.isSafeInteger(f.line) || f.line < 0)) throw new InvalidResult('Invalid PR finding location');
    return `### ${f.severity}: ${safeText(f.title)}\n\n${safeText(f.file)}${f.line ? ':' + f.line : ''}\n\n${safeText(f.reason)}`;
  });
  let context, assessment;
  if (process.env.REVIEW_CONTEXT_JSON) {
    try {
      if (process.env.REVIEW_CONTEXT_JSON.length > 80_000) throw new Error('Oversized context');
      context = JSON.parse(Buffer.from(process.env.REVIEW_CONTEXT_JSON, 'base64url').toString('utf8'));
      if (context.version !== 1 || context.fingerprint !== s.fingerprint) throw new Error('Context revision changed');
      // Issue investigation is not PR acceptance. Ignore model-generated acceptance
      // fields for issues; retain technical findings and grounded advisory content.
      const input = s.pr ? result.assessment : {...result.assessment,
        scope: 'unknown', device: 'not-required', requirements: [], gaps: []};
      assessment = validateAssessment(input, context, safeText, {allowUnknownRequirements: true});
    } catch { throw new InvalidResult('Invalid evidence assessment'); }
  }
  const integrated = wantsIntegration(s.issue,s.pr);
  const coverage = context?.integration?.coverage;
  const childAcceptance = new Map();
  let proof;
  if (integrated) {
    if (result.integration_coverage==='insufficient') throw new IncompleteIntegration(safeText(result.limitations));
    const refs=integrationRefs(s);
    if (result.integration_coverage!=='complete' || !coverage || Object.entries(refs).some(([key,value])=>coverage[key]!==value)) {
      throw new InvalidResult('Incomplete integration assessment');
    }
    proof = integrationReceipt(coverage);
    const verified=verifyIntegrationCoverage(proof,refs,range=>
      readSegment(range,commentId=>childAcceptance.set(range.merge,commentId)));
    if (!verified) throw new InvalidResult('Source review or upstream merge changed');
  }
  const acceptance = context?.acceptance;
  // Only machine decisions belong in the receipt. Explanations appear once below.
  const decision = s.pr && assessment ? {...assessment,
    requirements: assessment.requirements.map(x => ({id: x.id, status: x.status, reason: 'See published assessment.'})),
    gaps: assessment.gaps.map((_, i) => `Gap ${i + 1}; see published assessment.`), architecture: [], related: []} : null;
  const quality = {version: 1, findings: result.findings.length, assessment: decision || null, ...(proof?{integration:proof}:{}),
    acceptance: acceptance ? {status: acceptance.status, comment_id: acceptance.comment_id,
      digest: acceptance.digest, scope_digest: context.scope?.digest} : null};
  const qualityMarker = `<!-- dot-link-review-quality:${Buffer.from(JSON.stringify(quality)).toString('base64url')} -->`;
  const assessmentBlocks = assessment ? [
    ...(s.pr ? ['### Requirements and verification evidence',
    `Scope: ${assessment.scope}. Physical verification: ${assessment.device}.`,
    ...assessment.requirements.map(x => `- **${x.id} — ${x.status}:** ${x.reason}`),
    ...assessment.gaps.map(x => `- Evidence gap: ${x}`),
    `Automatic-merge evidence: ${acceptanceBlockers(acceptance, assessment).join(' ') || 'Applicable acceptance records are covered; CI, trust, freshness and protected-path checks remain separate.'}`,
    'Device/runtime records are attributed observations. This reviewer did not operate a device or run tests.'] : []),
    ...(assessment.architecture.length ? ['### Architecture advice (non-blocking)',
      ...assessment.architecture.map(x => `- **${x.file}:** ${x.signal}\n  Trigger: ${x.trigger}\n  Impact: ${x.impact}\n  Next step: ${x.next_step}`)] : []),
    ...(assessment.related.length ? ['### Related issues (proposals only)',
      ...assessment.related.map(x => `- [#${x.number}](https://github.com/${repo}/issues/${x.number}) — ${x.relationship}: ${x.reason}`)] : []),
  ] : [];
  const body = [
    '## dotsweeper review · Complete',
    `<!-- dot-link-review-input:head=${s.data.head};main=${s.data.main};input=${s.fingerprint} -->`,
    ...(s.data.base ? [`<!-- dot-link-review-base:ref=${encodeURIComponent(s.data.base.ref)};sha=${s.data.base.sha} -->`] : []),
    qualityMarker,
    ...(s.data.base ? [`Review base: \`${safeText(s.data.base.ref)}\` at \`${s.data.base.sha}\`.`] : []),
    `Reviewed ${s.data.kind === 'issue' ? 'main' : 'PR head'}: \`${(s.data.head || s.data.main).slice(0, 12)}\` · [Run](${runUrl})`,
    safeText(result.summary), ...blocks, ...assessmentBlocks,
    ...(proof ? ['### Reviewed integration ranges',
      ...coverage.segments.map(r => `- [#${r.pr} review](https://github.com/${repo}/pull/${r.pr}#issuecomment-${r.comment}) · \`${r.base.slice(0,12)}..${r.merge.slice(0,12)}\` · [review run](https://github.com/${repo}/actions/runs/${r.run}) · [child acceptance](https://github.com/${repo}/pull/${r.pr}#issuecomment-${childAcceptance.get(r.merge)})`),
      ...(coverage.syncs ?? []).map(r => `- [Merge ${r.merge.slice(0,12)}](https://github.com/${repo}/commit/${r.merge}) brought [main ${r.head.slice(0,12)}](https://github.com/${repo}/commit/${r.head}) into [parent ${r.base.slice(0,12)}](https://github.com/${repo}/commit/${r.base}) after [main ${r.previous.slice(0,12)}](https://github.com/${repo}/commit/${r.previous}).`),
      'Child acceptance records describe their own revisions. Upstream merge checks establish source history. The requirements above give this PR’s product and device evidence.',
      ...(coverage.freshMerges ?? []).map(r => `- Freshly reviewed [merge ${r.merge.slice(0,12)}](https://github.com/${repo}/commit/${r.merge}) · [first-parent changes](https://github.com/${repo}/compare/${r.base}...${r.merge}) · [incoming head](https://github.com/${repo}/commit/${r.head}).`),
      `[Fresh changes](https://github.com/${repo}/compare/${s.data.base?.sha ?? coverage.frontier}...${coverage.head}) were assessed in this run, including their interactions with earlier code and the current acceptance record.`] : []),
    ...(!s.pr ? [`### Classification proposal\n\n${triage.priority || 'No single priority'}: ${triage.priority_reason}\n\n${triage.labels.map(x => `- \`${x.name}\`: ${x.reason}`).join('\n')}`] : []),
    `### Next steps\n\n${safeText(result.next_steps)}`,
    `### Scope and limitations\n\n${safeText(result.limitations)}`,
    'Advisory static review; no tests or physical-device checks were run. Maintainers decide adoption and merging.', help,
  ].join('\n\n');
  // Reserve space for ownership markers and the bounded label-result footer.
  // Check rendered UTF-8 bytes too: sanitization can expand untrusted text.
  if (Buffer.byteLength(body) > 55_000) throw new InvalidResult('Rendered review is too large');
  return {body, triage};
}

if (mode === 'intake') {
  output('accepted', 'false');
  const s = snapshot();
  if (s.reason) { summary(`Review skipped: ${s.reason}`); process.exit(0); }
  if (!authorized(s)) { console.log('No authorized review request.'); process.exit(0); }
  const completed = equivalentCompletedReview(s);
  if (completed) {
    summary(`Review coalesced: already reviewed for identical input by run ${completed.runId}. The completed comment and its owner are unchanged; merge gates still verify current evidence.`);
    process.exit(0);
  }
  const quota = publicQuota(s);
  if (!quota.allowed) {
    // No comment is claimed or edited: an existing completed review stays intact,
    // and a burst cannot turn into a burst of bot comments.
    summary(`Review paused before model execution: ${quota.reason} A maintainer can still request it with \`/dotlink review\` or a manual dispatch; the author can request it by comment within their own daily limit.`);
    process.exit(0);
  }
  const automaticPush = s.pr && process.env.GITHUB_EVENT_NAME === 'pull_request_target' &&
    event.action === 'synchronize' && Number(process.env.GITHUB_RUN_ATTEMPT || 1) === 1;
  if (automaticPush && acceptanceFromComments(s.rows, s.pr.head.sha).status === 'stale') {
    const body = `## dotsweeper review · Waiting for acceptance\n\nThe latest acceptance record belongs to another commit. Publish an acceptance record for PR head \`${s.pr.head.sha.slice(0,12)}\` to start its review.\n\n${help}`;
    publish(s.rows, body);
    summary(body);
    process.exit(0);
  }
  output('number', number);
  output('fingerprint', s.fingerprint);
  output('main_sha', s.data.main);
  output('owner', owner);
  try { boundedInput(s); } catch (error) {
    // API errors are not input-size errors.
    if (!(error instanceof RangeError)) throw error;
    publish(s.rows, `## dotsweeper review · Needs a smaller scope\n\n${error.message} No assessment was completed. Narrow the uncovered scope and request another review.\n\n${help}`);
    process.exit(0);
  }
  publish(s.rows, `## dotsweeper review · Reviewing\n\n[Follow this run](${runUrl}). The result will replace this comment.\n\n${help}`);
  output('accepted', 'true');
} else if (mode === 'prepare') {
  output('ready', 'false');
  const s = snapshot();
  const d = disposition(s);
  if (d) { summary(`Review preparation stopped: ${d.state}. ${d.reason}`); process.exit(0); }
  if (s.data.main !== process.env.REVIEW_MAIN_SHA) throw new Error('Pinned review main does not match the accepted input');
  let {input, diff} = boundedInput(s);
  let baseDiff = '', integration;
  if (wantsIntegration(s.issue,s.pr)) {
    // The normal checkout contains only public main. Fetch pinned objects as
    // data, never the contributor's checkout, hooks, scripts or configuration.
    const refs = [...new Set([s.data.main,s.data.head,s.data.base?.sha].filter(Boolean))];
    if (!refs.every(ref => /^[a-f0-9]{40}$/.test(ref))) throw new Error('Invalid pinned review commit');
    execFileSync('git',['-c','core.hooksPath=/dev/null','fetch','--no-tags','--depth=192','origin',...refs],
      {stdio:'pipe',timeout:60_000});
    try {
      integration = integrationInputs(integrationRefs(s),readSegment);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      summary(error.message);
      output('limit_kind','integration');
      output('scope_limited','true'); process.exit(0);
    }
    ({diff,baseDiff} = integration);
  } else if (s.data.base) {
    if (!/^[a-f0-9]{40}$/.test(s.data.base.sha) || !/^[a-f0-9]{40}$/.test(s.data.main)) throw new Error('Invalid pinned commit');
    // Fetch objects only. Never check out or execute the reviewed base/head.
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'fetch', '--no-tags', 'origin', s.data.base.sha], {stdio: 'pipe', timeout: 60_000});
    try {
      baseDiff = execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', s.data.main, s.data.base.sha, '--'],
        {encoding: 'utf8', maxBuffer: 500_001, timeout: 30_000});
    } catch (error) {
      if (error.code !== 'ENOBUFS') throw error;
      output('limit_kind','parent'); output('scope_limited', 'true'); process.exit(0);
    }
    if (Buffer.byteLength(baseDiff) > 500_000) { output('limit_kind','parent'); output('scope_limited', 'true'); process.exit(0); }
  }
  let context;
  if (process.env.REVIEW_CONTEXT === '1') {
    context = gatherContext(s, path => get(`${root}/${path}`), path =>
      JSON.parse(gh(['api', `${root}/${path}`, '--paginate', '--slurp'])).flat());
    if (integration) context = integrationContext(context,integration);
    const contextLimit = reviewContextLimit(context);
    if (contextLimit) {
      output('limit_kind',contextLimit);
      output('scope_limited','true'); process.exit(0);
    }
  }
  // Recheck before writing input or starting the model.
  const fresh = snapshot();
  const changed = disposition(fresh);
  if (changed) { summary(`Review preparation stopped: ${changed.state}. ${changed.reason}`); process.exit(0); }
  mkdirSync('.review', {recursive: true});
  writeFileSync('.review/input.json', input);
  if (integration) {
    // Only this fixed schema fragment reaches the Action argument.
    output('integration_requirement','"integration_coverage",');
    integration.attachments.forEach((content,i)=>writeFileSync(`.review/prior-layer-${i+1}.diff`,content));
  }
  writeFileSync('.review/changes.diff', diff);
  writeFileSync('.review/base-changes.diff', baseDiff);
  if (context) {
    writeFileSync('.review/context.json', JSON.stringify(context, null, 2));
    output('context', Buffer.from(JSON.stringify(context)).toString('base64url'));
  }
  output('ready', 'true');
  console.log(`Prepared ${s.data.kind} #${number}`);
} else if (mode === 'report') {
  let s = snapshot();
  let d = disposition(s);
  if (d) { finishWithoutFindings(s, d); process.exit(process.exitCode || 0); }
  if (process.env.REVIEW_OUTCOME === 'success' && process.env.REVIEW_PREPARED === 'false' && process.env.REVIEW_SCOPE_LIMITED !== 'true') {
    finishWithoutFindings(s, {state: 'Skipped', reason: 'The input or target changed during preparation; no model assessment was started.'});
    process.exit(0);
  }
  let body, triage;
  if (process.env.REVIEW_OUTCOME === 'success' && process.env.REVIEW_PREPARED === 'false' && process.env.REVIEW_SCOPE_LIMITED === 'true') {
    const explanation = {parent:'The main-to-target diff exceeds 500,000 bytes. Splitting only the child cannot reduce this input.',
      evidence:'The verification context exceeds 60,000 bytes. Narrow the current evidence scope.',
      integration_metadata:'The evidence fits the 60,000-byte budget on its own. Adding the integration file map and authenticated review summaries exceeds it. Reduce the number of ranges or paths included in this integration.',
      integration:'The authenticated integration ranges or fresh inputs do not fit the review. See the preparation summary.'};
    body = `## dotsweeper review · Needs a smaller scope\n\n${explanation[process.env.REVIEW_LIMIT_KIND] ?? 'The main-to-target or verification context exceeds the review input limit.'} No assessment was completed. [Preparation summary](${runUrl})\n\n${help}`;
  } else if (process.env.REVIEW_OUTCOME !== 'success' || process.env.REVIEW_PREPARED === 'false') {
    const cancelled = process.env.REVIEW_OUTCOME === 'cancelled';
    body = `## dotsweeper review · ${cancelled ? 'Cancelled' : 'Failed'}\n\nNo completed assessment is available. A maintainer can inspect the [run](${runUrl}) for authentication, usage limits, or execution errors.\n\n${help}`;
    if (!cancelled) process.exitCode = 1;
  } else {
    try { ({body, triage} = render(s)); } catch (error) {
      if (!(error instanceof InvalidResult)) throw error;
      body = error instanceof IncompleteIntegration
        ? `## dotsweeper review · Incomplete integration assessment\n\n${error.message}\n\n[Run](${runUrl})\n\n${help}`
        : `## dotsweeper review · Failed\n\nThe result could not be validated and was withheld.\n\n[Run](${runUrl})\n\n${help}`;
      process.exitCode = 1;
    }
  }
  // Apply the same last-minute freshness/ownership check to PRs and issues.
  s = snapshot();
  d = disposition(s);
  if (d) { finishWithoutFindings(s, d); process.exit(process.exitCode || 0); }
  if (triage && !s.pr) {
    try {
      const events = JSON.parse(gh(['api', `${endpoint}/events?per_page=100`, '--paginate', '--slurp'])).flat();
      // Recheck after the events request as well; do not label a newly closed item.
      s = snapshot(); d = disposition(s);
      if (d) { finishWithoutFindings(s, d); process.exit(process.exitCode || 0); }
      const plan = planLabels((s.issue.labels || []).map(x => x.name), events, triage, botId);
      if (plan.add.length) send(`${endpoint}/labels`, {labels: plan.add});
      for (const label of plan.remove) {
        s = snapshot(); d = disposition(s);
        if (d) { finishWithoutFindings(s, d); process.exit(process.exitCode || 0); }
        const latestEvents = JSON.parse(gh(['api', `${endpoint}/events?per_page=100`, '--paginate', '--slurp'])).flat();
        const latestPlan = planLabels((s.issue.labels || []).map(x => x.name), latestEvents, triage, botId);
        if (latestPlan.remove.includes(label)) send(`${endpoint}/labels/${encodeURIComponent(label)}`, {}, 'DELETE');
      }
      body += `\n\n### Label application\n\n${plan.status} Added: ${plan.add.join(', ') || 'none'}. Removal candidates: ${plan.remove.join(', ') || 'none'} (rechecked before each removal).`;
    } catch {
      body += '\n\n### Label application\n\nLabel synchronization failed or was partial. Review findings remain available; inspect the issue labels and rerun after resolving the publishing error.';
      process.exitCode = 1;
    }
  }
  s = snapshot(); d = disposition(s);
  if (d) { finishWithoutFindings(s, d); process.exit(process.exitCode || 0); }
  publish(s.rows, body);
  summary(body);
} else throw new Error('Usage: claude-review.mjs intake|prepare|report');
