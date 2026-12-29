// Fills build/parts with everything the app carries, checksum by checksum. Run by build-app.sh.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fetchChecked, PARTS, treeHash } from '../src/parts.js';

const NODE = {
  id: 'node',
  url: 'https://nodejs.org/dist/v26.15.1/node-v26.15.1-darwin-arm64.tar.gz',
  hash: 'sha256:61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515',
  kind: 'tgz-strip',
};
const root = path.resolve('build/parts');
const cache = path.resolve('build/cache');
fs.mkdirSync(cache, { recursive: true });
fs.rmSync(root, { recursive: true, force: true });

async function cached(url: string, hash: string, name: string): Promise<string> {
  const file = path.join(cache, name);
  if (!fs.existsSync(file)) {
    await fetchChecked(url, hash, `${file}.tmp`);
    fs.renameSync(`${file}.tmp`, file);
  }
  return file;
}

for (const part of [NODE, ...PARTS.filter((p) => p.id !== 'adb')]) {
  const dest = path.join(root, part.id);
  fs.mkdirSync(dest, { recursive: true });
  const file = await cached(part.url, part.hash, `${part.id}-${part.hash.split(':')[1].slice(0, 16)}`);
  if (part.kind.startsWith('tgz')) execFileSync('tar', ['-xzf', file, '-C', dest, ...(part.kind === 'tgz-strip' ? ['--strip-components', '1'] : [])]);
  else fs.copyFileSync(file, path.join(dest, part.kind));
  if (part.hash.startsWith('tree:') && treeHash(dest) !== part.hash.slice(5)) throw new Error(`${part.id} does not match its expected contents`);
  console.log('ok', part.id);
}

// Python packages: fetched here by exact checksum, then installed with no network.
const wheels = path.join(cache, 'wheels');
fs.mkdirSync(wheels, { recursive: true });
for (const line of fs.readFileSync('requirements-mac.txt', 'utf8').split('\n')) {
  const m = line.match(/^([\w-]+)==(\S+) --hash=sha256:(\w+)$/);
  if (!m) continue;
  const info = (await (await fetch(`https://pypi.org/pypi/${m[1]}/${m[2]}/json`)).json()) as { urls: { filename: string; url: string; digests: { sha256: string } }[] };
  const file = info.urls.find((u) => u.digests.sha256 === m[3]);
  if (!file) throw new Error(`${m[1]} ${m[2]}: no file with the expected checksum`);
  await cached(file.url, `sha256:${m[3]}`, path.join('wheels', file.filename));
}
execFileSync(path.join(root, 'python/bin/python3.12'), ['-m', 'pip', 'install', '-q', '--disable-pip-version-check', '--no-index', '--find-links', wheels, '--no-deps', '--require-hashes', '--no-compile', '-r', 'requirements-mac.txt'], { stdio: 'inherit' });
fs.symlinkSync('libusb-1.0.dylib', path.join(root, 'python/lib/python3.12/site-packages/libusb_package/libusb-1.0.so')); // the name mtkclient asks for
execFileSync(path.join(root, 'python/bin/python3.12'), ['scripts/fix-mtkclient.py', path.join(root, 'mtkclient')], { stdio: 'inherit' });
// For Mac guests only, which we never run. Apple checks inside it and refuses to notarize the app with it.
fs.rmSync(path.join(root, 'lima/share/lima/lima-guestagent.Darwin-aarch64.gz'));
// Only the node program is needed, not npm.
for (const f of ['include', 'lib', 'share', 'CHANGELOG.md', 'README.md', 'bin/npm', 'bin/npx', 'bin/corepack']) fs.rmSync(path.join(root, 'node', f), { recursive: true, force: true });
console.log('ok python packages');
