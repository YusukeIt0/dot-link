import {execFileSync} from 'node:child_process';
import {posix} from 'node:path';
import {pathToFileURL} from 'node:url';
import {signedExecutables} from './lib/mac-signing.mjs';

// Read the finished ZIP's Unix attributes. Extracting can apply a different umask.
const directory = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    print(json.dumps([[i.orig_filename, i.create_system, i.external_attr >> 16]
                      for i in archive.infolist()]))
`;

export function checkMacArchive(archive) {
  const entries = JSON.parse(execFileSync('python3', ['-I', '-c', directory, archive], {
    encoding: 'utf8', maxBuffer: 4_000_000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  const root = 'Dot Link.app';
  const executables = new Set(signedExecutables().map(name => root + '/' + name));
  const required = new Set([...executables, root + '/Contents/Info.plist',
    root + '/Contents/CodeResources', root + '/Contents/_CodeSignature/CodeResources']);
  const types = new Map();
  for (const [name, system, mode] of entries) {
    const path = name.replace(/\/$/, '');
    const type = mode & 0o170000;
    const dir = type === 0o040000;
    const file = type === 0o100000;
    const link = type === 0o120000;
    if (!name.startsWith(root + '/') || /[\\\0]/.test(name) ||
        path.split('/').some(part => !part || part === '.' || part === '..') || types.has(path)) {
      throw new Error('Unexpected or duplicate Mac ZIP path: ' + JSON.stringify(name));
    }
    if (system !== 3 || !(dir || file || link) || dir !== name.endsWith('/') || (required.has(path) && !file)) {
      throw new Error('Invalid Unix file type in Mac ZIP: ' + path);
    }
    types.set(path, type);
    // Sparkle framework links have no independent read or execute requirement.
    const bits = dir || executables.has(path) ? 0o555 : 0o444;
    if (!link && (mode & bits) !== bits) {
      const actual = (mode & 0o7777).toString(8).padStart(4, '0');
      throw new Error(`Mac ZIP permissions ${actual} on ${path} must include 0${bits.toString(8)}`);
    }
  }
  for (const path of required) {
    if (!types.has(path)) throw new Error('Missing required Mac ZIP file: ' + path);
  }
  for (const path of types.keys()) {
    if (path !== root && types.get(posix.dirname(path)) !== 0o040000) {
      throw new Error('Missing or invalid Mac ZIP directory: ' + posix.dirname(path));
    }
  }
  return types.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/check-mac-archive.mjs <update.zip>');
  console.log(`Verified permissions for ${checkMacArchive(process.argv[2])} Mac ZIP entries.`);
}
