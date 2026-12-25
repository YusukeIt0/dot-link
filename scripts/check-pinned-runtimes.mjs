// Weekly watch for pinned runtimes that Dependabot cannot track (#274).
// It never edits pins or checksums: it reports newer upstream versions and
// advisories in one tracking issue so a reviewed PR can update each version
// together with its integrity data.
import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const marker = '<!-- dot-link-pinned-runtime-watch:v1 -->';
export const title = 'Pinned runtime updates available';
export const nodeWorkflows = ['.github/workflows/ci.yml', '.github/workflows/pages.yml', '.github/workflows/pinned-runtime-watch.yml'];
export const sources = [
  { id: 'sparkle', name: 'Sparkle', repo: 'sparkle-project/Sparkle', file: 'config/mac-update.json',
    integrity: 'version and sha256 in `config/mac-update.json` (verified by `scripts/prepare-sparkle.mjs`)' },
  { id: 'tunnel', name: 'tunnel-client', repo: 'openai/tunnel-client', file: 'scripts/mac-runtime-manifest.json',
    integrity: 'version, URL and sha256 in `scripts/mac-runtime-manifest.json`' },
  { id: 'whisper', name: 'whisper.cpp', repo: 'ggml-org/whisper.cpp', file: 'scripts/mac-runtime-manifest.json',
    integrity: 'version, URL and sha256 in `scripts/mac-runtime-manifest.json`' },
];

