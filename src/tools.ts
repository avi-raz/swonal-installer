import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchChecked, PARTS, stamp } from './parts.js';
import type { Part } from './parts.js';
import { checkStopped, run, runStep, stopSignal } from './runner.js';
import type { RunResult } from './runner.js';
import { STATE_DIR } from './state.js';
import type { Check, Store } from './state.js';

/**
 * Everything the installer needs, at exact versions. The app carries it inside, and copies it to
 * its own folder because some tools write beside themselves. Nothing comes from Homebrew, Xcode or Docker.
 */
export const TOOLS = process.env.SWONAL_TOOLS_DIR || path.join(STATE_DIR, 'tools');
export const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const LIMA_HOME = path.join(STATE_DIR, 'vm');
const VM = 'b'; // short: the VM's socket path must stay under 104 characters

const at = (...p: string[]) => path.join(TOOLS, ...p);
export const PYTHON = at('python', 'bin', 'python3.12');
export const MTK_DIR = at('mtkclient');
export const SWONAL_UI_DIR = at('swonal-ui');
export const MAGISK_APK = at('magisk', 'Magisk-v27.0.apk');
export const KIOSK_APK = at('kiosk', 'swonal-kiosk.apk');
const LIMACTL = at('lima', 'bin', 'limactl');
const LIBUSB_DIR = at('python', 'lib', 'python3.12', 'site-packages', 'libusb_package');

