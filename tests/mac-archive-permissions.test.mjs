import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync, statSync, truncateSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import {checkMacArchive} from '../scripts/check-mac-archive.mjs';
import {signedExecutables} from '../scripts/lib/mac-signing.mjs';

const ticket = 'Contents/CodeResources';
const signature = 'Contents/_CodeSignature/CodeResources';
const resource = 'Contents/Resources/payload/index.js';
const files = [
  ['Contents/Info.plist', 0o644], [ticket, 0o644], [signature, 0o644], [resource, 0o754],
  ...signedExecutables().map(name => [name, 0o755]),
  ['Contents/Frameworks/Sparkle.framework/Versions/Current', 0o777, 'B'],
];
const parents = new Set(['']);
for (const [name] of files) {
  for (let dir = posix.dirname(name); dir !== '.'; dir = posix.dirname(dir)) parents.add(dir + '/');
}
const entries = [...[...parents].sort().map(dir => [dir, 0o755]), ...files];

function archive(t, rows = entries) {
  const dir = mkdtempSync(join(tmpdir(), 'dot-link-archive-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const zip = join(dir, 'Dot Link.zip');
  execFileSync('python3', ['-W', 'ignore:Duplicate name:UserWarning', '-c', `
import json, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as archive:
    for name, mode, *target in json.load(sys.stdin):
        entry = zipfile.ZipInfo('Dot Link.app/' + name)
        entry.create_system = 3
        kind = stat.S_IFLNK if target else stat.S_IFDIR if entry.is_dir() else stat.S_IFREG
        entry.external_attr = (kind | mode) << 16
        archive.writestr(entry, target[0] if target else '' if entry.is_dir() else 'data')
`, zip], {input: JSON.stringify(rows)});
  return zip;
}

test('accepts a readable app with a Sparkle symlink and a 0754 non-binary resource', t => {
  assert.equal(checkMacArchive(archive(t)), entries.length);
});

test('reports the path and mode for inaccessible files, directories and executables', t => {
  for (const [name, mode] of [
    [ticket, 0o600], [resource, 0o640], ['Contents/', 0o700], ['Contents/_CodeSignature/', 0o754],
    ['Contents/MacOS/DotLink', 0o644], ['Contents/Resources/payload/.runtime/bin/node', 0o754],
  ]) {
    const zip = archive(t, entries.map(row => row[0] === name ? [name, mode] : row));
    assert.throws(() => checkMacArchive(zip), error =>
      error instanceof Error && error.message.includes(name.replace(/\/$/, '')) &&
      error.message.includes(mode.toString(8).padStart(4, '0')), name);
  }
});

test('requires the ticket, signature, app metadata, parent directories and nested code', t => {
  for (const name of [ticket, signature, 'Contents/Info.plist', 'Contents/MacOS/', signedExecutables().at(-1)]) {
    const zip = archive(t, entries.filter(row => row[0] !== name));
    assert.throws(() => checkMacArchive(zip), Error, name);
  }
});

test('rejects a symlink replacing the ticket, a duplicate ticket and a truncated ZIP', t => {
  const linked = archive(t, entries.map(row => row[0] === ticket ? [ticket, 0o777, '_CodeSignature/CodeResources'] : row));
  const duplicate = archive(t, [...entries, [ticket, 0o644]]);
  const truncated = archive(t);
  truncateSync(truncated, statSync(truncated).size - 22);
  for (const zip of [linked, duplicate, truncated]) assert.throws(() => checkMacArchive(zip), Error);
});
