import { defineConfig } from 'vite';
import { readFileSync } from 'node:fs';
import { evenBuild, evenReleasedVersions, sourceIdentity } from './scripts/lib/even-build.mjs';

const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const released = evenReleasedVersions(readFileSync(new URL('./docs/even-release-notes.md', import.meta.url), 'utf8'));

// Development and ordinary builds stay visibly Beta. Release mode is explicit.
export default defineConfig(({mode}) => {
  const {sourceCommit, dirty} = sourceIdentity();
  const build = {...evenBuild(version, mode, sourceCommit, dirty, released), exitDiagnostics: mode === 'exit-check'};
  return {
    base: './', worker: {format: 'es'},
    define: {'import.meta.env.VITE_APP_VERSION': JSON.stringify(build.displayVersion),
      'import.meta.env.VITE_EXIT_DIAGNOSTICS': JSON.stringify(build.exitDiagnostics ? '1' : '0')},
    plugins: [{name: 'even-build-identity', generateBundle() {
      for (const [path, fileName] of [
        ['LICENSE', 'Dot-Link-LICENSE.txt'],
        ['NOTICE', 'Dot-Link-NOTICE.txt'],
        ['distribution/licenses/Dot-Link-legacy-MIT.txt', 'Dot-Link-legacy-MIT.txt'],
      ]) {
        this.emitFile({type: 'asset', fileName, source: readFileSync(new URL(path, import.meta.url))});
      }
      this.emitFile({type: 'asset', fileName: 'build-info.txt', source: JSON.stringify(build, null, 2) + '\n'});
    }}],
  };
});
