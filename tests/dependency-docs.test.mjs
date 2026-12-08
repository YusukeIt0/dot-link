import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const doc = readFileSync('docs/dependencies.md', 'utf8');
const manifest = JSON.parse(readFileSync('scripts/mac-runtime-manifest.json', 'utf8'));
const update = JSON.parse(readFileSync('config/mac-update.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const row = name => {
  const line = doc.split('\n').find(text => text.startsWith(`| ${name} |`));
  assert.ok(line, `missing row ${name}`);
  return line.split('|').map(cell => cell.trim())[2];
};

test('bundled runtime versions in the third-party table match their pins', () => {
  // These change only through reviewed PRs; the table must change with them.
  assert.equal(row('Node.js'), manifest.node.version.replace(/^v/, ''));
  assert.equal(row('whisper.cpp'), manifest.whisper.version.replace(/^v/, ''));
  assert.equal(row('OpenAI tunnel-client'), manifest.tunnel.version.replace(/^v/, ''));
  assert.equal(row('Sparkle'), update.sparkle.version);
});

test('npm dependency rows defer to package.json so Dependabot updates cannot leave stale versions', () => {
  for (const [name, dependency] of [['Even Hub SDK', '@evenrealities/even_hub_sdk'], ['@evenrealities/pretext', '@evenrealities/pretext'],
    ['h5wasm', 'h5wasm'], ['hyparquet', 'hyparquet'],
    ['ipaddr.js', 'ipaddr.js'], ['zod', 'zod'], ['standardwebhooks', 'standardwebhooks']]) {
    assert.ok(pkg.dependencies[dependency], `${dependency} is a direct dependency`);
    assert.equal(row(name), '`package.json` (exact pin)', name);
  }
});

test('project metadata and copyright match the published license texts', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.equal(pkg.license, 'Apache-2.0');
  assert.equal(lock.packages[''].license, pkg.license);
  const digest = createHash('sha256').update(readFileSync('LICENSE')).digest('hex');
  assert.equal(digest, 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30');
  for (const path of ['NOTICE', 'distribution/licenses/Dot-Link-legacy-MIT.txt']) {
    assert.match(readFileSync(path, 'utf8'), /Copyright \(c\) 2026 Dot Link contributors/);
  }
});

test('frontend notices identify the bundled SDK and pretext versions', () => {
  const notices = readFileSync('public/THIRD_PARTY_NOTICES.txt', 'utf8');
  for (const name of ['@evenrealities/even_hub_sdk', '@evenrealities/pretext']) {
    assert.ok(notices.includes(name + ' ' + pkg.dependencies[name]));
  }
});

test('standardwebhooks license notice and its recheck record name the pinned version', () => {
  // The package ships no license file; the bundled notice is hand-written, so a bump must recheck and update it.
  const version = pkg.dependencies.standardwebhooks;
  const notice = readFileSync('distribution/licenses/standardwebhooks-NOTICE.txt', 'utf8');
  assert.equal(notice.split('\n')[0], `standardwebhooks ${version}`);
  assert.ok(doc.includes(`(checked at ${version}; recheck`), 'docs/dependencies.md records the checked standardwebhooks version');
});

test('version-specific runtime texts name the pinned Node.js and tunnel-client versions', () => {
  // Plain-text copies that the table test above does not cover; each pin change must update them too.
  const development = readFileSync('docs/development.md', 'utf8');
  assert.ok(development.includes(`and CI use ${manifest.node.version.replace(/^v/, '')}, pinned in`), 'docs/development.md names the pinned Node.js version');
  const notices = readFileSync('distribution/licenses/tunnel-client-Go-NOTICES.txt', 'utf8');
  assert.equal(notices.split('\n')[0], `OpenAI tunnel-client ${manifest.tunnel.version} (darwin/arm64)`, 'regenerate with python3 scripts/tunnel-go-notices.py');
});
