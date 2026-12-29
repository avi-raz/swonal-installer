import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BOOT_SIZE, bootKind, dumpProblems, partialCopy, sha256File, STALE } from './image.js';
import { StoppedError, beginRun, checkStopped, endCurrent, run, runStep, sleep } from './runner.js';
import type { RunResult } from './runner.js';
import { copied, Rate } from './live.js';
import { ORDER, PHASE_META, STATE_DIR } from './state.js';
import { APP, KIOSK_APK, MAGISK_APK, magiskPatch, MTK_DIR, mtkEnv, PYTHON, setUpTools, SWONAL_UI_DIR, toolsReady } from './tools.js';
import type { Check, PhaseId, PhaseStatus, Store } from './state.js';

const BACKUP_ROOT = process.env.SWONAL_BACKUP_DIR || path.join(os.homedir(), 'tonal-backup');
const PATCHER = path.join(SWONAL_UI_DIR, 'scripts', 'patch-tonal-boot.py');
const INSTALLER = path.join(SWONAL_UI_DIR, 'scripts', 'install-device.sh');
const ADB_KEY = path.join(os.homedir(), '.android', 'adbkey.pub');
const EXPECTED_FIRMWARE = '5.2.18.0';
const NEEDED_GB = 40;
const UPDATERS = ['com.innocomm.otaupdate', 'com.tonal.apkupdater', 'com.tonal.fieldservice'];

/** Ends a phase early with an explanation. */
class Halt extends Error {
  constructor(readonly status: PhaseStatus, message: string, readonly fix?: string[]) {
    super(message);
  }
}
const blocked = (m: string, fix?: string[]) => new Halt('blocked', m, fix);
const failed = (m: string, fix?: string[]) => new Halt('failed', m, fix);
const waiting = (m: string, fix?: string[]) => new Halt('waiting', m, fix);

export interface RunPayload {
  confirm?: unknown;
  safety?: unknown;
  recheck?: unknown;
  /** Finish the interrupted copy instead of starting a new one. */
  resume?: unknown;
}

/** Why a phase may not start now, or null. Enforced here, not only by a greyed-out button. */
export function refusal(store: Store, id: PhaseId, payload: RunPayload): string | null {
  const s = store.get();
  const meta = PHASE_META.find((m) => m.id === id)!;
  if (id !== 'preflight' && !toolsReady()) return 'Run "Set up this Mac" again: some of its files are missing or out of date.';
  for (const before of ORDER.slice(0, ORDER.indexOf(id))) {
    if (s.phases[before].status !== 'passed') return `Finish "${PHASE_META.find((m) => m.id === before)!.title}" first.`;
  }
  if (id === 'backup' && !payload.recheck && s.flashStartedAt) {
    return 'The Tonal has already been written to, so a new copy would not be your stock software. Your original backup is kept as it is.';
  }
  if (id === 'backup' && payload.recheck) return s.backup.lastDir ? null : 'There is no copy to check yet.';
  if (id === 'backup' && payload.resume && !partialCopy(s.backup.lastDir)) return 'There is no unfinished copy to continue. Start a new backup.';
  if (meta.safety.length && payload.safety !== true) return 'Tick every box first.';
  if (id === 'flash' && payload.confirm !== 'FLASH') return 'Type FLASH in capitals to confirm.';
  return null;
}

// --- set up ----------------------------------------------------------------

function freeGb(): number {
  let p = BACKUP_ROOT;
  while (!fs.existsSync(p)) p = path.dirname(p);
  const f = fs.statfsSync(p);
  return Math.floor((f.bavail * f.bsize) / 1024 ** 3);
}

async function preflight(store: Store): Promise<string> {
  if (process.platform !== 'darwin') throw blocked('This installer runs on a Mac.');
  if (process.arch !== 'arm64') throw blocked('This version needs a Mac with Apple Silicon (M1 or later).');
  const macos = (await run('sw_vers', ['-productVersion'])).out;
  const [major, minor = 0] = macos.split('.').map(Number);
  if (major < 13 || (major === 13 && minor < 5)) throw blocked(`This Mac has macOS ${macos}. Update it to 13.5 or later, then try again.`);
  store.setPhase('preflight', { checks: [] });
  store.plan([]);
  store.stage(0, 'Setting up this Mac');
  const checks = await setUpTools(store);
  const gb = freeGb();
  checks.push({ id: 'disk', label: 'Free space', status: gb >= NEEDED_GB ? 'pass' : 'fail', detail: `${gb} GB free, ${NEEDED_GB} GB needed`, remedy: gb >= NEEDED_GB ? undefined : 'Free some space, then run Set up again.' });
  store.setPhase('preflight', { checks });
  const bad = checks.filter((c) => c.status === 'fail').map((c) => c.label);
  if (bad.length) throw failed(`Not ready yet: ${bad.join(', ')}.`);
  return 'This Mac has everything it needs.';
}

