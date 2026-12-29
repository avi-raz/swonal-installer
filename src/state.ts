import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { partialCopy } from './image.js';
import { tidy } from './live.js';
import type { Live } from './live.js';

export const VERSION = '0.4.0';

export type PhaseId = 'preflight' | 'backup' | 'patch' | 'flash' | 'firstboot' | 'install' | 'verify';
/** waiting = nothing is wrong, the person has to do something and press the button again. */
export type PhaseStatus = 'idle' | 'running' | 'waiting' | 'passed' | 'failed' | 'blocked';

export interface Check {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  remedy?: string;
}

export interface PhaseMeta {
  id: PhaseId;
  title: string;
  nav: string;
  blurb: string;
  action: string;
  destructive: boolean;
  /** How long it takes, in words. */
  time: string;
  /** Ticked by the person before the step can start. The server enforces it. */
  safety: string[];
}

export interface PhaseState {
  id: PhaseId;
  status: PhaseStatus;
  summary: string;
  checks?: Check[];
  /** What to do about a problem, in order. */
  fix?: string[];
  startedAt?: string;
  endedAt?: string;
}

export interface InstallerState {
  version: string;
  updatedAt: string;
  machine: string;
  os: string;
  activePhase: PhaseId | null;
  lastError: string | null;
  device: { target: string; adbConnected: boolean; firmware: string | null };
  backup: { dir: string | null; lastDir: string | null; verified: boolean; bootSha: string | null; files: { name: string; bytes: number; sha256: string }[]; /** An interrupted copy in lastDir that can be finished. */ partial: { done: number; total: number } | null };
  patch: { outputPath: string | null; outputSha: string | null };
  /** Set just before the first write to the Tonal. From then on a new dump would not be stock. */
  flashStartedAt: string | null;
  phases: Record<PhaseId, PhaseState>;
}

const LIVE = ['Front panel closed, all 4 screws in, USB cable routed out', 'Both arms folded in', 'Everyone is standing clear of the machine'];

export const PHASE_META: PhaseMeta[] = [
  { id: 'preflight', nav: 'Set up', title: 'Set up this Mac', blurb: 'Unpacks and tests everything the other steps need. It is all inside this app, except one 17 MB download from Google.', action: 'Set up', destructive: false, time: 'Under a minute, plus a 17 MB download', safety: ['I accept the Android SDK terms (developer.android.com/studio/terms), which Google requires for its Android tools'] },
  { id: 'backup', nav: 'Back up', title: 'Back up the Tonal', blurb: 'Copies every partition to this Mac. This copy is your only way back to stock. Start with the Tonal switched off and the USB cable connected.', action: 'Start backup', destructive: false, time: '2.5 to 3 hours for about 30 GB', safety: LIVE },
  { id: 'patch', nav: 'Build boot image', title: 'Build the boot image', blurb: 'Patches a copy of your boot partition on this Mac. Nothing is written to the Tonal.', action: 'Build image', destructive: false, time: 'Under a minute', safety: [] },
  { id: 'flash', nav: 'Flash', title: 'Flash the boot image', blurb: 'Writes the patched image to the Tonal. This is the first step that changes the machine. Start with the Tonal switched off and the USB cable connected.', action: 'Flash the Tonal', destructive: true, time: 'A few minutes', safety: ['The backup is also copied to a second drive', ...LIVE] },
  { id: 'firstboot', nav: 'First boot', title: 'First boot', blurb: 'Finishes Magisk setup, turns off Tonal updates and switches on Wi-Fi access. Turn the Tonal on normally with the USB cable still connected.', action: 'Set up', destructive: false, time: 'A few minutes. It stops when it needs you to do something on the Tonal', safety: [] },
  { id: 'install', nav: 'Install', title: 'Install swonal-ui', blurb: 'Installs the kiosk, Termux and the motor daemon over Wi-Fi.', action: 'Install', destructive: false, time: 'Depends on your internet speed', safety: [] },
  { id: 'verify', nav: 'Verify', title: 'Verify', blurb: 'Checks the daemon, the motor firmware, and that everything starts again after a restart.', action: 'Verify', destructive: false, time: 'Under a minute', safety: [] },
];
export const ORDER = PHASE_META.map((m) => m.id);

