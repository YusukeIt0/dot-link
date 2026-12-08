"""Regenerate distribution/licenses/tunnel-client-Go-NOTICES.txt from the pinned tunnel-client.

The pinned archive (scripts/mac-runtime-manifest.json, sha256-verified) contains the
executable. Its Go build metadata lists the linked third-party modules and their
go.sum checksums. Each module archive is fetched from proxy.golang.org and accepted
only when its h1 checksum matches the executable. License, notice, copying and
patent files are reproduced, identical texts once with all their source paths.
Go's own license comes from the toolchain tag named in the executable.

Usage: python3 scripts/tunnel-go-notices.py [--archive PATH] [--output PATH]
Network: GitHub release download (unless --archive), proxy.golang.org, raw.githubusercontent.com.
"""
import argparse, base64, hashlib, io, json, re, urllib.request, zipfile
from pathlib import Path

root = Path(__file__).resolve().parent.parent
MAGIC = b'\xff Go buildinf:'
NOTICE_NAME = re.compile(r'^(licen[cs]e|notice|copying|patents)', re.I)

def fetch(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'Dot-Link-build'})
    with urllib.request.urlopen(request, timeout=60) as response:
        return response.read()

def uvarint(data, offset):
    value = shift = 0
    while True:
        byte = data[offset]; offset += 1
        value |= (byte & 0x7f) << shift
        if byte < 0x80: return value, offset
        shift += 7

def build_info(executable):
    """Go 1.18+ inline build information: (go version, settings, [(path, version, h1)])."""
    start = executable.find(MAGIC)
    if start < 0 or not executable[start + 15] & 2: raise RuntimeError('No inline Go build information')
    offset = start + 32
    length, offset = uvarint(executable, offset); go = executable[offset:offset + length].decode(); offset += length
    length, offset = uvarint(executable, offset); info = executable[offset:offset + length][16:-16].decode()
    settings, deps = {}, []
    for line in info.splitlines():
        fields = line.split('\t')
        if fields[0] == 'build' and '=' in fields[1]:
            key, value = fields[1].split('=', 1); settings[key] = value
        elif fields[0] == 'dep': deps.append(fields[1:4])
        elif fields[0] == '=>': deps[-1] = fields[1:4]  # replacement applies to the previous dep
    if any(len(dep) != 3 or not dep[2].startswith('h1:') for dep in deps): raise RuntimeError('Module without checksum')
    return go, settings, deps

def escape(text):
    return re.sub(r'[A-Z]', lambda m: '!' + m.group(0).lower(), text)

def h1(archive):
    # golang.org/x/mod/sumdb/dirhash Hash1: files sorted by name.
    lines = [f'{hashlib.sha256(archive.read(name)).hexdigest()}  {name}\n' for name in sorted(archive.namelist()) if not name.endswith('/')]
    return 'h1:' + base64.b64encode(hashlib.sha256(''.join(lines).encode()).digest()).decode()

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--archive'); parser.add_argument('--output', default=str(root / 'distribution/licenses/tunnel-client-Go-NOTICES.txt'))
    args = parser.parse_args()
    spec = json.loads((root / 'scripts/mac-runtime-manifest.json').read_text())['tunnel']
    data = Path(args.archive).read_bytes() if args.archive else fetch(spec['url'])
    if hashlib.sha256(data).hexdigest() != spec['sha256']: raise RuntimeError('Tunnel archive checksum mismatch')
    with zipfile.ZipFile(io.BytesIO(data)) as bundle:
        go, settings, deps = build_info(bundle.read('tunnel-client'))
    texts = {}
    for path, version, checksum in deps:
        archive = zipfile.ZipFile(io.BytesIO(fetch(f'https://proxy.golang.org/{escape(path)}/@v/{escape(version)}.zip')))
        if h1(archive) != checksum: raise RuntimeError(f'Checksum mismatch: {path}@{version}')
        for name in archive.namelist():
            if not name.endswith('/') and NOTICE_NAME.match(name.rsplit('/', 1)[-1]):
                texts.setdefault(archive.read(name).decode().strip(), []).append(name)
    texts.setdefault(fetch(f'https://raw.githubusercontent.com/golang/go/{go}/LICENSE').decode().strip(), []).append(
        f'https://raw.githubusercontent.com/golang/go/{go}/LICENSE')
    blocks = sorted((sorted(paths), text) for text, paths in texts.items())
    header = [f"OpenAI tunnel-client {spec['version']} ({settings['GOOS']}/{settings['GOARCH']})",
              f'Go toolchain {go} and third-party Go modules linked into the shipped executable.',
              'The paths below identify files in the corresponding Go module archives (proxy.golang.org).',
              'Identical texts are printed once with all source paths.']
    Path(args.output).write_text('\n'.join(header) + '\n\n' + '\n\n'.join('\n'.join(paths) + '\n\n' + text for paths, text in blocks) + '\n')
    print(f'{len(deps)} modules verified, {len(blocks)} distinct texts written to {args.output}')

if __name__ == '__main__':
    main()