export function parseVersion(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(value ?? '').trim());
  return match ? match.slice(1).map(Number) : null;
}
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  if (!x || !y) throw new Error(`Unrecognized version: ${!x ? a : b}`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// Whether an advisory's version range covers the pinned version. Anything but a plain
// comparator list ("<= 2.11.0", ">= 2.2.0, <= 2.9.5") returns null: a range that cannot
// be read must keep the advisory visible, never clear it (#653).
export function rangeCovers(range, pinned) {
  const pin = parseVersion(pinned);
  if (!pin) throw new Error(`Unrecognized version: ${pinned}`);
  let covered = true;
  for (const part of String(range ?? '').split(',')) {
    const match = /^\s*(<=|>=|<|>|=)\s*v?(\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?\s*$/.exec(part);
    if (!match) return null;
    // Pins are stable releases, which sort after any prerelease of the same version.
    const order = compareVersions(pinned, match[2]) || (match[3] ? 1 : 0);
    covered &&= { '<': order < 0, '<=': order <= 0, '>': order > 0, '>=': order >= 0, '=': order === 0 }[match[1]];
  }
  return covered;
}

// nodejs.org's vulnerability posts. The release list's security flag can stay false when
// the impact is confirmed after the release, as for v26.15.1 (#653). The feed carries
// titles, links and dates only. Any entry that cannot be read fails the whole feed.
export const nodeFeed = 'https://nodejs.org/en/feed/vulnerability.xml';
export function parseNodeFeed(xml) {
  const items = String(xml).match(/<item[\s>][\s\S]*?<\/item>/g) ?? [];
  if (!items.length) throw new Error('No posts in the Node.js vulnerability feed');
  return items.map(item => {
    const title = /<title><!\[CDATA\[([\s\S]*?)\]\]><\/title>/.exec(item)?.[1];
    const slug = /<link>https:\/\/nodejs\.org\/en\/blog\/vulnerability\/([\w.-]+)<\/link>/.exec(item)?.[1];
    const published = Date.parse(/<pubDate>([^<]+)<\/pubDate>/.exec(item)?.[1]);
    if (!title || !slug || Number.isNaN(published)) throw new Error('Unrecognized post in the Node.js vulnerability feed');
    return { title, slug, link: `https://nodejs.org/en/blog/vulnerability/${slug}`, date: new Date(published).toISOString().slice(0, 10) };
  });
}

// Read recent posts and compare the versions they name on the pinned line. `covers` is true
// when a post names a newer version, false when the newest one it names is the pin or
// older, and null when it names none on this line. An announcement keeps its date when the
// fixed versions are added later, so reading starts before the pinned release; from that
// earlier period, only a post that names a newer version matters.
const nodePostWindowDays = 90;
export async function nodeAdvisories(index, pinned, readFeed, readPost) {
  const major = parseVersion(pinned)?.[0], released = index.find(row => row.version === pinned)?.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(released ?? '')) throw new Error('No release date for the pinned Node.js version');
  const since = new Date(Date.parse(released) - nodePostWindowDays * 86_400_000).toISOString().slice(0, 10);
  const posts = [];
  for (const post of parseNodeFeed(await readFeed()).filter(post => post.date >= since)) {
    const versions = [...String(await readPost(post.slug)).matchAll(/(?<![\w.])v?(\d+\.\d+\.\d+)(?![\w-]|\.\d)/g)]
      .map(match => match[1]).filter(version => parseVersion(version)[0] === major);
    const covers = versions.length ? versions.some(version => compareVersions(version, pinned) > 0) : null;
    if (covers || post.date >= released) posts.push({ ...post, covers });
  }
  return posts;
}

// Read every pin from the repository; inconsistent Node pins are themselves a finding.
export function readPins(read = path => readFileSync(path, 'utf8')) {
  const manifest = JSON.parse(read('scripts/mac-runtime-manifest.json'));
  const update = JSON.parse(read('config/mac-update.json'));
  const ci = nodeWorkflows.map(path => {
    const values = [...read(path).matchAll(/node-version:\s*'([^']+)'/g)].map(match => match[1]);
    return { path, values };
  });
  return { node: manifest.node.version, nodeCi: ci, sparkle: update.sparkle.version,
    tunnel: manifest.tunnel.version, whisper: manifest.whisper.version };
}

export const eolWarningDays = 180;
// index.json is nodejs.org's release list (newest first) with npm and security flags.
// schedule is nodejs/Release schedule.json (null when unavailable): end-of-life of the
// pinned major cannot be seen from releases alone, because none appear after it.
// posts is the nodeAdvisories result; null means the lookup failed, so security is unknown.
export function nodeStatus(index, pinned, ci, schedule = null, today = new Date().toISOString().slice(0, 10), posts = [], assessments = []) {
  const major = parseVersion(pinned)?.[0];
  if (major === undefined) throw new Error('Unrecognized Node pin');
  const line = index.filter(row => parseVersion(row.version)?.[0] === major);
  const current = line.find(row => row.version === pinned);
  const latest = line.reduce((best, row) => !best || compareVersions(row.version, best.version) > 0 ? row : best, null);
  const newer = line.filter(row => compareVersions(row.version, pinned) > 0);
  const findings = [];
  const mismatched = ci.flatMap(({ path, values }) => values.filter(value => `v${value}` !== pinned).map(value => `${path} uses ${value}`));
  if (!current) findings.push(`Pinned ${pinned} is not in the official release list.`);
  if (mismatched.length) findings.push(`CI and the bundled runtime differ: ${mismatched.join('; ')} (bundled ${pinned}).`);
  if (!ci.some(({ values }) => values.length)) findings.push('No CI node-version pin was found.');
  const latestLts = index.filter(row => row.lts).reduce((best, row) => !best || compareVersions(row.version, best.version) > 0 ? row : best, null);
  const end = schedule?.[`v${major}`]?.end;
  let eol = null;
  if (!schedule) findings.push('Node.js release schedule unavailable, so end-of-life status is unknown. Rerun the watch or check https://github.com/nodejs/Release.');
  else if (!/^\d{4}-\d{2}-\d{2}$/.test(end ?? '')) findings.push(`No end-of-life date for Node.js ${major} in the release schedule.`);
  else {
    const days = Math.round((Date.parse(end) - Date.parse(today)) / 86_400_000);
    eol = { end, days };
    if (days <= eolWarningDays) findings.push(`Node.js ${major} reaches end-of-life on ${end} (${days < 0 ? `${-days} days ago` : `in ${days} days`}). Plan the bundled runtime and CI move to a supported LTS major${latestLts && parseVersion(latestLts.version)[0] > major ? ` (latest LTS: ${latestLts.version})` : ''}.`);
  }
  if (!posts) findings.push(`Node.js vulnerability posts unavailable, so security status is unknown. Rerun the watch or check https://nodejs.org/en/blog/vulnerability.`);
  // Only a post that names no version on the line can be assessed; a named fix needs an update.
  const assessment = post => assessments.find(entry => entry.runtime === 'node' && entry.id === post.slug);
  const vague = (posts ?? []).filter(post => post.covers === null), unclear = vague.filter(post => !assessment(post));
  for (const post of unclear) findings.push(`[${plain(post.title)}](${post.link}) names no Node.js ${major} version, so security status is unknown. Read it to see whether ${pinned} is affected.`);
  const advisories = (posts ?? []).filter(post => post.covers).map(post => ({ id: post.slug, title: post.title, url: post.link }));
  const flagged = newer.some(row => row.security === true);
  return {
    id: 'node', name: `Node.js ${major} (CI and bundled Mac runtime)`, pinned, latest: latest?.version ?? pinned,
    outdated: newer.length > 0, flagged, advisories,
    assessed: vague.filter(assessment).map(post => ({ id: post.slug, url: post.link, record: assessment(post).record })),
    security: flagged || advisories.length > 0 ? true : !posts || unclear.length ? null : false, eol,
    npm: { pinned: current?.npm ?? 'unknown', latest: latest?.npm ?? 'unknown' },
    link: latest ? `https://nodejs.org/en/blog/release/${latest.version}` : 'https://nodejs.org/en/about/previous-releases',
    integrity: 'version, URL and sha256 in `scripts/mac-runtime-manifest.json` (official SHASUMS256), plus node-version in CI workflows',
    findings,
  };
}

// Advisories the maintainer has assessed as not applicable (#443). Each entry names one
// advisory for one runtime, with the reason and the issue holding the assessment. An
// assessed advisory is shown but no longer keeps the tracking issue open; any other
// advisory, a newer version or a failed lookup still does. Invalid entries fail loudly.
export const assessmentFile = 'config/runtime-advisories.json';
const assessmentKeys = ['runtime', 'id', 'decision', 'reason', 'record', 'assessedAt'];
export function readAssessments(read = path => readFileSync(path, 'utf8')) {
  const file = JSON.parse(read(assessmentFile));
  if (file?.version !== 1 || !Array.isArray(file.assessed) || Object.keys(file).sort().join() !== 'assessed,version') {
    throw new Error(`${assessmentFile} must be {"version": 1, "assessed": [...]}`);
  }
  const seen = new Set();
  return file.assessed.map((entry, index) => {
    const where = `${assessmentFile} assessed[${index}]`;
    if (!entry || typeof entry !== 'object' || Object.keys(entry).sort().join() !== [...assessmentKeys].sort().join()) {
      throw new Error(`${where} must have exactly: ${assessmentKeys.join(', ')}`);
    }
    if (entry.runtime !== 'node' && !sources.some(source => source.id === entry.runtime)) throw new Error(`${where}: unknown runtime ${entry.runtime}`);
    // Node.js has no GitHub advisories: its entries name a vulnerability post by its URL slug.
    if (!(entry.runtime === 'node' ? /^[a-z0-9][a-z0-9_.-]*$/ : /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/).test(entry.id)) throw new Error(`${where}: invalid advisory ID ${entry.id}`);
    if (entry.decision !== 'not-applicable') throw new Error(`${where}: decision must be not-applicable`);
    if (typeof entry.reason !== 'string' || entry.reason.trim().length < 20) throw new Error(`${where}: reason must explain why it does not apply`);
    if (!/^https:\/\/github\.com\/YusukeIt0\/dot-link\/issues\/[1-9]\d*$/.test(entry.record)) throw new Error(`${where}: record must link the issue holding the assessment`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.assessedAt) || Number.isNaN(Date.parse(entry.assessedAt))) throw new Error(`${where}: assessedAt must be YYYY-MM-DD`);
    const key = `${entry.runtime}:${entry.id}`;
    if (seen.has(key)) throw new Error(`${where}: duplicate assessment for ${key}`);
    seen.add(key);
    return entry;
  });
}

