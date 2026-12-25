import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { compareVersions, parseVersion, readPins, nodeStatus, releaseStatus, renderIssue, decide, marker, sources, nodeWorkflows, eolWarningDays, reviewTarget, reviewState, materiallyActionable, withReviewState, readReviewState, readAssessments, assessmentFile, rangeCovers, parseNodeFeed, nodeAdvisories } from '../scripts/check-pinned-runtimes.mjs';

const index = [
  { version: 'v24.11.0', npm: '11.6.0', lts: 'Krypton', security: false },
  { version: 'v22.24.0', npm: '10.9.10', lts: 'Jod', security: true },
  { version: 'v22.23.4', npm: '10.9.9', lts: 'Jod', security: true },
  { version: 'v22.23.3', npm: '10.9.9', lts: 'Jod', security: false },
];
const ci = [{ path: '.github/workflows/ci.yml', values: ['22.23.4'] }];
const sparkle = sources.find(source => source.id === 'sparkle');

test('versions compare numerically and reject unrecognized forms', () => {
  assert.deepEqual(parseVersion('v1.9.5'), [1, 9, 5]);
  assert.equal(compareVersions('2.10.1', '2.10.0'), 1);
  assert.equal(compareVersions('v0.0.16', 'v0.0.20'), -1);
  assert.equal(compareVersions('v22.9.0', 'v22.23.4'), -1);
  assert.equal(compareVersions('1.0.0', 'v1.0.0'), 0);
  for (const bad of ['2.10', '2.10.0-beta.1', 'latest', '']) assert.throws(() => compareVersions(bad, '1.0.0'));
});