const STATE_DIR = process.env.SWONAL_STATE_DIR || path.join(os.homedir(), '.swonal-installer');
const LOG_DIR = path.join(STATE_DIR, 'logs');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const STATUS_MD = path.join(STATE_DIR, 'STATUS.md');

function emptyState(): InstallerState {
  return {
    version: VERSION,
    updatedAt: new Date().toISOString(),
    machine: os.hostname(),
    os: `${os.type()} ${os.release()}`,
    activePhase: null,
    lastError: null,
    device: { target: '', adbConnected: false, firmware: null },
    backup: { dir: null, lastDir: null, verified: false, bootSha: null, files: [], partial: null },
    patch: { outputPath: null, outputSha: null },
    flashStartedAt: null,
    phases: Object.fromEntries(ORDER.map((id) => [id, { id, status: 'idle', summary: '' }])) as unknown as Record<PhaseId, PhaseState>,
  };
}

export class Store extends EventEmitter {
  private state: InstallerState;
  live: Live | null = null;
  private lastProgress = { shown: 0, filed: 0 };

  constructor() {
    super();
    fs.mkdirSync(LOG_DIR, { recursive: true });
    this.state = emptyState();
    if (fs.existsSync(STATE_FILE)) {
      try {
        this.state = this.restore(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
      } catch (e) {
        const kept = `${STATE_FILE}.unreadable-${Date.now()}`;
        fs.renameSync(STATE_FILE, kept);
        this.state.lastError = `Saved progress could not be read, so this is a fresh start. The old file is ${kept}.`;
        console.error(this.state.lastError, e);
      }
    }
    this.persist();
  }

  private restore(old: Partial<InstallerState>): InstallerState {
    const s = emptyState();
    Object.assign(s.device, old.device, { adbConnected: false });
    s.flashStartedAt = old.flashStartedAt ?? null;
    s.lastError = old.lastError ?? null;
    // Backups from 0.1 have no bootSha: they were never really verified, so they do not count.
    if (old.backup?.bootSha) Object.assign(s.backup, old.backup);
    else if (old.backup?.lastDir) s.backup.lastDir = old.backup.lastDir;
    if (old.patch && s.backup.verified) s.patch = { outputPath: old.patch.outputPath ?? null, outputSha: old.patch.outputSha ?? null };
    for (const id of ORDER) {
      const p = old.phases?.[id];
      if (!p) continue;
      s.phases[id] = { id, status: p.status, summary: p.summary, checks: p.checks, fix: p.fix, startedAt: p.startedAt, endedAt: p.endedAt };
      // Nothing can still be running: this process has only just started.
      if (p.status === 'running') {
        s.phases[id].status = 'failed';
        s.phases[id].summary = id === 'flash' ? 'The installer closed during the flash. Do not use the Tonal yet: run Flash again.' : 'The installer closed while this step was running. Run it again.';
      }
    }
    s.backup.partial = s.flashStartedAt ? null : partialCopy(s.backup.lastDir); // the drive decides, not the saved state
    if (!s.backup.verified) {
      for (const id of ['backup', 'patch'] as PhaseId[]) if (s.phases[id].status === 'passed') s.phases[id] = { id, status: 'idle', summary: '' };
    }
    return s;
  }

  get(): InstallerState {
    return this.state;
  }

  private persist(): void {
    this.state.updatedAt = new Date().toISOString();
    // Write beside and rename, so a crash cannot leave half a file.
    fs.writeFileSync(`${STATE_FILE}.tmp`, JSON.stringify(this.state, null, 2));
    fs.renameSync(`${STATE_FILE}.tmp`, STATE_FILE);
    fs.writeFileSync(STATUS_MD, this.statusMarkdown());
    this.emit('state', this.state);
  }

  private logPath(phase: PhaseId): string {
    return path.join(LOG_DIR, `${phase}.log`);
  }

  log(phase: PhaseId, line: string): void {
    fs.appendFileSync(this.logPath(phase), `${new Date().toISOString()} ${line}\n`);
    this.show(phase, line, false);
  }

  private show(phase: PhaseId, raw: string, progress: boolean): void {
    const line = tidy(raw);
    if (line !== null) this.emit('log', { phase, line, progress });
  }

  /** Start showing progress: the stages this step will go through. */
  plan(labels: string[]): void {
    this.live = { title: 'Starting', detail: '', since: Date.now(), stages: labels.map((label) => ({ label, state: 'todo' })) };
    this.emit('live', this.live);
  }
  /** Move to a stage. Everything about the previous one is dropped. */
  stage(n: number, title: string, more: Partial<Live> = {}): void {
    const stages = this.live!.stages.map((s, i) => ({ ...s, state: i < n ? ('done' as const) : i === n ? ('active' as const) : ('todo' as const) }));
    this.live = { title, detail: '', since: Date.now(), stages, ...more };
    this.emit('live', this.live);
  }
  /** Update the stage on screen. */
  tell(more: Partial<Live>): void {
    if (!this.live) return;
    this.live = { ...this.live, ...more };
    this.emit('live', this.live);
  }
  endLive(): void {
    this.live = null;
    this.emit('live', null);
  }

  /** A line that replaces the previous one on screen; saved to the file only every 30 s. */
  progress(phase: PhaseId, line: string): void {
    const now = Date.now();
    if (now - this.lastProgress.filed > 30_000) {
      this.lastProgress.filed = now;
      fs.appendFileSync(this.logPath(phase), `${new Date().toISOString()} ${line}\n`);
    }
    if (now - this.lastProgress.shown > 250) {
      this.lastProgress.shown = now;
      this.show(phase, line, true);
    }
  }

  /** The most recent run of a phase, so a page reload does not lose the log. */
  recentLog(phase: PhaseId): string[] {
    const file = this.logPath(phase);
    if (!fs.existsSync(file)) return [];
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - 256 * 1024);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split('\n').filter(Boolean).map((l) => tidy(l.replace(/^\S+Z /, ''))).filter((l) => l !== null);
    const from = lines.lastIndexOf(`=== ${phase} started ===`);
    return lines.slice(from < 0 ? 0 : from);
  }

