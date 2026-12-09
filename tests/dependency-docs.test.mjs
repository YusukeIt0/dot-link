import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const doc = readFileSync('docs/dependencies.md', 'utf8');
const manifest = JSON.parse(readFileSync('scripts/mac-runtime-manifest.json', 'utf8'));
const update = JSON.parse(readFileSync('config/mac-update.json', 'utf8'));
const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const frontendNotices = readFileSync('public/THIRD_PARTY_NOTICES.txt', 'utf8');
const row = name => {
  const line = doc.split('\n').find(text => text.startsWith(`| ${name} |`));
  assert.ok(line, `missing row ${name}`);
  return line.split('|').map(cell => cell.trim())[2];
};

// What is checked is derived from package.json, src/ imports and the Mac payload
// rules, never from a list in this file: a new, updated or removed npm package
// cannot skip the documentation and notice checks (#161, #211, #537, #576, #581).
const PINNED = '`package.json` (exact pin)';
const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)/i;
const NPM_HEADER = /^(@?[a-z0-9][\w.-]*(?:\/[\w.-]+)?) (\d+\.\d+\.\d+\S*)$/i;

const packageName = specifier => specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
// A row names its npm package in backticks, or by its plain component name.
const pinnedRows = text => text.split('\n')
  .map(line => line.split('|').map(cell => cell.trim()))
  .filter(cells => cells.length > 3 && cells[2] === PINNED)
  .map(cells => cells[1].match(/`([^`]+)`/)?.[1] ?? cells[1]);

function tableProblems(text, dependencies) {
  const names = pinnedRows(text);
  const rows = new Set(names);
  return [
    ...[...rows].filter(name => names.indexOf(name) !== names.lastIndexOf(name))
      .map(name => `docs/dependencies.md has more than one row for ${name}`),
    ...Object.keys(dependencies).filter(name => !rows.has(name))
      .map(name => `docs/dependencies.md needs a "${PINNED}" row for runtime dependency ${name}`),
    ...[...rows].filter(name => !dependencies[name])
      .map(name => `docs/dependencies.md row ${name} is not a runtime dependency in package.json`),
  ];
}

function sourceImports(directory) {
  const names = new Set();
  for (const entry of readdirSync(directory, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.(?:[cm]?[jt]s|tsx?)$/.test(entry.name)) continue;
    const source = readFileSync(join(entry.parentPath, entry.name), 'utf8');
    for (const [, specifier] of source.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      if (!/^[./]|^node:|^virtual:/.test(specifier)) names.add(packageName(specifier));
    }
  }
  return names;
}

const noticeEntries = text => text.split('\n')
  .flatMap((line, index, lines) => /^={10,}$/.test(lines[index - 1] ?? '') ? [line.trim()] : [])
  .map(header => header.match(NPM_HEADER)).filter(Boolean)
  .map(([, name, version]) => ({ name, version }));

function frontendProblems(imports, text, installed) {
  const entries = noticeEntries(text);
  return [
    ...[...imports].filter(name => !entries.some(entry => entry.name === name && entry.version === installed(name)))
      .map(name => `public/THIRD_PARTY_NOTICES.txt needs an entry "${name} ${installed(name)}" for the bundled frontend import`),
    ...entries.filter(entry => !imports.has(entry.name))
      .map(entry => `public/THIRD_PARTY_NOTICES.txt lists ${entry.name}, which src/ no longer imports`),
  ];
}

// Mirrors copyDependency() in scripts/build-mac-app.mjs: runtime dependencies and
// qrcode, with their transitive dependencies resolved from nested node_modules first.
function payloadPackages(root, names) {
  const shipped = new Map();
  const visit = (name, from) => {
    let path = join(from, 'node_modules', name);
    if (!existsSync(join(path, 'package.json'))) path = join(root, 'node_modules', name);
    if (shipped.has(path)) return;
    const meta = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    shipped.set(path, meta);
    for (const dependency of Object.keys(meta.dependencies ?? {})) visit(dependency, path);
  };
  for (const name of names) visit(name, root);
  return shipped;
}

function payloadLicenseProblems(shipped, text) {
  const entries = noticeEntries(text);
  return [...shipped].filter(([path, meta]) => !readdirSync(path).some(file => LICENSE_FILE.test(file))
      && !entries.some(entry => entry.name === meta.name && entry.version === meta.version))
    .map(([path, meta]) => `${meta.name} ${meta.version} ships in the Mac payload without a license file (${path}) or a frontend notice`);
}

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function noticeVersionProblems(files, installed) {
  const problems = [];
  for (const [file, text] of files) {
    for (const [name, version] of installed) {
      for (const [, named] of text.matchAll(new RegExp(`(?<![\\w@/.-])${escape(name)}[ @]v?(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?)`, 'g'))) {
        if (named !== version) problems.push(`${file} names ${name} ${named}, but ${version} is installed`);
      }
    }
  }
  return problems;
}

const root = process.cwd();
const installedVersion = name => JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
const payload = payloadPackages(root, [...Object.keys(pkg.dependencies), 'qrcode']);

test('bundled runtime versions in the third-party table match their pins', () => {
  // These change only through reviewed PRs; the table must change with them.
  assert.equal(row('Node.js'), manifest.node.version.replace(/^v/, ''));
  assert.equal(row('whisper.cpp'), manifest.whisper.version.replace(/^v/, ''));
  assert.equal(row('OpenAI tunnel-client'), manifest.tunnel.version.replace(/^v/, ''));
  assert.equal(row('Sparkle'), update.sparkle.version);
});

test('every runtime npm dependency has exactly one table row that defers to the exact package.json pin', () => {
  assert.deepEqual(tableProblems(doc, pkg.dependencies), []);
  const loose = Object.entries({ ...pkg.dependencies, ...pkg.devDependencies }).filter(([, version]) => !EXACT.test(version));
  assert.deepEqual(loose, [], 'docs/dependencies.md states npm dependencies are pinned exactly');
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

test('frontend notices list exactly the npm packages src/ bundles, at their installed versions', () => {
  const imports = sourceImports('src');
  assert.ok(imports.size > 0, 'src/ imports at least one npm package');
  assert.deepEqual(frontendProblems(imports, frontendNotices, installedVersion), []);
});

test('every npm package copied into the Mac payload carries its license text', () => {
  assert.ok(payload.size > Object.keys(pkg.dependencies).length, 'transitive payload packages are included');
  assert.deepEqual(payloadLicenseProblems(payload, frontendNotices), []);
});

test('versioned npm names in shipped license notices match the installed packages', () => {
  const directory = 'distribution/licenses';
  const files = readdirSync(directory).map(file => [join(directory, file), readFileSync(join(directory, file), 'utf8')]);
  const installed = new Map([...payload.values()].map(meta => [meta.name, meta.version]));
  assert.deepEqual(noticeVersionProblems(files, installed), []);
});

test('the derived checks report each previously missed documentation and notice drift', () => {
  const table = rows => `| Component | Pinned version | License / notices |\n|---|---|---|\n${rows.join('\n')}\n`;
  // #211: a new runtime dependency without a row.
  assert.match(tableProblems(table(['| zod | `package.json` (exact pin) | MIT |']), { zod: '4.6.7', hyparquet: '1.34.1' }).join(), /row for runtime dependency hyparquet/);
  // #161: a row that repeats a version instead of deferring to package.json.
  assert.match(tableProblems(table(['| zod | 4.6.5 | MIT |']), { zod: '4.6.7' }).join(), /row for runtime dependency zod/);
  // #581: a row left behind after a dependency is removed; backticked names are matched.
  assert.match(tableProblems(table(['| Webhooks (`standardwebhooks`) | `package.json` (exact pin) | MIT |']), {}).join(), /row standardwebhooks is not a runtime dependency/);
  assert.match(tableProblems(table(['| zod | `package.json` (exact pin) | MIT |', '| zod | `package.json` (exact pin) | MIT |']), { zod: '4.6.7' }).join(), /more than one row for zod/);

  const notices = entries => entries.map(entry => `${'='.repeat(72)}\n${entry}\nLicense: MIT\n`).join('\n');
  const installed = name => ({ '@evenrealities/even_hub_sdk': '0.0.16', '@evenrealities/pretext': '0.1.4' })[name];
  const imports = new Set(['@evenrealities/even_hub_sdk', '@evenrealities/pretext']);
  assert.deepEqual(frontendProblems(imports, notices(['@evenrealities/even_hub_sdk 0.0.16', '@evenrealities/pretext 0.1.4', 'Vite module-preload polyfill']), installed), []);
  // #537: a bundled frontend package without a notice, and a notice at an outdated version.
  assert.match(frontendProblems(imports, notices(['@evenrealities/even_hub_sdk 0.0.15']), installed).join('\n'),
    /even_hub_sdk 0\.0\.16" for the bundled[^]*pretext 0\.1\.4" for the bundled/);
  assert.match(frontendProblems(new Set(), notices(['@evenrealities/pretext 0.1.4']), installed).join(), /src\/ no longer imports/);

  // A package (or a transitive one) copied into the Mac payload without a license file.
  const fixture = mkdtempSync(join(tmpdir(), 'dependency-docs-'));
  try {
    const write = (path, meta, license) => {
      mkdirSync(join(fixture, path), { recursive: true });
      writeFileSync(join(fixture, path, 'package.json'), JSON.stringify(meta));
      if (license) writeFileSync(join(fixture, path, license), 'MIT');
    };
    write('node_modules/runtime', { name: 'runtime', version: '1.0.0', dependencies: { nested: '2.0.0', shared: '1.0.0' } }, 'LICENSE');
    write('node_modules/runtime/node_modules/nested', { name: 'nested', version: '2.0.0' });
    write('node_modules/nested', { name: 'nested', version: '1.0.0' }, 'LICENSE');
    write('node_modules/shared', { name: 'shared', version: '1.0.0' }, 'license.md');
    const shipped = payloadPackages(fixture, ['runtime']);
    assert.deepEqual([...shipped.values()].map(meta => `${meta.name}@${meta.version}`), ['runtime@1.0.0', 'nested@2.0.0', 'shared@1.0.0']);
    assert.deepEqual(payloadLicenseProblems(shipped, ''), [`nested 2.0.0 ships in the Mac payload without a license file (${join(fixture, 'node_modules/runtime/node_modules/nested')}) or a frontend notice`]);
    assert.deepEqual(payloadLicenseProblems(shipped, notices(['nested 2.0.0'])), []);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }

  // #576: a shipped notice that still names the previous version.
  const versions = new Map([['standardwebhooks', '1.4.1'], ['h5wasm', '0.10.3']]);
  assert.deepEqual(noticeVersionProblems([['a.txt', 'standardwebhooks 1.3.0 (MIT)'], ['b.txt', 'https://github.com/usnistgov/h5wasm v0.6.0']], versions),
    ['a.txt names standardwebhooks 1.3.0, but 1.4.1 is installed']);
  assert.deepEqual(noticeVersionProblems([['a.txt', 'standardwebhooks 1.4.1 and @scope/standardwebhooks 9.9.9. Uses h5wasm 0.10.3.']], versions), []);
  assert.deepEqual(noticeVersionProblems([['a.txt', 'Uses h5wasm 0.10.3-beta.1.']], versions), ['a.txt names h5wasm 0.10.3-beta.1, but 0.10.3 is installed']);
});

test('version-specific runtime texts name the pinned Node.js and tunnel-client versions', () => {
  // Plain-text copies that the table test above does not cover; each pin change must update them too.
  const development = readFileSync('docs/development.md', 'utf8');
  assert.ok(development.includes(`and CI use ${manifest.node.version.replace(/^v/, '')}, pinned in`), 'docs/development.md names the pinned Node.js version');
  const notices = readFileSync('distribution/licenses/tunnel-client-Go-NOTICES.txt', 'utf8');
  assert.equal(notices.split('\n')[0], `OpenAI tunnel-client ${manifest.tunnel.version} (darwin/arm64)`, 'regenerate with python3 scripts/tunnel-go-notices.py');
});