test('repository pins are read from the real files and every Node pin is consistent', () => {
  const pins = readPins();
  for (const key of ['node', 'sparkle', 'tunnel', 'whisper']) assert.ok(parseVersion(pins[key]), key);
  assert.deepEqual(pins.nodeCi.map(row => row.path), nodeWorkflows);
  // Every workflow that pins Node is covered, so a CI-only bump cannot drift unnoticed.
  const pinned = readdirSync('.github/workflows').filter(file => /node-version:\s*'/.test(readFileSync(`.github/workflows/${file}`, 'utf8')));
  assert.deepEqual(pinned.map(file => `.github/workflows/${file}`).sort(), [...nodeWorkflows].sort());
  const schedule = { [`v${parseVersion(pins.node)[0]}`]: { end: '2099-01-01' } };
  assert.deepEqual(nodeStatus([{ version: pins.node, npm: '10.9.9', security: false }], pins.node, pins.nodeCi, schedule).findings, []);
});

test('Node status stays on the pinned major, flags security releases and npm, and detects CI drift', () => {
  const status = nodeStatus(index, 'v22.23.4', ci);
  assert.equal(status.latest, 'v22.24.0');
  assert.equal(status.outdated, true);
  assert.equal(status.security, true);
  assert.deepEqual(status.npm, { pinned: '10.9.9', latest: '10.9.10' });
  const current = nodeStatus(index.slice(2), 'v22.23.4', ci);
  assert.equal(current.outdated, false); assert.equal(current.security, false);
  assert.match(nodeStatus(index, 'v22.23.4', [{ path: 'x.yml', values: ['22.23.3'] }]).findings.join(), /x.yml uses 22.23.3/);
  assert.match(nodeStatus(index, 'v22.99.0', ci).findings.join(), /not in the official release list/);
});

test('release status reports newer versions and advisories whose range covers the pinned version (#653)', () => {
  const advisory = (id, range, extra = {}) => ({ ghsa_id: id, state: 'published', severity: 'medium', summary: 'x', published_at: '2026-12-23T03:53:43Z', html_url: `https://example.test/${id}`,
    vulnerabilities: [{ vulnerable_version_range: range }], ...extra });
  const latest = { tag_name: '2.11.1', html_url: 'https://example.test/rel' };
  const ids = (pinned, advisories) => releaseStatus(sparkle, pinned, latest, advisories).advisories.map(a => a.id);
  // GHSA-gp69-q8j4-86h7 was published 41 seconds after the release that fixes it.
  const delta = advisory('GHSA-gp69-q8j4-86h7', '<= 2.11.0');
  const fixed = releaseStatus(sparkle, '2.11.1', latest, [delta]);
  assert.equal(fixed.outdated, false); assert.equal(fixed.security, false); assert.deepEqual(fixed.assessed, []);
  assert.equal(renderIssue([fixed], '2026-12-25').actionable, 0);
  const affected = releaseStatus(sparkle, '2.11.0', latest, [delta]);
  assert.equal(affected.outdated, true); assert.equal(affected.security, true);
  // One published long before the pinned release still counts while the pin is in range.
  assert.deepEqual(ids('2.11.1', [advisory('GHSA-old', '<= 2.11.1', { published_at: '2025-01-01T00:00:00Z' })]), ['GHSA-old']);
  // Any affected or unreadable entry keeps the advisory; so does a missing range.
  assert.deepEqual(ids('2.11.1', [advisory('GHSA-two', '<= 2.9.5', { vulnerabilities: [{ vulnerable_version_range: '<= 2.9.5' }, { vulnerable_version_range: '>= 2.11.0' }] })]), ['GHSA-two']);
  for (const extra of [{ vulnerabilities: [{ vulnerable_version_range: 'All' }] }, { vulnerabilities: [{}] }, { vulnerabilities: [] }, { vulnerabilities: undefined }]) {
    assert.deepEqual(ids('2.11.1', [advisory('GHSA-unread', '', extra)]), ['GHSA-unread'], JSON.stringify(extra));
  }
  assert.deepEqual(ids('2.11.0', [{ ...delta, state: 'draft' }]), []);
  assert.throws(() => releaseStatus(sparkle, '2.10.0', {}, []));
});

test('advisory ranges are compared only when every part is readable (#653)', () => {
  for (const [range, pinned, expected] of [
    ['<= 2.11.0', '2.11.0', true], ['<= 2.11.0', '2.11.1', false], ['< 2.11.1', '2.11.1', false], ['= 2.11.1', 'v2.11.1', true],
    ['>= 2.2.0, <= 2.9.5', '2.9.5', true], ['>= 2.2.0, <= 2.9.5', '2.1.0', false], ['> 2.9.5', '2.11.0', true], ['<= 2.9.5', '2.10.0', false],
    ['< 2.11.0-beta.2', '2.11.0', false], ['>= 2.11.0-beta.1', '2.11.0', true],
    ['All', '2.11.1', null], ['', '2.11.1', null], [undefined, '2.11.1', null], ['2.11.0', '2.11.1', null], ['<= 2.11', '2.11.1', null],
    ['<= 2.9.5 || >= 2.11.0', '2.10.0', null], ['>= 3.0.0, unknown', '2.11.1', null],
  ]) assert.equal(rangeCovers(range, pinned), expected, `${range} / ${pinned}`);
});

const feedItem = (title, slug, date) => `<item xmlns:dc="http://purl.org/dc/elements/1.1/"><title><![CDATA[${title}]]></title><link>https://nodejs.org/en/blog/vulnerability/${slug}</link><pubDate>${date}</pubDate></item>`;
const nodeFeedXml = `<rss><channel><title>Node.js Blog</title>${[
  feedItem('Node.js 26.15.1 fixes a critical vulnerability in JSON.parse', 'december-2026-json-parse-vulnerability', 'Thu, 17 Dec 2026 00:00:00 GMT'),
  feedItem('Wednesday, December 9, 2026 Security Releases', 'december-2026-security-releases', 'Wed, 09 Dec 2026 00:00:00 GMT'),
  feedItem('Wednesday, November 11, 2026 Security Releases', 'november-2026-security-releases', 'Wed, 11 Nov 2026 00:00:00 GMT'),
  feedItem('Wednesday, July 29, 2026 Security Releases', 'july-2026-security-releases', 'Wed, 29 Jul 2026 00:00:00 GMT'),
].join('')}</channel></rss>`;
const nodePosts = {
  'december-2026-json-parse-vulnerability': 'Affects 26.x, up to 26.15.0. Fixed in [Node.js 26.15.1](https://nodejs.org/en/blog/release/v26.15.1). Also 27.0.0-alpha.0.4.0.',
  'december-2026-security-releases': 'Downloads: [Node.js v22.24.0](x), [Node.js v26.15.0](x). Earlier: 26.13.1.',
  'november-2026-security-releases': 'The 26.x line will be updated.',
};
const nodeIndex = [
  { version: 'v26.15.1', date: '2026-12-17', npm: '11.21.3', lts: 'Lithium', security: false },
  { version: 'v26.15.0', date: '2026-12-07', npm: '11.21.3', lts: 'Lithium', security: true },
];
const node26 = { ci: [{ path: 'ci.yml', values: ['26.15.0'] }], schedule: { v26: { end: '2029-04-30' } }, today: '2026-12-21' };
const node26Status = (posts, index = nodeIndex) => nodeStatus(index, 'v26.15.0', node26.ci, node26.schedule, node26.today, posts);

test('a Node.js fix is a security update when a vulnerability post names it, even if the release list does not (#653)', async () => {
  const read = [];
  const posts = await nodeAdvisories(nodeIndex, 'v26.15.0', async () => nodeFeedXml, async slug => { read.push(slug); return nodePosts[slug]; });
  assert.deepEqual(posts.map(post => [post.slug, post.covers]), [['december-2026-json-parse-vulnerability', true], ['december-2026-security-releases', false]]);
  assert.deepEqual(read, Object.keys(nodePosts), 'Posts from long before the pinned release are not read');
  const status = node26Status(posts);
  assert.equal(status.security, true); assert.equal(status.flagged, false); assert.deepEqual(status.findings, []);
  const { body } = renderIssue([status], '2026-12-21');
  assert.match(body, /\| v26\.15\.1 \(newer\) \| yes \|/);
  assert.match(body, /- Node\.js security post: \[Node\.js 26\.15\.1 fixes a critical vulnerability in JSON\.parse\]\(https:\/\/nodejs\.org\/en\/blog\/vulnerability\/december-2026-json-parse-vulnerability\)/);
  assert.doesNotMatch(body, /marked as a security release\.\n|undefined/);
  // The new post alone is a material change, so it requests a review.
  const before = reviewState([node26Status([])]), after = reviewState([status], before);
  assert.equal(before.node.security, false);
  assert.equal(reviewTarget({ action: 'update', number: 651 }, '', before, after), 651);
  // Once the fix is pinned, the same post names nothing newer.
  const current = await nodeAdvisories(nodeIndex, 'v26.15.1', async () => nodeFeedXml, async slug => nodePosts[slug]);
  assert.deepEqual(current.map(post => post.covers), [false]);
  // An announcement from before the pinned release counts once a newer fix is added to it.
  const updated = await nodeAdvisories(nodeIndex, 'v26.15.0', async () => nodeFeedXml, async slug => slug.startsWith('november') ? 'Fixed in v26.15.1.' : 'v26.15.0');
  assert.deepEqual(updated.filter(post => post.covers).map(post => post.slug), ['november-2026-security-releases']);
  // A post can precede the release list; there is nothing to assess or bump yet.
  assert.match(renderIssue([node26Status(posts, nodeIndex.slice(1))], '2026-12-21').body, /the release list does not have yet/);
});

test('unreadable Node.js vulnerability information is unknown, never "no" (#653)', async () => {
  const read = async slug => nodePosts[slug];
  for (const feed of ['', '<html>moved</html>', nodeFeedXml.replace('Thu, 17 Dec 2026 00:00:00 GMT', 'soon'), nodeFeedXml.replace('/december-2026-json', '/../december-2026-json')]) {
    assert.throws(() => parseNodeFeed(feed)); await assert.rejects(nodeAdvisories(nodeIndex, 'v26.15.0', async () => feed, read));
  }
  await assert.rejects(nodeAdvisories(nodeIndex, 'v26.15.0', async () => nodeFeedXml, async () => { throw new Error('request failed: 500'); }));
  await assert.rejects(nodeAdvisories([{ version: 'v26.15.0' }], 'v26.15.0', async () => nodeFeedXml, read), /No release date/);
  const failed = node26Status(null, nodeIndex.slice(1));
  assert.equal(failed.security, null); assert.match(failed.findings.join(), /posts unavailable/);
  const report = renderIssue([failed], '2026-12-21');
  assert.equal(report.actionable, 1); assert.match(report.body, /\| v26\.15\.0 \| unknown \|/);
  // A failed lookup keeps the stored state and requests no review.
  const previous = reviewState([node26Status([], nodeIndex.slice(1))]);
  assert.deepEqual(reviewState([failed], previous), previous);
  // The release list's own flag still counts.
  assert.equal(nodeStatus([{ ...nodeIndex[0], security: true }, nodeIndex[1]], 'v26.15.0', node26.ci, node26.schedule, node26.today, null).security, true);
  // A post that names no version on the pinned line needs a person to read it.
  const vague = await nodeAdvisories(nodeIndex, 'v26.15.0', async () => nodeFeedXml, async () => 'The 26.x line is affected. Releases follow.');
  assert.deepEqual(vague.map(post => post.covers), [null, null]);
  const unclear = node26Status(vague, nodeIndex.slice(1));
  assert.equal(unclear.security, null); assert.match(unclear.findings[0], /names no Node\.js 26 version/);
  assert.equal(materiallyActionable(reviewState([unclear])), true);
  // Recording that post as not applicable clears it; a post that names a fix cannot be cleared.
  const record = id => ({ runtime: 'node', id, decision: 'not-applicable', reason: 'Covers only release lines Dot Link does not use.', record: 'https://github.com/YusukeIt0/dot-link/issues/653', assessedAt: '2026-12-25' });
  const entries = readAssessments(() => JSON.stringify({ version: 1, assessed: vague.map(post => record(post.slug)) }));
  const status = (posts, assessed) => nodeStatus(nodeIndex.slice(1), 'v26.15.0', node26.ci, node26.schedule, node26.today, posts, assessed);
  const cleared = status(vague, entries);
  assert.equal(cleared.security, false); assert.deepEqual(cleared.findings, []);
  assert.equal(renderIssue([cleared], '2026-12-25').actionable, 0); assert.match(renderIssue([cleared], '2026-12-25').body, /\| no \(2 assessed\) \|/);
  assert.equal(status(vague, entries.slice(1)).security, null);
  assert.equal(status(vague.map(post => ({ ...post, covers: true })), entries).security, true);
});

test('a failed advisory lookup is unknown, stays actionable and never closes the tracking issue', () => {
  const unknown = releaseStatus(sparkle, '2.10.1', { tag_name: '2.10.1', html_url: 'x' }, null);
  assert.equal(unknown.outdated, false); assert.equal(unknown.security, null);
  assert.match(unknown.findings.join(), /Advisory lookup failed/);
  const report = renderIssue([unknown], '2026-11-09');
  assert.equal(report.actionable, 1);
  assert.match(report.body, /\| Sparkle \| 2\.10\.1 \| 2\.10\.1 \| unknown \|/);
  assert.doesNotMatch(report.body, /Why no automatic PR/);
  assert.equal(decide({ number: 5, body: 'old' }, report).action, 'update');
});

test('the tracking issue explains each actionable runtime and stays quiet when everything is current', () => {
  const rows = [nodeStatus(index.slice(2), 'v22.23.4', ci, { v22: { end: '2099-01-01' } }),
    releaseStatus(sparkle, '2.10.0', { tag_name: '2.10.1', html_url: 'https://example.test/rel' }, [])];
  const report = renderIssue(rows, '2026-11-09');
  assert.equal(report.actionable, 1);
  assert.ok(report.body.startsWith(marker));
  assert.match(report.body, /### Sparkle\n- Update available: 2\.10\.0 → 2\.10\.1\./);
  assert.match(report.body, /Why no automatic PR: version and sha256/);
  assert.match(report.body, /Next action:/);
  assert.doesNotMatch(report.body, /### Node\.js/);
  assert.equal(renderIssue([rows[0]], '2026-11-09').actionable, 0);
});

test('one tracking issue is created, updated in place, left alone when unchanged and closed when current', () => {
  const report = { body: `${marker}\nchecked 2026-11-09. table`, actionable: 1 };
  assert.deepEqual(decide(undefined, report), { action: 'create' });
  assert.deepEqual(decide({ number: 5, body: `${marker}\nchecked 2026-11-02. table` }, report), { action: 'none', number: 5 });
  assert.deepEqual(decide({ number: 5, body: `${marker}\nchecked 2026-11-02. other` }, report), { action: 'update', number: 5 });
  assert.deepEqual(decide({ number: 5, body: 'x' }, { body: '', actionable: 0 }), { action: 'close', number: 5 });
  assert.deepEqual(decide(undefined, { body: '', actionable: 0 }), { action: 'none' });
});

test('end-of-life of the pinned Node major is reported before it happens and when the schedule is unknown', () => {
  const schedule = { v22: { end: '2027-04-30' }, v24: { end: '2028-04-30' } };
  const far = nodeStatus(index.slice(2), 'v22.23.4', ci, schedule, '2026-06-01');
  assert.deepEqual(far.findings, []); assert.equal(far.eol.end, '2027-04-30');
  const near = nodeStatus(index.slice(2), 'v22.23.4', ci, schedule, '2026-11-09');
  assert.ok(near.eol.days <= eolWarningDays);
  assert.match(near.findings.join(), /reaches end-of-life on 2027-04-30 \(in 172 days\)/);
  assert.match(nodeStatus(index, 'v22.23.4', ci, schedule, '2026-11-09').findings.join(), /latest LTS: v24\.11\.0/);
  assert.match(nodeStatus(index.slice(2), 'v22.23.4', ci, schedule, '2027-05-10').findings.join(), /10 days ago/);
  assert.match(nodeStatus(index.slice(2), 'v22.23.4', ci, null).findings.join(), /schedule unavailable/);
  assert.match(nodeStatus(index.slice(2), 'v22.23.4', ci, { v20: {} }).findings.join(), /No end-of-life date/);
  // An end-of-life finding keeps the tracking issue open even when no newer release exists.
  assert.equal(renderIssue([near], '2026-11-09').actionable, 1);
});

test('only a new or materially changed actionable report requests the dotsweeper issue review (#368)', () => {
  const node = (patch = {}) => ({ id: 'node', pinned: 'v26.13.1', latest: 'v26.13.1', outdated: false, security: false, eol: { end: '2029-04-30', days: 900 }, findings: [], ...patch });
  const tunnel = (patch = {}) => ({ id: 'tunnel', pinned: 'v0.0.21', latest: 'v0.0.22', outdated: true, security: false, advisories: [], findings: [], ...patch });
  const base = reviewState([node(), tunnel()]);
  assert.equal(materiallyActionable(base), true);
  // Not material: a countdown inside the warning window, a failed lookup, and its recovery.
  const warned = reviewState([node({ eol: { end: '2029-04-30', days: 120 }, findings: ['Node.js 26 reaches end-of-life on 2029-04-30 (in 120 days). Plan …'] }), tunnel()]);
  assert.deepEqual(reviewState([node({ eol: { end: '2029-04-30', days: 113 }, findings: ['Node.js 26 reaches end-of-life on 2029-04-30 (in 113 days). Plan …'] }), tunnel()], warned), warned);
  const failed = reviewState([node({ eol: null, findings: ['Node.js release schedule unavailable, so end-of-life status is unknown.'] }),
    tunnel({ security: null, advisories: [], findings: ['Advisory lookup failed, so security status is unknown.'] })], base);
  assert.deepEqual(failed, base);
  assert.deepEqual(reviewState([node(), tunnel()], failed), base);
  // Material: a new version, a new advisory, entering the EOL warning, a stable finding.
  for (const changed of [reviewState([node(), tunnel({ latest: 'v0.0.23' })], base),
    reviewState([node(), tunnel({ security: true, advisories: [{ id: 'GHSA-xxxx' }] })], base), warned,
    reviewState([node({ findings: ['CI and the bundled runtime differ: ci.yml uses 26.13.0 (bundled v26.13.1).'] }), tunnel()], base)]) {
    assert.notDeepEqual(changed, base);
    assert.equal(reviewTarget({ action: 'update', number: 362 }, '', base, changed), 362);
  }
  assert.equal(reviewTarget({ action: 'update', number: 362 }, '', base, failed), null);
  assert.equal(reviewTarget({ action: 'update', number: 362 }, '', null, base), 362, 'An issue without stored state is reviewed once');
  assert.equal(reviewTarget({ action: 'create' }, 'https://github.com/YusukeIt0/dot-link/issues/401\n', null, base), 401);
  // A failure-only report is not materially actionable, even when it creates the issue.
  const failureOnly = reviewState([node({ eol: null, findings: ['Node.js release schedule unavailable, so end-of-life status is unknown.'] }),
    tunnel({ outdated: false, latest: 'v0.0.21', security: null, findings: ['Advisory lookup failed, so security status is unknown.'] })]);
  assert.equal(materiallyActionable(failureOnly), false);
  assert.equal(reviewTarget({ action: 'create' }, 'https://github.com/YusukeIt0/dot-link/issues/401', null, failureOnly), null);
  for (const [decision, url] of [[{ action: 'none', number: 362 }], [{ action: 'close', number: 362 }],
    [{ action: 'create' }, ''], [{ action: 'create' }, 'https://github.com/YusukeIt0/dot-link/pull/401']]) {
    assert.equal(reviewTarget(decision, url, null, base), null, JSON.stringify([decision, url]));
  }
  // The state survives in the issue body; malformed or absent state reads as null.
  assert.deepEqual(readReviewState(withReviewState('report\n', base)), base);
  for (const body of ['report', '<!-- dot-link-pinned-runtime-review-state:@@@ -->', undefined]) assert.equal(readReviewState(body), null);
});

test('the watch requests review only from a separate least-privilege job', () => {
  const workflow = readFileSync('.github/workflows/pinned-runtime-watch.yml', 'utf8');
  assert.match(workflow, /review_issue: \$\{\{ steps\.report\.outputs\.review_issue \}\}/);
  const job = workflow.slice(workflow.indexOf('\n  request-review:'));
  assert.match(job, /needs: watch\n\s+if: needs\.watch\.outputs\.review_issue != ''/);
  assert.match(job, /permissions:\n\s+actions: write\n\s+steps:/);
  assert.match(job, /case "\$ISSUE" in ''\|\*\[!0-9\]\*\)/);
  assert.match(job, /gh workflow run claude-review\.yml --repo "\$GITHUB_REPOSITORY" --ref main -f item_number="\$ISSUE"/);
  assert.doesNotMatch(workflow.slice(0, workflow.indexOf('\n  request-review:')), /actions: write/);
});

test('assessed advisories are recorded individually and invalid records fail loudly (#443)', () => {
  // The committed file must always parse; its entries are removed once a pin leaves the advisory's range.
  assert.ok(Array.isArray(readAssessments()));
  const entry = { runtime: 'sparkle', id: 'GHSA-gcjm-h3jh-p2vc', decision: 'not-applicable',
    reason: 'Affects only package updates; Dot Link ships app zip updates.', record: 'https://github.com/YusukeIt0/dot-link/issues/442', assessedAt: '2026-11-23' };
  const read = file => () => JSON.stringify(file);
  assert.deepEqual(readAssessments(read({ version: 1, assessed: [entry] })), [entry]);
  assert.deepEqual(readAssessments(read({ version: 1, assessed: [] })), []);
  for (const [file, pattern] of [
    [{ version: 2, assessed: [] }, /must be/],
    [{ version: 1 }, /must be/],
    [{ version: 1, assessed: [], extra: true }, /must be/],
    [{ version: 1, assessed: [{ ...entry, note: 'x' }] }, /exactly/],
    [{ version: 1, assessed: [{ ...entry, reason: undefined }] }, /exactly/],
    [{ version: 1, assessed: [{ ...entry, runtime: 'npm' }] }, /unknown runtime/],
    [{ version: 1, assessed: [{ ...entry, runtime: 'node' }] }, /invalid advisory ID/],
    [{ version: 1, assessed: [{ ...entry, id: 'march-2026-hashdos' }] }, /invalid advisory ID/],
    [{ version: 1, assessed: [{ ...entry, id: 'CVE-2026-0001' }] }, /invalid advisory ID/],
    [{ version: 1, assessed: [{ ...entry, decision: 'accepted' }] }, /not-applicable/],
    [{ version: 1, assessed: [{ ...entry, reason: 'n/a' }] }, /reason/],
    [{ version: 1, assessed: [{ ...entry, record: 'https://example.test/442' }] }, /record/],
    [{ version: 1, assessed: [{ ...entry, assessedAt: '2026-13-45' }] }, /assessedAt/],
    [{ version: 1, assessed: [entry, { ...entry }] }, /duplicate/],
  ]) assert.throws(() => readAssessments(read(file)), pattern, JSON.stringify(file));
  assert.equal(assessmentFile, 'config/runtime-advisories.json');
});

test('an assessed advisory is shown but no longer keeps the tracking issue open (#443)', () => {
  const advisory = (id, published_at = '2026-11-17T04:00:24Z') => ({ ghsa_id: id, state: 'published', severity: 'medium', summary: 'Package downgrade', published_at, html_url: `https://example.test/${id}` });
  const assessed = [{ runtime: 'sparkle', id: 'GHSA-2222-3333-4444', decision: 'not-applicable', reason: 'Only package updates are affected.', record: 'https://github.com/YusukeIt0/dot-link/issues/442', assessedAt: '2026-11-23' }];
  const latest = { tag_name: '2.10.1', html_url: 'https://example.test/rel' };
  const quiet = releaseStatus(sparkle, '2.10.1', latest, [advisory('GHSA-2222-3333-4444')], assessed);
  assert.equal(quiet.security, false);
  assert.deepEqual(quiet.advisories, []);
  assert.deepEqual(quiet.assessed.map(a => [a.id, a.record]), [['GHSA-2222-3333-4444', 'https://github.com/YusukeIt0/dot-link/issues/442']]);
  const quietReport = renderIssue([quiet], '2026-11-30');
  assert.equal(quietReport.actionable, 0);
  assert.match(quietReport.body, /\| Sparkle \| 2\.10\.1 \| 2\.10\.1 \| no advisory \(1 assessed\) \|/);
  assert.deepEqual(decide({ number: 442, body: 'old' }, quietReport), { action: 'close', number: 442 });
  assert.equal(materiallyActionable(reviewState([quiet])), false);
  // The assessment matches one advisory for one runtime: a new advisory, or the same ID on another runtime, still reports.
  const mixed = releaseStatus(sparkle, '2.10.1', latest, [advisory('GHSA-2222-3333-4444'), advisory('GHSA-5555-6666-7777')], assessed);
  assert.equal(mixed.security, true);
  assert.deepEqual(mixed.advisories.map(a => a.id), ['GHSA-5555-6666-7777']);
  assert.deepEqual(reviewState([mixed]).sparkle.advisories, ['GHSA-5555-6666-7777']);
  const tunnel = sources.find(source => source.id === 'tunnel');
  assert.equal(releaseStatus(tunnel, 'v0.0.21', { tag_name: 'v0.0.21', html_url: 'x' }, [advisory('GHSA-2222-3333-4444')], assessed).security, true);
  // A failed lookup stays unknown regardless of assessments.
  assert.equal(releaseStatus(sparkle, '2.10.1', latest, null, assessed).security, null);
  // While the issue is open for another reason, the assessed advisory stays visible.
  const open = renderIssue([mixed], '2026-11-30');
  assert.match(open.body, /- Assessed as not applicable: \[GHSA-2222-3333-4444\]\(https:\/\/example\.test\/GHSA-2222-3333-4444\)\. See https:\/\/github\.com\/YusukeIt0\/dot-link\/issues\/442\./);
});

test('an advisory without a newer release asks for an assessment, not a version update (#443)', () => {
  const advisory = { ghsa_id: 'GHSA-2222-3333-4444', state: 'published', severity: 'medium', summary: 'x', published_at: '2026-11-17T00:00:00Z', html_url: 'https://example.test/a' };
  const securityOnly = renderIssue([releaseStatus(sparkle, '2.10.1', { tag_name: '2.10.1', html_url: 'x' }, [advisory])], '2026-11-23');
  assert.equal(securityOnly.actionable, 1);
  assert.match(securityOnly.body, /Next action: no newer release exists\. Check whether Dot Link uses the affected path\..*config\/runtime-advisories\.json/);
  assert.doesNotMatch(securityOnly.body, /prepare a PR that updates the version/);
  assert.doesNotMatch(securityOnly.body, /Why no automatic PR/);
  const both = renderIssue([releaseStatus(sparkle, '2.10.0', { tag_name: '2.10.1', html_url: 'x' }, [advisory])], '2026-11-23');
  assert.match(both.body, /Update available: 2\.10\.0 → 2\.10\.1/);
  assert.match(both.body, /Next action: prepare a PR that updates the version/);
  assert.doesNotMatch(both.body, /no newer release exists/);
});

test('the Security column says what was checked, so "no" cannot read as "no security content" (#636)', () => {
  const node = { id: 'node', name: 'Node.js 26', pinned: 'v26.15.0', latest: 'v26.15.0', outdated: false, security: false, findings: [], link: 'x' };
  const tunnel = { id: 'tunnel', name: 'tunnel-client', pinned: 'v0.0.22', latest: 'v0.0.23', outdated: true, security: false, advisories: [], findings: [], link: 'x', integrity: 'pins' };
  const { body } = renderIssue([node, tunnel], '2026-12-15');
  assert.match(body, /\| Node\.js 26 \| v26\.15\.0 \| v26\.15\.0 \| no \|/);
  assert.match(body, /\| tunnel-client \| v0\.0\.22 \| v0\.0\.23 \(newer\) \| no advisory \|/);
  assert.match(body, /Release notes are not read/);
});