// --- mtkclient -------------------------------------------------------------

const RECONNECT = [
  'Switch the Tonal off at its power switch and wait 10 seconds.',
  'Plug the USB cable straight into a different port on this Mac, with no hub.',
  'Tick the boxes and start again. Switch the Tonal on when the app asks.',
];
const DARK = 'The Tonal\'s screen stays dark while it is connected like this. That is normal. To use it again, switch it off, unplug the cable from this Mac, wait 10 seconds and switch it on.';
const STAY = 'Leave the Tonal and the cable alone. Keep this Mac plugged in with the lid open.';

/** Runs mtkclient. `connect` is the stage that waits for the Tonal; the work happens in the one after it. */
async function mtk(store: Store, phase: PhaseId, args: string[], connect: number, working: string, more: { script?: string; env?: NodeJS.ProcessEnv; onProgress?: (line: string) => void; onLine?: (line: string) => void } = {}): Promise<RunResult> {
  const script = more.script ?? 'mtk.py';
  args = [...args, '--serialport', 'DETECT']; // must come after the subcommand
  const look = () => {
    store.setPhase(phase, { summary: 'Waiting for the Tonal. Switch it on now.' });
    store.stage(connect, 'Switch the Tonal on now', {
      detail: 'This Mac is looking for it over USB. It usually shows up within a few seconds. If the Mac asks to allow the accessory, choose Allow.',
      help: {
        after: 20,
        intro: 'This Mac cannot see the Tonal yet. Try these in order. The app keeps looking, so there is no need to start again.',
        steps: ['Switch the Tonal off and wait 10 seconds.', 'Plug a USB data cable straight into this Mac, with no hub. Some cables only charge.', 'Switch the Tonal on. Its screen stays dark, which is normal.', 'Still nothing? Close any virtual machine apps, then try another port or cable.'],
      },
    });
  };
  look();
  const r = await runStep(store, phase, PYTHON, [script, ...args], {
    cwd: MTK_DIR,
    env: { ...mtkEnv(), ...more.env },
    label: `${path.basename(script)} ${args.join(' ')}`,
    onProgress: more.onProgress,
    onLine: (l) => {
      more.onLine?.(l);
      if (/Sync error/.test(l)) endCurrent(); // comes before anything is read or written; it would wait forever
      else if (/Connection lost, waiting/.test(l)) look();
      else if (/Device detected/.test(l)) {
        store.setPhase(phase, { summary: working });
        store.stage(connect + 1, working, { detail: 'Connected.', reminder: STAY });
      } else if (/Failed to dump partition/.test(l)) store.tell({ warning: 'One part could not be read. The rest is still being copied, and the check at the end will list what is missing.' });
    },
  });
  if (/Sync error/i.test(r.out)) throw failed(`The connection broke right after it started ("Sync error"). Nothing was read or written, and nothing is damaged. ${DARK}`, RECONNECT);
  return r;
}

const restoreHint = (store: Store) =>
  `To go back to stock, run this in Terminal and switch the Tonal on: cd "${MTK_DIR}" && DYLD_LIBRARY_PATH="${mtkEnv().DYLD_LIBRARY_PATH}" "${PYTHON}" mtk.py w boot "${path.join(store.get().backup.dir!, 'boot.bin')}" --serialport DETECT`;

// --- backup ----------------------------------------------------------------