// `advisories === null` means the lookup failed: security status is unknown, never "no".
// An advisory counts unless its ranges are readable and all of them exclude the pinned
// version. Publication time says nothing about that (#653).
export function releaseStatus(source, pinned, latest, advisories, assessments = []) {
  if (!latest?.tag_name) throw new Error(`No latest release for ${source.repo}`);
  const relevant = (advisories ?? []).filter(a => a.state === 'published' && !(a.vulnerabilities?.length && a.vulnerabilities.every(v => rangeCovers(v.vulnerable_version_range, pinned) === false)))
    .map(a => ({ id: a.ghsa_id, severity: a.severity ?? 'unknown', summary: String(a.summary ?? '').slice(0, 160), url: a.html_url }));
  const assessment = advisory => assessments.find(entry => entry.runtime === source.id && entry.id === advisory.id);
  const unassessed = relevant.filter(advisory => !assessment(advisory));
  return {
    id: source.id, name: source.name, pinned, latest: latest.tag_name,
    outdated: compareVersions(latest.tag_name, pinned) > 0,
    security: advisories === null ? null : unassessed.length > 0, advisories: unassessed,
    assessed: relevant.filter(assessment).map(advisory => ({ ...advisory, record: assessment(advisory).record })),
    link: latest.html_url, integrity: source.integrity,
    findings: advisories === null ? ['Advisory lookup failed, so security status is unknown. Rerun the watch or check upstream advisories manually.'] : [],
  };
}

