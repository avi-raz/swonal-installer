import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** What a finished copy is marked with, so a new version of the app replaces parts that changed. */
export const stamp = (p: Part) => (p.rev ? `${p.hash}+${p.rev}` : p.hash);

export interface Part {
  rev?: string;
  id: string;
  label: string;
  version: string;
  url: string;
  /** Checksum of the download, or `tree:` for GitHub source archives, whose compression may change. */
  hash: string;
  mb: number;
  kind: 'tgz' | 'tgz-strip' | 'zip' | string; // anything else is the file name to keep
}

const MTK_COMMIT = 'f591dcffa90684ea6e6973c373dd06a8a0a5c640';
const UI_COMMIT = 'e0a7ad72c4d4e8e4f510bf85c5102fd54bd5d3cd';
export const PARTS: Part[] = [
  {
    id: 'python', label: 'Python', version: '3.12.16', mb: 23, kind: 'tgz-strip',
    url: `https://github.com/astral-sh/python-build-standalone/releases/download/20261215/cpython-3.12.16%2B20261215-aarch64-apple-darwin-install_only_stripped.tar.gz`,
    hash: 'sha256:608715a9847420a9928bdf8d2fb8138b85fdd688880a5f957c25513160597255',
  },
  {
    // The one part that is not inside the app: Google does not allow others to pass its tools on.
    id: 'adb', label: 'Android tools', version: '37.0.3', mb: 17, kind: 'zip',
    url: 'https://dl.google.com/android/repository/platform-tools_r37.0.3-darwin.zip',
    hash: 'sha256:df21339b9371fef9b19264404338dc686f59a88a1dce634b963da344909001d6',
  },
  {
    rev: 'mac-serial-1', // scripts/fix-mtkclient.py is applied when the app is built
    id: 'mtkclient', label: 'mtkclient', version: MTK_COMMIT.slice(0, 7), mb: 32, kind: 'tgz-strip',
    url: `https://codeload.github.com/bkerler/mtkclient/tar.gz/${MTK_COMMIT}`,
    hash: 'tree:aceb4187f76426c4ded8d97be20ab3b1f69536a80db4a85859738bdf34b114f9',
  },
  {
    id: 'swonal-ui', label: 'swonal-ui', version: '2.55.0', mb: 113, kind: 'tgz-strip',
    url: `https://codeload.github.com/brombomb/swonal-ui/tar.gz/${UI_COMMIT}`,
    hash: 'tree:126631477e169300cb16bc423b002ea8d5063f327b4468dc3272a226863e1b6d',
  },
  {
    id: 'kiosk', label: 'Swonal kiosk app', version: '2.55.0', mb: 69, kind: 'swonal-kiosk.apk',
    url: 'https://github.com/brombomb/swonal-ui/releases/download/v2.55.0/swonal-kiosk-v2.55.0.apk',
    hash: 'sha256:9e0857f25794fe1f72e411a2cebfc5f7773f1e5f05249840e081267deba3d73c',
  },
  {
    id: 'magisk', label: 'Magisk', version: '27.0', mb: 12, kind: 'Magisk-v27.0.apk',
    url: 'https://github.com/topjohnwu/Magisk/releases/download/v27.0/Magisk-v27.0.apk',
    hash: 'sha256:f511bd33d3242911d05b0939f910a3133ef2ba0e0ff1e098128f9f3cd0c16610',
  },
  {
    id: 'lima', label: 'Small Linux helper', version: '2.3.2', mb: 53, kind: 'tgz',
    url: `https://github.com/lima-vm/lima/releases/download/v2.3.2/lima-2.3.2-Darwin-arm64.tar.gz`,
    hash: 'sha256:40fcf4757d218735382c25ac69b82eb6cff87e85f55eb476352372080d92cf51',
  },
  {
    id: 'linux', label: 'Linux image', version: '3.25.1', mb: 70, kind: 'alpine.iso',
    url: `https://github.com/lima-vm/alpine-lima/releases/download/v0.2.53/alpine-lima-std-3.25.1-aarch64.iso`,
    hash: 'sha512:96e61c8682586f2683e34fae584aab17be76fc7f913da80ab917100593fff03986f030f314981d5020b2975260baa1d1d031a951c7bd27e03314d201c1c1bc76',
  },
];

export function treeHash(root: string): string {
  const files = (d: string): string[] =>
    fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(d, e.name)) : [path.join(d, e.name)]));
  const h = createHash('sha256');
  for (const f of files('').sort()) {
    const p = path.join(root, f);
    const body = fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : fs.readFileSync(p);
    h.update(`${f}\0${createHash('sha256').update(body).digest('hex')}\n`);
  }
  return h.digest('hex');
}

/** Download one file and check it. Throws if anything is off. */
export async function fetchChecked(url: string, hash: string, dest: string, onBytes: (n: number) => void = () => {}, signal?: AbortSignal): Promise<void> {
  const h = createHash(hash.startsWith('sha512:') ? 'sha512' : 'sha256');
  const limit = AbortSignal.timeout(30 * 60_000);
  const res = await fetch(url, { signal: signal ? AbortSignal.any([signal, limit]) : limit });
  if (!res.ok || !res.body) throw new Error(`the server answered ${res.status}`);
  const fd = fs.openSync(dest, 'w');
  let got = 0;
  try {
    for await (const chunk of res.body) {
      h.update(chunk);
      fs.writeSync(fd, chunk);
      onBytes((got += chunk.length));
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!hash.startsWith('tree:') && h.digest('hex') !== hash.split(':')[1]) throw new Error('the download does not match its expected checksum');
}
