"""Assemble only build outputs and their runtime dependencies (pnpm isolated store)."""
from pathlib import Path
import json
import os
import plistlib
import shutil
import stat
import subprocess
import sys

repo = Path(__file__).resolve().parents[2]
os.chdir(repo)
app = Path(sys.argv[1]).resolve()
contents = app / 'Contents'
resources = contents / 'Resources'
runtime = resources / 'runtime'
server = runtime / 'server'
modules = runtime / 'node_modules'
# Use the actual distribution even when pnpm or a version manager puts a shim on PATH.
node = Path(subprocess.check_output(['node', '-p', 'process.execPath'], text=True).strip()).resolve()
node_license = node.parents[1] / 'LICENSE'
if not node_license.is_file() or 'Node.js contributors' not in node_license.read_text():
    raise RuntimeError('Use the official Node.js distribution with its matching LICENSE: ' + str(node))
version = json.loads(Path('apps/desktop/package.json').read_text())['version']
assert subprocess.check_output([node, '-p', 'process.arch']).strip() == b'arm64'
assert subprocess.check_output([node, '-p', 'process.versions.node']).decode().strip() == json.loads(Path('package.json').read_text())['engines']['node']
app.mkdir(parents=True, exist_ok=False)
(contents / 'MacOS').mkdir(parents=True)
(runtime / 'bin').mkdir(parents=True)
server.mkdir()
shutil.copy(node, runtime / 'bin/node')
shutil.copy(node_license, resources / 'Node-LICENSE.txt')
shutil.copy('LICENSE', resources / 'LICENSE.txt')
shutil.copytree('third-party-licenses', resources / 'third-party-licenses')
(resources / 'NOTICE.txt').write_text('Nexo 是基于 T3 Code 源码的非官方独立项目，与 T3 Tools, Inc. 无隶属关系，未获其背书，也不由其维护。\n')
with (contents / 'Info.plist').open('wb') as fp:
    plistlib.dump(dict(
        CFBundleExecutable='Nexo', CFBundleIdentifier='local.nexo.desktop',
        CFBundleIconFile='Nexo.icns', CFBundleName='Nexo', CFBundleDisplayName='Nexo',
        CFBundlePackageType='APPL', CFBundleShortVersionString=version, CFBundleVersion=version,
        LSMinimumSystemVersion='14.0', LSMultipleInstancesProhibited=True,
        NSHighResolutionCapable=True, NSAppTransportSecurity={'NSAllowsLocalNetworking':True},
        NSMicrophoneUsageDescription='Nexo 使用麦克风录制你主动发起的语音输入。',
        NSCameraUsageDescription='Nexo 仅在你选择使用摄像头时访问它。',
        NSHumanReadableCopyright='Nexo · 基于 T3 Code 源码的独立非官方项目。'
    ), fp)
for item in Path('apps/server/dist').glob('*.mjs'):
    shutil.copy(item, server)
assert (server / 'bin.mjs').exists()
client = server / 'client'
shutil.copytree('apps/web/dist', client, ignore=shutil.ignore_patterns('*.map', '.well-known', '.vite', '.DS_Store'))
assert 'Nexo splash screen' in (client / 'index.html').read_text()
subprocess.run([node, 'scripts/apply-web-brand-assets.ts', 'production', client], check=True)
# Materialize packages rather than shipping links to the build machine's pnpm store.
external = json.loads(subprocess.check_output([node, '--input-type=module', '-e', """
import { selectCliRuntimeExternalDependencies as select } from './scripts/lib/cli-external-packages.ts';
import server from './apps/server/package.json' with { type: 'json' };
console.log(JSON.stringify(Object.keys(select(server.dependencies))));
"""]))
seen = {}
def ignore(path, names):
    p = Path(path)
    skip = set(shutil.ignore_patterns('*.map', '.DS_Store', '.bin', '.cache', '.npmrc', '.env*', 'node_modules', 'test', 'tests', '__tests__')(path, names))
    if p.name == 'prebuilds' and 'darwin-arm64' in names:
        skip.update(set(names) - {'darwin-arm64'})
    if p.parent.name == 'bin' and p.name.startswith('napi-v'):
        skip.update(set(names) - {'darwin'})
    if p.name == 'darwin' and p.parent.name.startswith('napi-v'):
        skip.update(set(names) - {'arm64'})
    return skip

def add(name, link):
    real = link.resolve(strict=True)
    assert real.is_relative_to(repo / 'node_modules/.pnpm'), real
    if name in seen:
        if seen[name] != real:
            raise RuntimeError('Conflicting package versions: ' + name)
        return
    info = json.loads((real / 'package.json').read_text())
    assert name == info['name'], name
    seen[name] = real
    shutil.copytree(real, modules / name, symlinks=True, ignore=ignore)
    parent = real.parents[1] if name.startswith('@') else real.parent
    for key in ('dependencies', 'optionalDependencies', 'peerDependencies'):
        for dep in info.get(key, {}):
            child = parent / dep
            if child.is_dir():
                add(dep, child)
            elif key == 'dependencies' and dep not in info.get('optionalDependencies', {}):
                raise RuntimeError('Missing dependency: ' + dep)
for package in external:
    add(package, Path('apps/server/node_modules') / package)
for item in resources.rglob('*'):
    if item.is_symlink():
        if os.path.isabs(os.readlink(item)) or not item.resolve(strict=True).is_relative_to(resources):
            raise RuntimeError('External link: ' + str(item))
        continue
    if item.name.startswith('.env') or item.suffix in ['.sqlite', '.sqlite3', '.log', '.pem', '.key', '.db'] or item.name in ['.npmrc','.DS_Store','auth.json','config.toml']:
        raise RuntimeError('Unexpected private file type: ' + str(item))
    item.chmod(0o755 if item.is_dir() or item.stat().st_mode & stat.S_IXUSR else 0o644)
print(f'Staged Nexo {version}, {len(seen)} external packages.')