const plain = value => String(value).replace(/[\r\n]+/g, ' ').replace(/[\[\]<>|`]/g, '').slice(0, 160);
const cell = value => String(value).replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
export function renderIssue(rows, checkedAt) {
  const actionable = rows.filter(row => row.outdated || row.security || row.findings.length);
  const lines = [marker, '', `Weekly pinned-runtime watch, checked ${checkedAt}. Dependabot does not track these pins, so this issue reports them instead of opening an automatic PR: each update must change the version together with its URL/checksum and keep integrity verification. See [dependency updates](https://github.com/YusukeIt0/dot-link/blob/main/docs/dependency-updates.md).`, '',
    '| Runtime | Pinned | Latest | Security | Upstream |', '| --- | --- | --- | --- | --- |'];
  for (const row of rows) {
    const npm = row.npm ? ` (npm ${row.npm.pinned} → ${row.npm.latest})` : '';
    const assessed = row.assessed?.length ? ` (${row.assessed.length} assessed)` : '';
    // 'no advisory' means that no published advisory covers the pinned version.
    const none = row.id === 'node' ? 'no' : 'no advisory';
    const security = `${row.security === null ? 'unknown' : row.security ? 'yes' : none}${assessed}`;
    lines.push(`| ${cell(row.name)} | ${cell(row.pinned)}${npm} | ${cell(row.latest)}${row.outdated ? ' (newer)' : ''} | ${security} | [release](${row.link}) |`);
  }
  lines.push('', 'Security: for Node.js, whether a newer release on the pinned line is marked as a security release, or a recent official vulnerability post names a newer version on that line; for the others, whether a published GitHub security advisory covers the pinned version. An advisory whose version range cannot be read counts as covering it. Release notes are not read, so read them before setting priority: a release can fix security issues without an advisory.');
  for (const row of actionable) {
    lines.push('', `### ${row.name}`);
    if (row.outdated) lines.push(`- Update available: ${row.pinned} → ${row.latest}.`);
    if (row.id === 'node') for (const post of row.advisories ?? []) lines.push(`- Node.js security post: [${plain(post.title)}](${post.url}). Read it for severity before setting priority; exposure in Dot Link is not established by this watch.`);
    else for (const advisory of row.advisories ?? []) lines.push(`- Advisory [${advisory.id}](${advisory.url}) (${advisory.severity}): ${cell(advisory.summary)}. Reported upstream; exposure in Dot Link is not established by this watch.`);
    for (const advisory of row.assessed ?? []) lines.push(`- Assessed as not applicable: [${advisory.id}](${advisory.url}). See ${advisory.record}.`);
    if (row.id === 'node' && row.flagged) lines.push('- A newer release on this line is marked as a security release.');
    for (const finding of row.findings) lines.push(`- ${finding}`);
    if (row.outdated) {
      lines.push(`- Why no automatic PR: ${row.integrity} must change together and be verified against upstream before review.`);
      lines.push('- Next action: prepare a PR that updates the version and integrity data, run the existing checks, and record the source/build identity for the maintainer decision.');
    } else if (row.id === 'node' && row.security) {
      lines.push('- Next action: the post names a version that the release list does not have yet. Read it and update as soon as that release is available.');
    } else if (row.security) {
      lines.push(`- Next action: no newer release exists. Check whether Dot Link uses the affected path. If it does not, record the assessment in \`${assessmentFile}\` with the reason and the issue that holds it. If it does, mitigate now and update once a fixed release is published.`);
    }
  }
  return { body: lines.join('\n') + '\n', actionable: actionable.length };
}

// Pure decision used by the CLI and tests: one tracking issue, updated in place.
export function decide(existing, report) {
  if (report.actionable === 0) return existing ? { action: 'close', number: existing.number } : { action: 'none' };
  if (!existing) return { action: 'create' };
  const unchanged = existing.body?.replace(/checked [^.]+\./, '') === report.body.replace(/checked [^.]+\./, '');
  return unchanged ? { action: 'none', number: existing.number } : { action: 'update', number: existing.number };
}

// Material review state (#368): versions, security, advisory IDs, stable findings
// and whether the EOL warning applies. Day counts are excluded, and a failed lookup
// carries the previous value forward, so neither a countdown nor a transient failure
// (or its recovery) counts as a change. Stored in the issue body for next week.
const reviewMarker = '<!-- dot-link-pinned-runtime-review-state:';
const transient = finding => /unavailable|lookup failed|reaches end-of-life on/.test(finding);
export function reviewState(rows, previous = {}) {
  return Object.fromEntries(rows.map(row => {
    const before = previous[row.id] ?? {};
    const unknown = row.security === null;
    return [row.id, {
      pinned: row.pinned, latest: row.latest, outdated: row.outdated,
      security: unknown ? before.security ?? null : row.security,
      advisories: unknown ? before.advisories ?? [] : (row.advisories ?? []).map(a => a.id).sort(),
      findings: row.findings.filter(finding => !transient(finding)),
      ...(row.id === 'node' ? {
        eolWarning: row.eol ? row.eol.days <= eolWarningDays : before.eolWarning ?? null,
        eolEnd: row.eol?.end ?? before.eolEnd ?? null,
      } : {}),
    }];
  }));
}
export const materiallyActionable = state => Object.values(state)
  .some(row => row.outdated || row.security === true || row.findings.length > 0 || row.eolWarning === true);
export const withReviewState = (body, state) => `${body}${reviewMarker}${Buffer.from(JSON.stringify(state)).toString('base64url')} -->\n`;
export function readReviewState(body) {
  const match = String(body ?? '').match(/<!-- dot-link-pinned-runtime-review-state:([A-Za-z0-9_-]+) -->/);
  try { return match ? JSON.parse(Buffer.from(match[1], 'base64url').toString('utf8')) : null; } catch { return null; }
}

// Only a new or materially changed actionable report asks dotsweeper to investigate.
// Unchanged, no-action and close decisions, day counts and failed lookups never do.
export function reviewTarget(decision, createdUrl = '', previous = null, state = {}) {
  if (!materiallyActionable(state)) return null;
  if (decision.action === 'update') return JSON.stringify(previous) === JSON.stringify(state) ? null : decision.number;
  if (decision.action !== 'create') return null;
  const match = String(createdUrl).trim().match(/\/issues\/(\d+)$/);
  return match ? Number(match[1]) : null;
}

const advisoryPage = 100;
async function request(url, token) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'dot-link-pinned-runtime-watch' };
  if (token && url.startsWith('https://api.github.com/')) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} request failed: ${response.status}`);
  return response;
}
const json = async (url, token) => (await request(url, token)).json();
const text = async url => (await request(url)).text();
// The published page is rendered from this Markdown source, which has no site navigation.
async function readNodePost(slug) {
  const source = `https://raw.githubusercontent.com/nodejs/nodejs.org/main/apps/site/pages/en/blog/vulnerability/${slug}`;
  try { return await text(`${source}.md`); } catch (error) {
    if (!/request failed: 404$/.test(error.message)) throw error;
    return text(`${source}.mdx`);
  }
}