// Only macOS's own commands and ours, so every Mac behaves the same.
process.env.PATH = [at('adb', 'platform-tools'), at('python', 'bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');

export const mtkEnv = (): NodeJS.ProcessEnv => ({ DYLD_LIBRARY_PATH: LIBUSB_DIR });

// Where the app carries its parts; for development, `npm run parts` fills build/parts.
const BUNDLED = process.env.SWONAL_PARTS_DIR || path.join(APP, 'build', 'parts');

const marker = (p: Part) => at(p.id, '.installed');
const isInstalled = (p: Part) => fs.existsSync(marker(p)) && fs.readFileSync(marker(p), 'utf8') === stamp(p);

async function installPart(store: Store, part: Part): Promise<void> {
  const tmp = at(`.new-${part.id}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  const inside = path.join(BUNDLED, part.id);
  let r: RunResult;
  if (part.id !== 'adb') {
    if (!fs.existsSync(inside)) throw new Error(`${part.label} is missing from this copy of the app. Download the app again.`);
    store.log('preflight', `Copying ${part.label} ${part.version}`);
    r = await run('ditto', ['--noqtn', inside, tmp], 180_000);
  } else {
    fs.mkdirSync(tmp);
    const file = at(`.download-${part.id}`);
    for (let attempt = 1; ; attempt++) {
      checkStopped();
      try {
        store.log('preflight', `Downloading ${part.label} ${part.version} from Google`);
        await fetchChecked(part.url, part.hash, file, (n) => store.progress('preflight', `${part.label}: ${Math.round(n / 1e6)} of ${part.mb} MB`), stopSignal());
        break;
      } catch (e) {
        checkStopped();
        const err = e as Error & { cause?: Error };
        store.log('preflight', `! ${part.label}: ${err.message} ${err.cause?.message ?? ''}`);
        if (attempt === 3) throw new Error(`Could not download ${part.label} from Google. Check the internet connection and press the button again. What is already done is kept.`);
        await new Promise((ok) => setTimeout(ok, 2000 * attempt));
      }
    }
    r = await run('ditto', ['-xk', file, tmp], 180_000);
    fs.rmSync(file, { force: true });
  }
  if (!r.ok) throw new Error(`Could not set up ${part.label}: ${r.out}`);
  fs.writeFileSync(path.join(tmp, '.installed'), stamp(part));
  fs.rmSync(at(part.id), { recursive: true, force: true });
  fs.renameSync(tmp, at(part.id));
}

// --- the Linux VM, used only to run Magisk's patcher -------------------------

const vmEnv = { LIMA_HOME, HOME: os.homedir(), COPYFILE_DISABLE: '1' };

async function vmStart(store: Store, phase: 'preflight' | 'patch'): Promise<boolean> {
  const image = at('linux', 'alpine.iso');
  const config = at('linux', 'vm.json'); // JSON is valid YAML
  fs.writeFileSync(config, JSON.stringify({
    minimumLimaVersion: '2.0.0', vmType: 'vz', cpus: 2, memory: '1GiB', disk: '4GiB', plain: true, mounts: [],
    images: [{ location: image, arch: 'aarch64' }], containerd: { system: false, user: false },
  }));
  await run(LIMACTL, ['--tty=false', 'delete', '--force', VM], 60_000, vmEnv); // always a fresh one
  const r = await runStep(store, phase, LIMACTL, ['--tty=false', 'start', `--name=${VM}`, '--timeout', '5m', config], { env: vmEnv, label: 'start the Linux helper' });
  return r.ok;
}
const vmDelete = () => run(LIMACTL, ['--tty=false', 'delete', '--force', VM], 60_000, vmEnv);

/** Run Magisk's own patcher on work/boot.bin. Leaves work/magisk_patched.img. */
export async function magiskPatch(store: Store, work: string): Promise<boolean> {
  const inside = path.join(work, 'vm');
  fs.rmSync(inside, { recursive: true, force: true });
  fs.mkdirSync(inside);
  const un = await run('unzip', ['-q', MAGISK_APK, 'assets/boot_patch.sh', 'assets/util_functions.sh', 'assets/stub.apk', 'lib/arm64-v8a/*', 'lib/armeabi-v7a/libmagisk32.so', 'lib/x86_64/libmagiskboot.so', '-d', inside]);
  if (!un.ok) throw new Error(`Could not unpack Magisk: ${un.out}`);
  fs.copyFileSync(path.join(work, 'boot.bin'), path.join(inside, 'boot.bin'));
  fs.copyFileSync(path.join(APP, 'scripts', 'magisk-patch.sh'), path.join(inside, 'magisk-patch.sh'));
  try {
    store.stage(1, 'Starting the Linux helper', { detail: 'Usually 5 to 30 seconds.' });
    if (!(await vmStart(store, 'patch'))) return false;
    store.stage(2, 'Adding Magisk to the image');
    // Files go in and out through pipes. Paths are passed as arguments, never pasted into the script.
    const r = await runStep(store, 'patch', '/bin/bash', ['-c',
      'set -euo pipefail; L="$1"; V="$2"; W="$3"; ' +
      'tar cf - -C "$W/vm" . | "$L" shell --workdir / "$V" sh -c "rm -rf /tmp/w && mkdir /tmp/w && tar xf - -C /tmp/w"; ' +
      '"$L" shell --workdir / "$V" bash /tmp/w/magisk-patch.sh </dev/null; ' +
      '"$L" shell --workdir / "$V" cat /tmp/w/magisk_patched.img </dev/null > "$W/magisk_patched.img"',
      'magisk', LIMACTL, VM, work], { env: vmEnv, label: 'Magisk 27.0 boot_patch.sh' });
    return r.ok;
  } finally {
    await vmDelete();
    fs.rmSync(inside, { recursive: true, force: true });
  }
}

// --- setup -------------------------------------------------------------------

export const toolsReady = () => PARTS.every(isInstalled);

export async function setUpTools(store: Store): Promise<Check[]> {
  const checks: Check[] = [];
  const steps = PARTS.length + 3;
  const show = (c: Check) => {
    checks.push(c);
    store.tell({ done: checks.length, total: steps, unit: 'items' });
    store.setPhase('preflight', { checks: [...checks] });
  };
  fs.mkdirSync(TOOLS, { recursive: true });
  for (const part of PARTS) {
    if (!isInstalled(part)) {
      store.setPhase('preflight', { summary: `Setting up ${part.label}.` });
      store.tell({ detail: part.id === 'adb' ? 'Downloading the Android tools from Google, 17 MB.' : `Unpacking ${part.label}.` });
      await installPart(store, part);
    }
    show({ id: part.id, label: part.label, status: 'pass', detail: part.version });
  }

  store.setPhase('preflight', { summary: 'Testing each tool on this Mac.' });
  store.tell({ detail: 'Testing each tool on this Mac.' });
  const test = async (id: string, label: string, ok: boolean, detail: string, remedy: string) => show({ id, label, status: ok ? 'pass' : 'fail', detail: ok ? 'works' : detail, remedy: ok ? undefined : remedy });
  const adb = await run('adb', ['version']);
  await test('t-adb', 'Test: Android tools', adb.ok, adb.out, 'Send this message to whoever is helping you.');
  const mtk = await run(PYTHON, ['-c', 'import os, sys; sys.path.insert(0, os.getcwd()); import mtk, usb.backend.libusb1 as u; assert u.get_backend(find_library=lambda x: "libusb-1.0.so"); print("ready")'], 60_000, { ...mtkEnv(), PYTHONDONTWRITEBYTECODE: '1' }, MTK_DIR);
  await test('t-mtk', 'Test: USB backup tool', mtk.ok && mtk.out.includes('ready'), mtk.out.slice(-300), 'Send this message to whoever is helping you.');
  const vm = await vmStart(store, 'preflight');
  await vmDelete();
  await test('t-vm', 'Test: Linux helper', vm, 'did not start, see the log', 'Update macOS to 13.5 or later, restart the Mac and try again.');
  return checks;
}
