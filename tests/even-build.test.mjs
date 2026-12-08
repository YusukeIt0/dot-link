import test from 'node:test';
import assert from 'node:assert/strict';
import {evenBuild, assertBetaBuild, assertReleaseBuild} from '../scripts/lib/even-build.mjs';
test('ordinary builds stay visibly Beta; release requires explicit mode', () => {
  for (const mode of ['production', 'development', 'beta']) {
    const build = evenBuild('0.3.5', mode, 'commit', false);
    assert.equal(build.displayVersion, '0.3.5 Beta');
    assertBetaBuild(build, '0.3.5', {sourceCommit: 'commit', dirty: false});
  }
  assert.throws(() => assertBetaBuild(evenBuild('0.3.5', 'beta', 'commit', false), '0.3.5', {sourceCommit: 'commit', dirty: false, branch: 'main'}), /Main/);
  const release = evenBuild('0.3.5', 'release', 'commit', false);
  assert.equal(release.displayVersion, '0.3.5');
  assert.throws(() => assertBetaBuild(release, '0.3.5', {sourceCommit: 'commit', dirty: false}), /Beta/);
});
test('packaging rejects stale versions, commits, and uncommitted build inputs', () => {
  const build = evenBuild('0.3.5', 'beta', 'commit', false);
  for (const [candidate, version, source] of [
    [build, '0.3.6', {sourceCommit: 'commit', dirty: false}],
    [build, '0.3.5', {sourceCommit: 'other', dirty: false}],
    [{...build, dirty: true}, '0.3.5', {sourceCommit: 'commit', dirty: false}],
    [build, '0.3.5', {sourceCommit: 'commit', dirty: true}],
  ]) assert.throws(() => assertBetaBuild(candidate, version, source));
});


test('release packaging requires main, matching clean source, no Beta and diagnostics disabled', () => {
  const source = {sourceCommit: 'commit', dirty: false, branch: 'main'};
  const build = {...evenBuild('0.3.9', 'release', 'commit', false), exitDiagnostics: false};
  assertReleaseBuild(build, '0.3.9', source);
  for (const candidate of [{...build, channel: 'beta'}, {...build, displayVersion: '0.3.9 Beta'}, {...build, exitDiagnostics: true}, {...build, dirty: true}, {...build, sourceCommit: null}]) {
    assert.throws(() => assertReleaseBuild(candidate, '0.3.9', source));
  }
  for (const candidate of [{...source, branch: 'work'}, {...source, branch: 'HEAD'}, {...source, dirty: true}, {...source, sourceCommit: 'other'}]) {
    assert.throws(() => assertReleaseBuild(build, '0.3.9', candidate));
  }
  assert.throws(() => assertReleaseBuild(build, '0.3.10', source));
});

test('Beta builds preview the upcoming version, never a released one', async () => {
  const {upcomingVersion, evenReleasedVersions, macReleasedVersions} = await import('../scripts/lib/even-build.mjs');
  assert.equal(upcomingVersion('0.6.0', ['0.5.19', '0.6.0']), '0.6.1');
  assert.equal(upcomingVersion('0.6.1', ['0.6.0']), '0.6.1', 'a version raised ahead of release is shown as is');
  assert.equal(upcomingVersion('0.5.4', ['0.5.3']), '0.5.4', 'an Even version raised on a branch, with its notes heading, is shown as is');
  assert.equal(upcomingVersion('0.3.5', []), '0.3.5');
  assert.equal(upcomingVersion('0.9.9', ['0.9.9']), '0.9.10');
  assert.equal(upcomingVersion('0.10.0', ['0.9.9']), '0.10.0', 'versions compare numerically');
  assert.throws(() => upcomingVersion('0.5.9', ['0.6.0']), /older/);
  const build = evenBuild('0.5.3', 'beta', 'commit', false, ['0.4.17', '0.5.3']);
  assert.equal(build.version, '0.5.3', 'the package version Even Hub sees is unchanged');
  assert.equal(build.displayVersion, '0.5.4 Beta');
  assertBetaBuild(build, '0.5.3', {sourceCommit: 'commit', dirty: false}, ['0.5.3']);
  assert.throws(() => assertBetaBuild(evenBuild('0.5.3', 'beta', 'commit', false), '0.5.3', {sourceCommit: 'commit', dirty: false}, ['0.5.3']), /Beta mode/);
  assert.equal(evenBuild('0.5.3', 'release', 'commit', false, ['0.5.3']).displayVersion, '0.5.3');

  // The repository's own records: every heading and feed item parses, and the current source previews a newer version.
  const {readFileSync} = await import('node:fs');
  // Even's record is main's version at the merge base; shallow or archived checkouts have none.
  const main = evenReleasedVersions();
  assert.ok(main.length <= 1 && main.every(version => /^\d+\.\d+\.\d+$/.test(version)));
  const feed = macReleasedVersions(readFileSync('updates/mac/appcast.xml', 'utf8'));
  assert.ok(feed.length > 0);
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')).version;
  const mac = readFileSync('native/DotLinkSetup/Info.plist', 'utf8').match(/<key>CFBundleShortVersionString<\/key><string>([^<]+)</)[1];
  for (const [source, released] of [[pkg, main], [mac, feed]]) {
    assert.ok(!released.includes(upcomingVersion(source, released)), `${source} Beta must not reuse a released version`);
  }
});