async function main() {
  const token = process.env.GH_TOKEN;
  const pins = readPins();
  const assessments = readAssessments();
  let schedule = null;
  try { schedule = await json('https://raw.githubusercontent.com/nodejs/Release/main/schedule.json'); } catch { /* Unknown, reported as a finding. */ }
  const index = await json('https://nodejs.org/dist/index.json');
  let posts = null;
  try { posts = await nodeAdvisories(index, pins.node, () => text(nodeFeed), readNodePost); } catch { /* Unknown, reported as a finding. */ }
  const rows = [nodeStatus(index, pins.node, pins.nodeCi, schedule, undefined, posts, assessments)];
  for (const source of sources) {
    const api = `https://api.github.com/repos/${source.repo}`;
    const latest = await json(`${api}/releases/latest`, token);
    let advisories = null;
    try {
      const page = await json(`${api}/security-advisories?state=published&per_page=${advisoryPage}`, token);
      // A full page may hide older advisories that still cover the pin: unknown, not clean.
      if (page.length < advisoryPage) advisories = page;
    } catch { /* Unknown, reported as a finding; never treated as no advisories. */ }
    rows.push(releaseStatus(source, pins[source.id], latest, advisories, assessments));
  }
  const rendered = renderIssue(rows, new Date().toISOString().slice(0, 10));
  if (!process.argv.includes('--issue')) { console.log(rendered.body); return; }
  const gh = args => execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 2_000_000 });
  // Not search: the index lags. Only an issue opened by this workflow's bot counts.
  const open = JSON.parse(gh(['issue', 'list', '--state', 'open', '--json', 'number,body,author', '--limit', '200']))
    .find(issue => issue.body?.startsWith(marker) && issue.author?.login === 'app/github-actions');
  const previous = readReviewState(open?.body);
  const state = reviewState(rows, previous ?? {});
  const report = { ...rendered, body: withReviewState(rendered.body, state) };
  console.log(report.body);
  const decision = decide(open, report);
  const created = decision.action === 'create' ? gh(['issue', 'create', '--title', title, '--body', report.body]) : '';
  if (decision.action === 'update') gh(['issue', 'edit', String(decision.number), '--body', report.body]);
  if (decision.action === 'close') gh(['issue', 'close', String(decision.number), '--comment', `All pinned runtimes are current, with no unassessed advisories, as of ${new Date().toISOString().slice(0, 10)}.`]);
  console.log(`Tracking issue: ${decision.action}${decision.number ? ` #${decision.number}` : ''}`);
  const review = reviewTarget(decision, created, previous, state);
  if (!review && ['create', 'update'].includes(decision.action)) console.log('Review not requested: no material change, or the created issue number could not be read.');
  if (review && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `review_issue=${review}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
