import { execFileSync } from 'node:child_process';

const numeric = version => {
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error(`Version must be numeric: ${version}`);
  return version.split('.').map(Number);
};
const compareVersions = (a, b) => {
  const [x, y] = [numeric(a), numeric(b)];
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
};
/**
 * The version a Beta previews. A source version that is already released is
 * followed by its next patch (0.6.0 released -> 0.6.1 Beta); a version raised
 * ahead of release is shown as is. Package and update numbers are unchanged.
 */
export function upcomingVersion(version, released = []) {
  numeric(version);
  const latest = released.reduce((max, value) => max === undefined || compareVersions(value, max) > 0 ? value : max, undefined);
  if (latest === undefined || compareVersions(version, latest) > 0) return version;
  if (compareVersions(version, latest) < 0) throw new Error(`Source version ${version} is older than the released ${latest}`);
  const [major, minor, patch] = numeric(version);
  return `${major}.${minor}.${patch + 1}`;
}
/**
 * Released Even version: package.json where this branch left main. Release notes
 * cannot tell, because a raised version gets its heading before it is released.
 * Without Git history (a source archive) nothing is known and the version shows as is.
 */
export function evenReleasedVersions() {
  const options = {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']};
  for (const main of ['origin/main', 'main']) {
    try {
      const base = execFileSync('git', ['merge-base', 'HEAD', main], options).trim();
      return [JSON.parse(execFileSync('git', ['show', `${base}:package.json`], options)).version];
    } catch { /* try the next reference */ }
  }
  return [];
}
/** Released Mac versions are the items of the signed update feed, updates/mac/appcast.xml. */
export const macReleasedVersions = feed => [...feed.matchAll(/<sparkle:shortVersionString>(\d+\.\d+\.\d+)<\/sparkle:shortVersionString>/g)].map(match => match[1]);

export function evenBuild(version, mode, sourceCommit, dirty, released = []) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Even package version must be numeric');
  const channel = mode === 'release' ? 'release' : 'beta';
  return { version, channel, displayVersion: channel === 'beta' ? `${upcomingVersion(version, released)} Beta` : version, sourceCommit, dirty };
}
export function sourceIdentity() {
  try {
    const options = {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']};
    return {
      sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], options).trim(),
      branch: execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], options).trim(),
      dirty: !!execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], options).trim(),
    };
  } catch {
    // Source archives can still build for development, but cannot produce a
    // falsely attributed physical-test package.
    return {sourceCommit: null, dirty: true};
  }
}
export function assertBetaBuild(build, version, source, released = []) {
  if (source.branch === 'main') throw new Error('Main uses release packaging, not Beta');
  if (build.channel !== 'beta' || build.version !== version || build.displayVersion !== `${upcomingVersion(version, released)} Beta`) throw new Error('Rebuild the current version in Beta mode before packaging');
  if (build.sourceCommit !== source.sourceCommit || build.dirty || source.dirty) throw new Error('Beta package requires a clean, matching source commit; commit changes and rebuild');
}

export function assertReleaseBuild(build, version, source) {
  if (source.branch !== 'main') throw new Error('Release packaging requires the merged main checkout');
  if (build.channel !== 'release' || build.version !== version || build.displayVersion !== version || build.exitDiagnostics !== false) throw new Error('Release packaging requires release mode without Beta or diagnostics');
  if (!build.sourceCommit || build.sourceCommit !== source.sourceCommit || build.dirty || source.dirty) throw new Error('Release package requires a clean, matching source commit');
}
