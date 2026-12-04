// A child certifies only the exact range merged into its parent branch.
import {acceptanceBlockers, acceptanceFromComments, acceptanceMarker, authenticateComments, trustedUser, validateAssessment} from './review-evidence.mjs';
import {adjudicationMarker, grok, grokBlockers, reviewAuthor, reviewMarker, selected} from './grok-review.mjs';
import {assertReviewRun, latestReceipt} from './review-receipt.mjs';
import {wantsIntegration} from './integration-review.mjs';

const repository = 'YusukeIt0/dot-link';
const marker = '<!-- dot-link-opus-review:v1 -->';
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const bounded = (rows, max) => Array.isArray(rows) && rows.length <= max;
const latest = (rows, filter) => rows.filter(filter).sort((a,b) => b.id-a.id)[0];
const ownReview = (row, botId) => row.body?.startsWith(marker) && row.user?.type === 'Bot' &&
  row.user.login === 'dotsweeper[bot]' && String(row.user.id) === String(botId);

function summaryOf(pr, body, assessment, independent, acceptanceStatus) {
  const coverage = assessment.requirements.map(r => r.id).join(', ');
  const historical = acceptanceStatus === 'stale' ? ' Historical product acceptance was marked stale; its observations are not carried forward.' : '';
  const lead = `PR #${pr}. No findings. Covered: ${coverage}. Independent review: ${independent ? 'adjudicated' : 'not selected'}.` + historical;
  // Use the authored prose immediately after the workflow's fixed head/run line.
  const excerpt = body.split(/^Reviewed PR head:[^\n]*\n\n/m)[1]?.split(/\n\n|^#{1,6} /m)[0]?.trim() || '';
  const value = (lead + (excerpt ? ' ' + excerpt : '')).replace(/\s+/g, ' ');
  let bytes = 0, result = '';
  for (const ch of value) {
    bytes += Buffer.byteLength(ch);
    if (bytes > 1197) return result + '…';
    result += ch;
  }
  return result;
}

function independentAtMerge(source, events) {
  const relevant = events.filter(e => ['labeled','unlabeled'].includes(e.event) && e.label?.name === grok.label);
  if (relevant.some(e => !positiveId(e.id) || !Number.isFinite(Date.parse(e.created_at)))) throw Error('Invalid label timeline.');
  const atMerge = relevant.filter(e => Date.parse(e.created_at) <= Date.parse(source.merged_at))
    .sort((a,b) => Date.parse(a.created_at)-Date.parse(b.created_at) || a.id-b.id).at(-1);
  return selected(source) || atMerge?.event === 'labeled';
}

class LookupUnavailable extends Error {}
function checkedRead(read) {
  return path => {
    try { return read(path); }
    catch { throw new LookupUnavailable('GitHub could not verify the historical review.'); }
  };
}

export function readIntegrationReceipt({merge, base, head, branch}, dependencies) {
  const {botId} = dependencies;
  const api = checkedRead(dependencies.api), pages = checkedRead(dependencies.pages), readNode = checkedRead(dependencies.readNode);
  if (![merge, base, head].every(sha) || new Set([merge,base,head]).size !== 3 ||
      !branch || typeof branch !== 'string' || branch === 'main' || !/^[1-9]\d*$/.test(String(botId))) return null;
  try {
    const merged = api(`git/commits/${merge}`);
    if (merged?.sha !== merge || !sha(merged.tree?.sha) || merged.parents?.length !== 2 ||
        merged.parents[0].sha !== base || merged.parents[1].sha !== head) return null;
    const child = api(`git/commits/${head}`);
    if (child?.sha !== head || child.tree?.sha !== merged.tree.sha) return null;

    // A PR diff is measured from its merge base. Matching endpoint trees alone
    // cannot establish that GitHub reviewed exactly this first-parent range.
    const comparison = api(`compare/${base}...${head}?per_page=1`);
    if (comparison.status !== 'ahead' || comparison.merge_base_commit?.sha !== base ||
        comparison.base_commit?.sha !== base) return null;

    const associated = pages(`commits/${merge}/pulls?per_page=100`);
    if (!bounded(associated,100)) return null;
    const matches = associated.filter(pr => pr.merge_commit_sha === merge && pr.merged_at && pr.base?.ref === branch &&
      pr.base.repo?.full_name === repository && pr.head?.repo?.full_name === repository && pr.head.sha === head);
    if (matches.length !== 1 || !positiveId(matches[0].number)) return null;
    const number = matches[0].number;
    const source = api(`pulls/${number}`);
    if (source.number !== number || source.state !== 'closed' || source.merged !== true || !Number.isFinite(Date.parse(source.merged_at)) ||
        source.merge_commit_sha !== merge || source.base?.ref !== branch || source.base.sha !== base || source.head?.sha !== head ||
        source.base.repo?.full_name !== repository || source.head.repo?.full_name !== repository || !Array.isArray(source.labels)) return null;

    const raw = pages(`issues/${number}/comments?per_page=100`);
    const url = `https://api.github.com/repos/${repository}/issues/${number}`;
    if (!bounded(raw,200) || source.comments !== raw.length || raw.some(r => r.issue_url !== url || !positiveId(r.id)) ||
        new Set(raw.map(r=>r.id)).size !== raw.length) return null;
    const events = pages(`issues/${number}/events?per_page=100`);
    if (!bounded(events,300)) return null;
    const independent = independentAtMerge(source,events);
    const ownerReview = latest(raw,r=>ownReview(r,botId));
    const acceptanceRow = latest(raw,r=>r.body?.startsWith(acceptanceMarker) && trustedUser(r.user));
    if (!ownerReview || !acceptanceRow) return null;
    const candidates = [ownerReview, acceptanceRow];
    if (independent) candidates.push(
      latest(raw,r=>r.body?.startsWith(reviewMarker) && reviewAuthor(r)),
      latest(raw,r=>r.body?.startsWith(adjudicationMarker) && trustedUser(r.user)));
    if (candidates.some(r=>!r || typeof r.body !== 'string' || Buffer.byteLength(r.body)>80_000 || !Number.isFinite(Date.parse(r.updated_at)) ||
        Date.parse(r.updated_at) > Date.parse(source.merged_at))) return null;
    const comments = authenticateComments(candidates, readNode, botId, row =>
      row.body?.startsWith(reviewMarker) && reviewAuthor(row) ||
      row.body?.startsWith(adjudicationMarker) && trustedUser(row.user));
    const receipt = latestReceipt(comments,botId), quality = receipt.quality;
    const acceptance = acceptanceFromComments(comments,head);
    if (receipt.head !== head || receipt.base?.ref !== branch || receipt.base.sha !== base ||
        quality?.version !== 1 || quality.findings !== 0 || acceptance.status !== 'ready' ||
        !['ready','stale'].includes(quality.acceptance?.status) || quality.acceptance.comment_id !== acceptance.comment_id ||
        quality.acceptance.digest !== acceptance.digest || quality.acceptance.scope_digest !== acceptance.record.scope.digest) return null;
    const nested = quality.integration;
    if (wantsIntegration(source,source) && nested === undefined) return null;
    if (nested !== undefined && (nested?.version !== 1 || nested.branch !== branch ||
        !Array.isArray(nested.segments) || !nested.segments.length || nested.segments.length > 12 ||
        !/^[a-f0-9]{64}$/.test(nested.digest) || Object.keys(nested).length !== 4 ||
        nested.segments.some(r=>!r || Object.keys(r).length !== 3 || ![r.merge,r.base,r.head].every(sha)))) return null;
    const assessment = validateAssessment(quality.assessment,{acceptance});
    if (acceptanceBlockers(acceptance,assessment).length || grokBlockers(source,comments,independent).length) return null;
    const run = api(`actions/runs/${receipt.runId}`);
    if (!positiveId(run.run_attempt)) return null;
    const jobPages = pages(`actions/runs/${receipt.runId}/jobs?filter=latest&per_page=100`);
    if (!bounded(jobPages,3) || !jobPages.length || jobPages.some(p => !bounded(p.jobs,100))) return null;
    const jobs = jobPages.flatMap(p=>p.jobs);
    if (jobPages.some(p=>p.total_count !== jobs.length) || jobs.some(job=>String(job.run_id)!==receipt.runId)) return null;
    assertReviewRun(receipt,run,jobs);
    return {pr:number,run:receipt.runId,comment:receipt.commentId,fingerprint:receipt.fingerprint,main:receipt.main,
      base,head,merge,...(nested ? {nested} : {}),summary:summaryOf(number,ownerReview.body,assessment,independent,quality.acceptance.status)};
  } catch (error) {
    // Unrecognized evidence leaves a range uncovered. An API failure must not
    // be mistaken for a genuine negative association or an inapplicable review.
    if (error instanceof LookupUnavailable) throw error;
    return null;
  }
}
