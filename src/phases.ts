import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Check, PhaseId, Store } from './state.js';
import { runStep, sh, which } from './runner.js';

const HOME = os.homedir();
const SWONAL_UI_DIR = process.env.SWONAL_UI_DIR || path.join(HOME, 'Claude', 'swonal-ui');
const MTK_DIR = process.env.SWONAL_MTKCLIENT_DIR || path.join(HOME, 'mtkclient');
const BOOT_SIZE = 16777216; // boot partition is exactly 16 MiB on Tonal V1

function sha256File(p: string): string {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}

function block(store: Store, id: PhaseId, reason: string): void {
  store.setPhase(id, { status: 'blocked', blockedReason: reason, summary: reason, endedAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------

async function preflight(store: Store): Promise<void> {
  const checks: Check[] = [];

  checks.push({ id: 'node', label: 'Node.js', status: 'pass', detail: process.version });

  const py = await sh('python3 --version');
  checks.push({ id: 'python', label: 'Python 3', status: py.code === 0 ? 'pass' : 'fail', detail: py.out.trim() || 'not found', remedy: py.code === 0 ? undefined : 'brew install python@3.12' });

  const adb = await which('adb');
  checks.push({ id: 'adb', label: 'adb (android-platform-tools)', status: adb ? 'pass' : 'fail', detail: adb || 'missing', remedy: adb ? undefined : 'brew install android-platform-tools' });

  const docker = await which('docker');
  let dockerUp = false;
  if (docker) dockerUp = (await sh('docker info >/dev/null 2>&1 && echo up')).out.includes('up');
  checks.push({
    id: 'docker',
    label: 'Docker (container boot-patch path)',
    status: docker ? (dockerUp ? 'pass' : 'warn') : 'warn',
    detail: docker ? (dockerUp ? 'daemon running' : 'installed, daemon not running') : 'missing',
    remedy: docker ? (dockerUp ? undefined : 'open Docker Desktop') : 'install Docker Desktop, or use the Android-phone patch fallback',
  });

  const lib = await sh('brew --prefix libusb 2>/dev/null');
  const libOk = lib.code === 0 && !!lib.out.trim();
  checks.push({ id: 'libusb', label: 'libusb (mtkclient USB)', status: libOk ? 'pass' : 'warn', detail: lib.out.trim() || 'missing', remedy: libOk ? undefined : 'brew install libusb' });

  const mtk = fs.existsSync(path.join(MTK_DIR, 'mtk.py'));
  checks.push({ id: 'mtkclient', label: 'mtkclient', status: mtk ? 'pass' : 'warn', detail: mtk ? MTK_DIR : 'not cloned', remedy: mtk ? undefined : `git clone https://github.com/bkerler/mtkclient ${MTK_DIR}` });

  const sui = fs.existsSync(path.join(SWONAL_UI_DIR, 'scripts', 'patch-tonal-boot.py'));
  checks.push({ id: 'swonal-ui', label: 'swonal-ui checkout', status: sui ? 'pass' : 'fail', detail: sui ? SWONAL_UI_DIR : 'missing', remedy: sui ? undefined : `git clone https://github.com/brombomb/swonal-ui ${SWONAL_UI_DIR}` });

  const df = await sh(`df -k "${HOME}" | tail -1 | awk '{print $4}'`);
  const freeGb = Math.round(parseInt(df.out.trim() || '0', 10) / 1024 / 1024);
  checks.push({ id: 'disk', label: 'Free disk (need ~40 GB for a full backup)', status: freeGb >= 40 ? 'pass' : freeGb >= 15 ? 'warn' : 'fail', detail: `${freeGb} GB free`, remedy: freeGb >= 40 ? undefined : 'free space, or dump userdata to an external drive' });

  const fails = checks.filter((c) => c.status === 'fail');
  const warns = checks.filter((c) => c.status === 'warn');
  store.setPhase('preflight', {
    status: fails.length ? 'failed' : 'passed',
    checks,
    summary: fails.length ? `${fails.length} blocker(s): ${fails.map((f) => f.id).join(', ')}` : `Core tools present${warns.length ? `, ${warns.length} warning(s): ${warns.map((w) => w.id).join(', ')}` : ''}`,
    endedAt: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------

async function backup(store: Store): Promise<void> {
  if (!fs.existsSync(path.join(MTK_DIR, 'mtk.py'))) {
    return block(store, 'backup', `mtkclient not found at ${MTK_DIR}. Clone it (see preflight), then re-run.`);
  }
  const s = store.get();
  const dir = s.backup.dir || path.join(HOME, 'tonal-backup');
  fs.mkdirSync(dir, { recursive: true });

  store.log('backup', `Dumping all partitions to ${dir} (slow: ~30 GB, 2.5-3 h).`);
  store.log('backup', 'Connect the Tonal micro-USB to this Mac, start this step, then switch the Tonal ON so mtkclient catches BROM.');

  const r = await runStep(store, 'backup', 'python3', ['mtk.py', 'rl', dir, '--serialport', 'DETECT'], { cwd: MTK_DIR, label: `python3 mtk.py rl ${dir} --serialport DETECT` });
  if (!r.ok) return block(store, 'backup', 'mtkclient exited non-zero. Read logs/backup.log (device not in BROM, bad cable, or USB claimed by a VM).');

  // Verify
  const boot = path.join(dir, 'boot.bin');
  if (!fs.existsSync(boot)) return block(store, 'backup', 'boot.bin not found in the dump. Backup incomplete.');
  const bytes = fs.statSync(boot).size;
  if (bytes !== BOOT_SIZE) return block(store, 'backup', `boot.bin is ${bytes} bytes, expected ${BOOT_SIZE}. Dump is corrupt, re-run.`);

  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.bin'))
    .map((name) => ({ name, bytes: fs.statSync(path.join(dir, name)).size, sha256: sha256File(path.join(dir, name)) }));
  fs.writeFileSync(path.join(dir, 'SHA256SUMS'), files.map((f) => `${f.sha256}  ${f.name}`).join('\n') + '\n');

  store.patchState({ backup: { dir, verified: true, files } });
  store.setPhase('backup', { status: 'passed', summary: `${files.length} partitions dumped and checksummed, boot.bin size OK. Copy ${dir} to a second drive before flashing.`, endedAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------

async function patch(store: Store): Promise<void> {
  const s = store.get();
  if (!s.backup.verified) return block(store, 'patch', 'Backup is not verified yet. Run the backup phase first.');
  const dir = s.backup.dir!;
  const boot = path.join(dir, 'boot.bin');
  if (!fs.existsSync(boot)) return block(store, 'patch', `boot.bin missing at ${boot}.`);
  if (!fs.existsSync(path.join(SWONAL_UI_DIR, 'scripts', 'patch-tonal-boot.py'))) return block(store, 'patch', 'swonal-ui checkout missing (see preflight).');

  const docker = await which('docker');
  const dockerUp = docker ? (await sh('docker info >/dev/null 2>&1 && echo up')).out.includes('up') : false;
  if (!dockerUp) return block(store, 'patch', 'Docker daemon not running. Start Docker Desktop, or switch to the Android-phone patch fallback.');

  const work = path.join(dir, 'patch-work');
  fs.mkdirSync(work, { recursive: true });
  const bootCopy = path.join(work, 'boot.bin');
  fs.copyFileSync(boot, bootCopy);
  const inputSha = sha256File(bootCopy);
  store.patchState({ patch: { inputSha, outputPath: null, outputSha: null } });

  // Step 1: Magisk v27 boot_patch.sh inside the container (4 KB pages), no SELinux-weakening payload.
  const r1 = await runStep(store, 'patch', 'bash', [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'scripts', 'patch-in-container.sh'), work], { label: 'Magisk patch in container' });
  if (!r1.ok) return block(store, 'patch', 'Container Magisk patch failed, see logs/patch.log. Fallback: patch on the Android phone.');
  const magiskPatched = path.join(work, 'magisk_patched.img');
  if (!fs.existsSync(magiskPatched)) return block(store, 'patch', 'magisk_patched.img not produced by the container.');

  // Step 2: swonal-ui injector (keeps SELinux enforcing, adds key-authed ADB + kiosk unlock).
  const out = path.join(work, 'magisk_patched_adb.img');
  const r2 = await runStep(store, 'patch', 'python3', [path.join(SWONAL_UI_DIR, 'scripts', 'patch-tonal-boot.py'), '--input', magiskPatched, '--output', out], { label: 'patch-tonal-boot.py inject ADB + kiosk unlock' });
  if (!r2.ok || !fs.existsSync(out)) return block(store, 'patch', 'patch-tonal-boot.py failed, see logs/patch.log.');

  const outputSha = sha256File(out);
  store.patchState({ patch: { inputSha, outputPath: out, outputSha } });
  store.setPhase('patch', { status: 'passed', summary: `Patched boot ready: ${out} (sha256 ${outputSha.slice(0, 12)}...). Nothing written to the Tonal.`, endedAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------

async function flash(store: Store, payload: Record<string, unknown>): Promise<void> {
  const s = store.get();
  if (!s.backup.verified) return block(store, 'flash', 'Refusing to flash: backup is not verified.');
  if (!s.patch.outputPath || !fs.existsSync(s.patch.outputPath)) return block(store, 'flash', 'No patched boot image. Run the patch phase first.');
  if (payload.confirm !== 'FLASH') return block(store, 'flash', 'Type FLASH to confirm. This writes the boot partition and is the point of no return.');
  if (!fs.existsSync(path.join(MTK_DIR, 'mtk.py'))) return block(store, 'flash', 'mtkclient not found.');

  store.log('flash', `Flashing ${s.patch.outputPath} to boot. If it fails, restore ${path.join(s.backup.dir!, 'boot.bin')} the same way.`);
  const r = await runStep(store, 'flash', 'python3', ['mtk.py', 'w', 'boot', s.patch.outputPath, '--serialport', 'DETECT'], { cwd: MTK_DIR, label: `python3 mtk.py w boot <patched> --serialport DETECT` });
  if (!r.ok) return block(store, 'flash', 'Flash exited non-zero. Do NOT boot. Re-enter BROM and re-run, or restore boot.bin.');
  store.setPhase('flash', { status: 'passed', summary: 'Patched boot written. Power-cycle the Tonal, then run Install.', endedAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------

async function install(store: Store): Promise<void> {
  const s = store.get();
  const target = s.device.target;
  if (!target) return block(store, 'install', 'No ADB target set (e.g. 192.168.1.50:5555). Set it in the UI.');
  const adb = await which('adb');
  if (!adb) return block(store, 'install', 'adb not installed (see preflight).');

  await runStep(store, 'install', 'adb', ['connect', target], { label: `adb connect ${target}` });
  const probe = await sh(`adb -s ${target} get-state 2>&1`);
  if (!probe.out.includes('device')) {
    store.patchState({ device: { ...s.device, adbConnected: false } });
    return block(store, 'install', `adb cannot reach ${target}. Confirm the Tonal is rooted, on Wi-Fi, and Wi-Fi ADB is on.`);
  }
  store.patchState({ device: { ...s.device, adbConnected: true } });

  const installer = path.join(SWONAL_UI_DIR, 'scripts', 'install-device.sh');
  if (!fs.existsSync(installer)) return block(store, 'install', 'install-device.sh missing from swonal-ui checkout.');
  const r = await runStep(store, 'install', 'bash', [installer, '--target', target], { label: `install-device.sh --target ${target}` });
  if (!r.ok) return block(store, 'install', 'install-device.sh failed, see logs/install.log.');
  store.setPhase('install', { status: 'passed', summary: 'swonal-ui installed. Run Verify.', endedAt: new Date().toISOString() });
}

// ---------------------------------------------------------------------------

async function verify(store: Store): Promise<void> {
  const s = store.get();
  const host = (s.device.target || '').split(':')[0];
  if (!host) return block(store, 'verify', 'No target host set.');
  const r = await sh(`curl -fsS --max-time 5 http://${host}:8765/health`);
  store.log('verify', r.out.trim() || '(no response)');
  if (r.code !== 0) return block(store, 'verify', `Daemon health check failed at http://${host}:8765/health. Check logs/verify.log and the daemon boot script.`);
  let fw: string | null = null;
  try {
    fw = (JSON.parse(r.out).firmware_version as string) ?? null;
  } catch {
    /* non-JSON */
  }
  store.patchState({ device: { ...s.device, firmware: fw } });
  const ok = fw === '5.2.18.0';
  store.setPhase('verify', {
    status: ok ? 'passed' : 'failed',
    summary: ok ? 'Daemon healthy, firmware 5.2.18.0 confirmed. Reboot-test next (adb reboot, wait 60s, re-verify).' : `Daemon answered but firmware is ${fw ?? 'unknown'}, not the tested 5.2.18.0. Stop and check compatibility.`,
    endedAt: new Date().toISOString(),
  });
}

// ---------------------------------------------------------------------------

export async function runPhase(store: Store, id: PhaseId, payload: Record<string, unknown> = {}): Promise<void> {
  store.patchState({ activePhase: id, lastError: null });
  store.setPhase(id, { status: 'running', summary: 'Running...', blockedReason: undefined, startedAt: new Date().toISOString(), endedAt: undefined });
  store.log(id, `=== ${id} started ===`);
  try {
    switch (id) {
      case 'preflight':
        await preflight(store);
        break;
      case 'backup':
        await backup(store);
        break;
      case 'patch':
        await patch(store);
        break;
      case 'flash':
        await flash(store, payload);
        break;
      case 'install':
        await install(store);
        break;
      case 'verify':
        await verify(store);
        break;
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    store.setPhase(id, { status: 'failed', summary: `crashed: ${msg}`, endedAt: new Date().toISOString() });
    store.patchState({ lastError: `${id}: ${msg}` });
  } finally {
    store.log(id, `=== ${id} ${store.get().phases[id].status} ===`);
    store.patchState({ activePhase: null });
  }
}