/** Reads progress off the disk: exact, and it does not depend on what mtkclient prints. */
function watchCopy(store: Store, dir: string, copying: () => boolean): NodeJS.Timeout {
  const rate = new Rate();
  let last = 0;
  let moved = Date.now();
  let started = false;
  return setInterval(() => {
    if (!copying()) return;
    let c: ReturnType<typeof copied>;
    try {
      c = copied(dir);
    } catch (e) {
      store.log('backup', `! could not measure progress: ${(e as Error).message}`);
      return;
    }
    if (!c || !c.done) return;
    if (c.done !== last || !started) {
      started = true;
      last = c.done;
      moved = Date.now();
      store.tell({ warning: undefined });
    }
    rate.add(c.done);
    const quiet = Math.floor((Date.now() - moved) / 60_000);
    const now = [...fs.readdirSync(dir)].filter((f) => f.endsWith('.bin') && !f.startsWith('gpt')).map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t)[0]?.f.replace('.bin', '');
    store.tell({
      done: c.done, total: c.total, unit: 'bytes', rate: rate.perSecond(), eta: rate.left(c.total),
      detail: now === 'userdata' ? 'Now copying userdata, by far the largest part. It stays on this one for most of the time.' : now ? `Now copying ${now}.` : 'Connected.',
      ...(quiet >= 2 ? { warning: `Nothing new has arrived for ${quiet} minutes. If this does not change soon, press Stop and switch the Tonal off. What is copied so far is kept.`, eta: undefined } : {}),
    });
  }, 1000);
}