  setPhase(id: PhaseId, patch: Partial<PhaseState>): void {
    this.state.phases[id] = { ...this.state.phases[id], ...patch };
    this.persist();
  }

  resetPhase(id: PhaseId): void {
    this.state.phases[id] = { id, status: 'idle', summary: '' };
    this.persist();
  }

  patchState(patch: Partial<InstallerState>): void {
    this.state = { ...this.state, ...patch };
    this.persist();
  }

  private statusMarkdown(): string {
    const s = this.state;
    const mark: Record<PhaseStatus, string> = { idle: ' ', running: '~', waiting: '?', passed: 'x', failed: '!', blocked: '!' };
    const phases = PHASE_META.flatMap((m) => {
      const p = s.phases[m.id];
      return [
        `- [${mark[p.status]}] ${m.id} - ${p.status} - ${p.summary || m.blurb}`,
        ...(p.checks ?? []).filter((c) => c.status !== 'pass').map((c) => `    ${c.status.toUpperCase()} ${c.label}: ${c.detail}${c.remedy ? ` -> ${c.remedy}` : ''}`),
      ];
    });
    return [
      '# Swonal Installer, live status',
      '',
      `_version ${s.version}, updated ${s.updatedAt} on ${s.machine} (${s.os})_`,
      '',
      `active phase: ${s.activePhase ?? 'none'}`,
      `last error: ${s.lastError ?? 'none'}`,
      '',
      '## Phases',
      ...phases,
      '',
      '## Device',
      `target: ${s.device.target || 'unset'}  adbConnected: ${s.device.adbConnected}  firmware: ${s.device.firmware ?? '?'}`,
      `first write to the Tonal: ${s.flashStartedAt ?? 'never'}`,
      '',
      '## Backup',
      `dir: ${s.backup.dir ?? 'none'}  verified: ${s.backup.verified}  files: ${s.backup.files.length}`,
      '',
      '## Patch',
      `output: ${s.patch.outputPath ?? 'none'}  sha256: ${s.patch.outputSha ?? 'none'}`,
      '',
      '## For a Claude session helping out',
      `Per-phase logs: ${LOG_DIR}/<phase>.log`,
      'Read the failed/blocked/waiting phase above, then tail its log. Do not touch the Tonal or flash anything without the user.',
      '',
    ].join('\n');
  }
}

export { STATE_DIR };