async function backup(store: Store, payload: RunPayload): Promise<string> {
  let dir: string;
  const resume = !!payload.resume && !payload.recheck;
  store.plan(payload.recheck ? ['Check every file'] : ['Connect to the Tonal', ...(resume ? ['Compare with the earlier copy', 'Copy the rest'] : ['Copy every partition']), 'Switch the Tonal off', 'Check every file']);
  if (payload.recheck) {
    // A good copy wins over a newer one that failed.
    const b = store.get().backup;
    dir = b.verified && b.dir ? b.dir : b.lastDir!;
    store.log('backup', `Checking the existing copy in ${dir}`);
  } else {
    const { lastDir } = store.get().backup;
    const part = partialCopy(lastDir);
    // A new copy leaves room for the VM and the like; the rest of one only needs what is missing.
    const need = resume ? Math.ceil((part!.total - part!.done) / 1024 ** 3) + 5 : NEEDED_GB;
    if (freeGb() < need) throw blocked(`Only ${freeGb()} GB is free and ${resume ? 'the rest of the backup' : 'a backup'} needs ${need} GB.${part && !resume ? ` The unfinished copy in ${lastDir} is taking up space.` : ''}`);
    // Every new copy gets its own folder, so no run can ever overwrite an earlier backup.
    dir = resume ? lastDir! : path.join(BACKUP_ROOT, `dump-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    fs.mkdirSync(dir, { recursive: true });
    store.patchState({ backup: { ...store.get().backup, lastDir: dir } });
    if (resume) store.log('backup', `Continuing the copy in ${dir}`);
    let copying = !resume;
    const watch = watchCopy(store, dir, () => copying);
    const r = await mtk(store, 'backup', ['rl', dir], 0, resume ? 'Comparing with the earlier copy' : 'Copying the Tonal', {
      script: path.join(APP, 'scripts', 'copy-tonal.py'),
      env: resume ? { SWONAL_CONTINUE: '1' } : {},
      onLine: (l) => {
        if (!/^Earlier copy matches the Tonal/.test(l)) return;
        copying = true;
        store.setPhase('backup', { summary: 'Copying the rest' });
        store.stage(2, 'Copying the rest', { detail: 'The earlier copy still matches the Tonal.', reminder: STAY });
      },
    }).finally(() => clearInterval(watch));
    if (r.code === 4) {
      fs.writeFileSync(path.join(dir, STALE), 'The Tonal changed after this copy was interrupted, so it cannot be finished. It is safe to delete this folder.\n');
      throw failed('The Tonal has changed since the first part was copied, usually because it started up normally in between. The two parts would not fit together, so this copy cannot be continued. Start a new backup.');
    }
    if (!r.ok) throw failed('The copy did not finish. Nothing on the Tonal was changed, and earlier backups are untouched.', RECONNECT);
  }

  const last = store.live!.stages.length - 1;
  store.setPhase('backup', { summary: payload.recheck ? 'Checking the copy.' : 'Switch the Tonal off now. Checking the copy.' });
  store.stage(last, payload.recheck ? 'Checking the copy' : 'Switch the Tonal off now', { detail: payload.recheck ? '' : 'The copy is finished and the Tonal is no longer needed. This Mac is checking every file.' });
  if (!payload.recheck) store.tell({ stages: store.live!.stages.map((x, i) => (i === last - 1 ? { ...x, state: 'do' } : x)) });
  const problems = dumpProblems(dir);
  problems.forEach((p) => store.log('backup', `! ${p}`));
  if (problems.length) throw failed(`The copy is not complete: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? `; and ${problems.length - 3} more in the log` : ''}.${partialCopy(dir) ? '' : ' Start a new backup.'}`);

  const kind = bootKind(fs.readFileSync(path.join(dir, 'boot.bin')));
  if (kind === 'invalid') throw failed('boot.bin is not an Android boot image, so this copy cannot be trusted. Start a new backup.');
  if (kind === 'patched') throw failed('This Tonal already has a patched boot image, so this copy is not stock and cannot take you back to it. Use your original backup.');
  if (kind === 'unknown') store.log('backup', 'Note: could not read inside boot.bin to confirm that it is stock.');

  const files = [];
  const total = fs.readdirSync(dir).filter((f) => f.endsWith('.bin')).reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0);
  const rate = new Rate(60_000, 5_000);
  let done = 0;
  let told = 0;
  const count = (n: number) => {
    done += n;
    if (Date.now() - told < 1000) return;
    told = Date.now();
    rate.add(done);
    store.tell({ done, total, unit: 'bytes', counting: 'Checked', rate: rate.perSecond(), eta: rate.left(total) });
  };
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.bin')).sort()) {
    checkStopped();
    const file = path.join(dir, name);
    const sha256 = await sha256File(file, count);
    files.push({ name, bytes: fs.statSync(file).size, sha256 });
    store.log('backup', `${sha256.slice(0, 12)}  ${name}`);
  }
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), files.map((f) => `${f.sha256}  ${f.name}\n`).join(''));

  const bootSha = files.find((f) => f.name === 'boot.bin')!.sha256;
  const changed = bootSha !== store.get().backup.bootSha;
  store.patchState({ backup: { dir, lastDir: dir, verified: true, bootSha, files, partial: null } });
  if (changed && !store.get().flashStartedAt) {
    store.patchState({ patch: { outputPath: null, outputSha: null } });
    store.resetPhase('patch');
  }
  return `${files.length} files copied and checked. Copy ${dir} to a second drive before you flash.`;
}

/** The stock image must still be the one that was verified. */
async function requireBackup(store: Store): Promise<string> {
  const b = store.get().backup;
  const boot = b.dir ? path.join(b.dir, 'boot.bin') : '';
  if (!b.verified || !fs.existsSync(boot)) throw blocked('The checked backup cannot be found. Reconnect the drive it is on, or back up again.');
  if ((await sha256File(boot)) !== b.bootSha) throw blocked(`boot.bin in ${b.dir} has changed since it was checked. Restore it from your second copy.`);
  return boot;
}

// --- patch -----------------------------------------------------------------

async function patch(store: Store): Promise<string> {
  store.plan(['Check that the backup is unchanged', 'Start the Linux helper', 'Add Magisk', 'Add ADB access', 'Check the image']);
  store.stage(0, 'Checking the backup');
  const boot = await requireBackup(store);
  if (!fs.existsSync(ADB_KEY)) await runStep(store, 'patch', 'adb', ['start-server']);
  if (!fs.existsSync(ADB_KEY)) throw blocked(`This Mac has no ADB key at ${ADB_KEY}, so the Tonal would refuse to talk to it.`);

  const work = path.join(path.dirname(boot), 'patch-work');
  fs.mkdirSync(work, { recursive: true });
  const magisk = path.join(work, 'magisk_patched.img');
  const out = path.join(work, 'magisk_patched_adb.img');
  for (const stale of [magisk, out]) fs.rmSync(stale, { force: true });
  store.patchState({ patch: { outputPath: null, outputSha: null } });
  fs.copyFileSync(boot, path.join(work, 'boot.bin'));

  if (!(await magiskPatch(store, work)) || !fs.existsSync(magisk)) throw failed('Magisk could not patch the image. The technical log says why. The Tonal has not been touched.');
  store.stage(3, 'Adding ADB access');
  const r2 = await runStep(store, 'patch', PYTHON, [PATCHER, '--input', magisk, '--output', out], { label: 'patch-tonal-boot.py' });
  if (!r2.ok || !fs.existsSync(out)) throw failed('Adding ADB access to the image failed. The technical log says why. The Tonal has not been touched.');

  store.stage(4, 'Checking the image');
  const bytes = fs.statSync(out).size;
  if (bytes !== BOOT_SIZE) throw failed(`The image is ${bytes} bytes and must be exactly ${BOOT_SIZE}. Do not flash it.`);
  const outputSha = await sha256File(out);
  store.patchState({ patch: { outputPath: out, outputSha } });
  return `Image ready (sha256 ${outputSha.slice(0, 12)}). Nothing has been written to the Tonal.`;
}

// --- flash -----------------------------------------------------------------

async function flash(store: Store): Promise<string> {
  store.plan(['Check the backup and the image', 'Connect to the Tonal', 'Write the boot image']);
  store.stage(0, 'Checking the backup and the image', { detail: 'Keep the Tonal off until the app asks for it.' });
  await requireBackup(store);
  const { outputPath, outputSha } = store.get().patch;
  if (!outputPath || !fs.existsSync(outputPath)) throw blocked('The patched image is missing. Build it again.');
  if ((await sha256File(outputPath)) !== outputSha) throw blocked('The patched image has changed since it was built. Build it again.');

  store.patchState({ flashStartedAt: store.get().flashStartedAt ?? new Date().toISOString() });
  store.log('flash', restoreHint(store));
  const r = await mtk(store, 'flash', ['w', 'boot', outputPath], 1, 'Writing. Do not switch the Tonal off', {
    onProgress: (l) => {
      const pct = l.match(/\|\s*([\d.]+)%/)?.[1];
      if (pct) store.tell({ done: Number(pct), total: 100, unit: undefined });
    },
  });
  // mtkclient exits 0 even when the write failed, so only its own "Wrote" line counts.
  if (!r.ok || !/^Wrote .+ to sector \d+/m.test(r.out) || /Failed to write/.test(r.out)) {
    throw failed(`The write was not confirmed. Do not use the Tonal until Flash has passed. ${restoreHint(store)}`, RECONNECT);
  }
  return 'Image written. Switch the Tonal off, wait 10 seconds, then switch it on and let it start normally. Leave the USB cable connected.';
}

// --- adb helpers -----------------------------------------------------------

/** Android 6's adb shell always exits 0, so callers must read the output. */
const shell = async (serial: string, command: string, timeout?: number) => (await run('adb', ['-s', serial, 'shell', command], timeout)).out;
const online = async (serial: string) => {
  const r = await run('adb', ['-s', serial, 'get-state']);
  return r.ok && r.out === 'device'; // "error: device not found" also contains "device"
};
const hasRoot = async (serial: string) => (await shell(serial, 'su -c id')).includes('uid=0(root)');
const hasPackage = async (serial: string, pkg: string) => (await shell(serial, `pm path ${pkg}`)).includes('package:');

async function requireTonal(serial: string): Promise<void> {
  if (!/com\.tonal\.|com\.riptlabs\./.test(await shell(serial, 'pm list packages'))) {
    throw blocked('The connected Android device is not a Tonal. Unplug any phone or tablet and try again.');
  }
}

async function connect(store: Store, phase: PhaseId, target: string, tries = 1): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(3000);
    await runStep(store, phase, 'adb', ['connect', target]);
    if (await online(target)) {
      store.patchState({ device: { ...store.get().device, adbConnected: true } });
      return true;
    }
  }
  store.patchState({ device: { ...store.get().device, adbConnected: false } });
  return false;
}

async function requireTarget(store: Store, phase: PhaseId): Promise<string> {
  const { target } = store.get().device;
  if (!target) throw waiting('Enter the address of the Tonal first.');
  if (!(await connect(store, phase, target, 3))) throw waiting(`The Tonal is not answering at ${target}. Check that it is on and on the same Wi-Fi. If macOS asked about finding devices on your network, allow it in System Settings > Privacy & Security > Local Network. Then try again.`);
  await requireTonal(target);
  if (!(await hasRoot(target))) throw blocked('The Tonal answers but root access is off. Run First boot again.');
  return target;
}

// --- first boot ------------------------------------------------------------

async function firstboot(store: Store): Promise<string> {
  store.plan(['Find the Tonal over USB', 'Install Magisk', 'Check root access', 'Turn off Tonal updates', 'Turn on Wi-Fi access']);
  store.stage(0, 'Looking for the Tonal');
  const listed = await run('adb', ['devices']);
  const usb = listed.out
    .split('\n')
    .map((l) => l.split('\t'))
    .filter(([serial, st]) => st && !serial.includes(':') && !serial.startsWith('emulator-'));
  if (usb.length > 1) throw waiting('More than one Android device is connected by USB. Unplug everything except the Tonal, then try again.');
  let serial: string;
  if (usb.length) {
    if (usb[0][1] === 'unauthorized') throw waiting('On the Tonal, tick "Always allow from this computer" and tap OK. If nothing is on screen, switch it off and on once. Then try again.');
    if (usb[0][1] !== 'device') throw waiting('The Tonal is connected but not ready. Give it a minute to finish starting, then try again.');
    serial = usb[0][0];
  } else {
    const { target } = store.get().device; // already on Wi-Fi from an earlier try
    if (!target || !(await connect(store, 'firstboot', target))) throw waiting('No Tonal found over USB. Switch it on, wait for it to start, check the USB cable, then try again.');
    serial = target;
  }
  await requireTonal(serial);
  store.log('firstboot', 'Tonal found.');
  store.stage(1, 'Installing Magisk');

  if (!(await shell(serial, "su -c 'ls /data/adb/magisk'")).includes('util_functions.sh')) {
    const r = await runStep(store, 'firstboot', 'adb', ['-s', serial, 'install', '-r', MAGISK_APK]);
    if (!r.out.includes('Success')) throw failed('The Magisk app did not install. The technical log says why.');
    await runStep(store, 'firstboot', 'adb', ['-s', serial, 'shell', 'am start -n com.topjohnwu.magisk/.ui.MainActivity']);
    throw waiting('On the Tonal, Magisk shows "Requires Additional Setup". Tap OK. It restarts by itself. When it is back on, press the button again.');
  }
  store.stage(2, 'Checking root access', { detail: 'If the Tonal asks to allow Shell, tap Grant.' });
  if (!(await hasRoot(serial))) throw waiting('Root access is not allowed yet. On the Tonal, open Magisk, then Superuser, switch Shell on, and try again.');

  // An update would replace the patched boot image.
  store.stage(3, 'Turning off Tonal updates');
  const present = (await shell(serial, 'pm list packages')).split('\n').map((l) => l.replace('package:', '').trim());
  const updaters = UPDATERS.filter((p) => present.includes(p));
  for (const p of updaters) await runStep(store, 'firstboot', 'adb', ['-s', serial, 'shell', `su -c 'pm disable ${p}'`]);
  const off = (await shell(serial, "su -c 'pm list packages -d'")).split('\n').map((l) => l.replace('package:', '').trim());
  const stillOn = updaters.filter((p) => !off.includes(p));
  if (stillOn.length) throw failed(`Could not turn off these Tonal updaters: ${stillOn.join(', ')}.`);
  store.log('firstboot', updaters.length ? 'Tonal updates are off.' : 'No Tonal updaters were found.');

  store.stage(4, 'Turning on Wi-Fi access', { detail: 'If macOS asks to find devices on your network, choose Allow.' });
  const ip = (await shell(serial, 'ip -4 addr show wlan0')).match(/inet (\d+\.\d+\.\d+\.\d+)/)?.[1];
  if (!ip) throw waiting('The Tonal is not on Wi-Fi. Connect it in its settings, then try again.');
  const target = `${ip}:5555`;
  if (!(await connect(store, 'firstboot', target))) {
    // Restarting adbd cuts off the shell that asked for it, so it has to run detached.
    const script = path.join(STATE_DIR, 'wifi-adb.sh');
    fs.writeFileSync(script, 'setprop service.adb.tcp.port 5555\nstop adbd\nsleep 2\nstart adbd\n');
    await runStep(store, 'firstboot', 'adb', ['-s', serial, 'push', script, '/data/local/tmp/wifi-adb.sh']);
    await runStep(store, 'firstboot', 'adb', ['-s', serial, 'shell', "su -c 'nohup sh /data/local/tmp/wifi-adb.sh >/dev/null 2>&1 &'"]);
    await sleep(4000);
    if (!(await connect(store, 'firstboot', target, 6))) throw failed(`Wi-Fi access did not come up at ${target}. Check that this Mac is on the same network and that System Settings > Privacy & Security > Local Network allows this app, then try again.`);
  }
  if (!(await hasRoot(target))) throw failed('The Tonal answers over Wi-Fi but without root access.');
  store.patchState({ device: { ...store.get().device, target, adbConnected: true } });
  return `Root works, Tonal updates are off, and the Tonal answers at ${target}. You can unplug the USB cable from this Mac.`;
}

// --- install ---------------------------------------------------------------

async function install(store: Store): Promise<string> {
  store.plan(['Connect over Wi-Fi', 'Install the apps', 'Let Termux unpack itself', 'Install the motor daemon']);
  store.stage(0, 'Connecting to the Tonal');
  const target = await requireTarget(store, 'install');
  const pass = (label: string, extra: string[]) =>
    runStep(store, 'install', 'bash', [INSTALLER, '--target', target, '--kiosk-apk', KIOSK_APK, ...extra], { label });

  store.stage(1, 'Installing the apps', { reminder: 'Leave the Tonal on and on Wi-Fi.' });
  const r1 = await pass('install-device.sh, part 1 of 2: apps', ['--skip-librespot', '--skip-daemon']);
  if (!r1.ok) throw failed('Installing the apps failed. The technical log says why.');
  // install-device.sh only warns when an app fails to install, so check.
  for (const pkg of ['com.swonal.kiosk', 'com.termux']) {
    if (!(await hasPackage(target, pkg))) throw failed(`${pkg} is not on the Tonal after installing. The technical log says why.`);
  }

  store.stage(2, 'Waiting for Termux to unpack itself', { detail: 'Up to 2 minutes.' });
  // Termux unpacks itself the first time it opens, and part 2 needs that finished.
  const ready = async () => (await shell(target, "su -c 'ls /data/data/com.termux/files/usr/bin/pkg'")).trim() === '/data/data/com.termux/files/usr/bin/pkg';
  if (!(await ready())) {
    await runStep(store, 'install', 'adb', ['-s', target, 'shell', 'am start -n com.termux/.app.TermuxActivity']);
    store.log('install', 'Waiting for Termux to unpack itself.');
    let ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      await sleep(3000);
      ok = await ready();
    }
    if (!ok) throw waiting('Termux has not finished setting up. Open it on the Tonal, wait for a prompt, then try again.');
    await sleep(5000);
  }

  store.stage(3, 'Installing the motor daemon', { detail: 'This downloads packages, so it depends on your internet speed.', reminder: 'Leave the Tonal on and on Wi-Fi.' });
  const r2 = await pass('install-device.sh, part 2 of 2: daemon', ['--skip-apks']);
  if (!r2.ok) throw failed('Installing the daemon failed. The technical log says why.');
  return 'Installed. Now switch the Tonal off at its power switch, wait 10 seconds, and switch it on again. After a minute, run Verify.';
}

// --- verify ----------------------------------------------------------------

async function verify(store: Store): Promise<string> {
  store.plan(['Connect over Wi-Fi', 'Ask the motor daemon', 'Check that it started by itself', 'Check the motor firmware']);
  store.stage(0, 'Connecting to the Tonal');
  const target = await requireTarget(store, 'verify');

  store.stage(1, 'Asking the motor daemon');
  // A standard install only listens on the Tonal itself, so go through adb instead of the network.
  const fwd = await run('adb', ['-s', target, 'forward', 'tcp:0', 'tcp:8765']);
  const port = fwd.out.match(/^\d+$/m)?.[0];
  if (!fwd.ok || !port) throw failed(`Could not open a connection to the daemon: ${fwd.out}`);
  let health: Record<string, unknown> | null = null;
  try {
    for (let i = 0; i < 5 && !health; i++) {
      if (i) await sleep(3000);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        health = (await res.json()) as Record<string, unknown>;
      } catch (e) {
        store.log('verify', `No answer yet: ${(e as Error).message}`);
      }
    }
  } finally {
    await run('adb', ['-s', target, 'forward', '--remove', `tcp:${port}`]);
  }

  store.stage(2, 'Checking that it started by itself');
  const bootLog = await shell(target, "su -c 'grep -a service.d /cache/magisk.log'");
  const startedAtBoot = bootLog.includes('exec [98-swonal-daemon.sh]');
  if (!health) {
    throw startedAtBoot
      ? failed('The boot script ran but the daemon does not answer. On the Tonal, /data/swonal/daemon.log says why.')
      : failed('The daemon does not answer and its boot script did not run. Restart the Tonal, wait a minute and try again. If it still fails, run First boot again to check Magisk.');
  }
  store.log('verify', JSON.stringify(health, null, 2));
  const { firmware_version: fw, firmware_verified_by: by, firmware_problem: problem } = health;
  store.patchState({ device: { ...store.get().device, firmware: typeof fw === 'string' ? fw : null } });

  store.stage(3, 'Checking the motor firmware');
  if (health.mock_mode) throw failed('The daemon is running in practice mode, not on the real motor.');
  if (fw && fw !== EXPECTED_FIRMWARE) throw failed(`The motor firmware is ${fw}, not the tested ${EXPECTED_FIRMWARE}. Do not use the motor.`);
  if (health.status !== 'ok') throw failed(`The daemon reports status "${health.status}". Do not use the motor.`);
  if (!startedAtBoot) throw waiting('The daemon works, but it has not been through a restart. Switch the Tonal off, wait 10 seconds, switch it on, wait a minute and verify again. Do not use the motor until this passes.');
  if (!fw || by === 'none') throw waiting(`The motor firmware is not confirmed yet${problem ? ` (${problem})` : ''}. Switch the Tonal off, wait 10 seconds, switch it on, wait a minute and verify again. Do not use the motor until this passes.`);
  return `All good. The daemon started by itself after a restart and the motor firmware is ${fw}.`;
}

// --- runner ----------------------------------------------------------------

const PHASES: Record<PhaseId, (store: Store, payload: RunPayload) => Promise<string>> = { preflight, backup, patch, flash, firstboot, install, verify };

export async function runPhase(store: Store, id: PhaseId, payload: RunPayload = {}): Promise<void> {
  beginRun();
  store.patchState({ activePhase: id, lastError: null });
  store.setPhase(id, { status: 'running', summary: '', fix: undefined, startedAt: new Date().toISOString(), endedAt: undefined });
  store.log(id, `=== ${id} started ===`);
  // A Mac that falls asleep drops the USB link halfway through a three hour copy.
  const awake = spawn('caffeinate', ['-i', '-m', '-w', String(process.pid)], { stdio: 'ignore' });
  awake.on('error', (e) => store.log(id, `! could not keep the Mac awake: ${e.message}`));
  let status: PhaseStatus = 'passed';
  let summary: string;
  let fix: string[] | undefined;
  try {
    summary = await PHASES[id](store, payload);
  } catch (e) {
    const err = e as Error;
    status = err instanceof Halt ? err.status : 'failed';
    fix = err instanceof Halt ? err.fix : undefined;
    summary = err.message;
    if (err instanceof StoppedError) summary = id === 'flash' ? 'Stopped. If writing had begun, the boot image may be incomplete: run Flash again before using the Tonal.' : id === 'backup' ? `Stopped. Nothing on the Tonal was changed.${partialCopy(store.get().backup.lastDir) ? '' : ` ${DARK}`}` : 'Stopped.';
    else if (!(err instanceof Halt)) {
      summary = `Unexpected error: ${err.message}`;
      store.log(id, `! ${err.stack}`);
    }
  }
  awake.kill();
  store.endLive();
  if (id === 'backup') {
    const { backup, flashStartedAt } = store.get();
    const partial = flashStartedAt ? null : partialCopy(backup.lastDir);
    store.patchState({ backup: { ...backup, partial } });
  }
  store.setPhase(id, { status, summary, fix, endedAt: new Date().toISOString() });
  store.log(id, `=== ${id} ${status}: ${summary}`);
  store.patchState({ activePhase: null, lastError: status === 'failed' || status === 'blocked' ? `${id}: ${summary}` : null });
}
