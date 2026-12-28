import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type PhaseId = 'preflight' | 'backup' | 'patch' | 'flash' | 'install' | 'verify';
export type PhaseStatus = 'idle' | 'running' | 'passed' | 'failed' | 'blocked';

export interface Check {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
  remedy?: string;
}

export interface PhaseState {
  id: PhaseId;
  title: string;
  blurb: string;
  destructive: boolean;
  status: PhaseStatus;
  summary: string;
  blockedReason?: string;
  checks?: Check[];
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
  device: { target: string; adbConnected: boolean; board: string | null; firmware: string | null };
  backup: { dir: string | null; verified: boolean; files: { name: string; bytes: number; sha256: string }[] };
  patch: { inputSha: string | null; outputPath: string | null; outputSha: string | null };
  phases: Record<PhaseId, PhaseState>;
}

export const PHASE_META: { id: PhaseId; title: string; blurb: string; destructive: boolean }[] = [
  { id: 'preflight', title: 'Preflight', blurb: 'Check this Mac has the tools and space for the job.', destructive: false },
  { id: 'backup', title: 'Back up the Tonal', blurb: 'Dump every partition over USB and verify checksums. Your only safety net.', destructive: false },
  { id: 'patch', title: 'Build patched boot image', blurb: 'Magisk-patch a COPY of boot.bin and inject ADB + kiosk unlock. Nothing is written to the Tonal.', destructive: false },
  { id: 'flash', title: 'Flash patched boot', blurb: 'Write the patched boot partition to the Tonal. The point of no return.', destructive: true },
  { id: 'install', title: 'Install swonal-ui', blurb: 'Install the kiosk, Termux and daemon over Wi-Fi ADB.', destructive: false },
  { id: 'verify', title: 'Verify', blurb: 'Confirm the daemon answers and the motor firmware is 5.2.18.0, then reboot-test.', destructive: false },
];

const STATE_DIR = process.env.SWONAL_STATE_DIR || path.join(os.homedir(), '.swonal-installer');
const LOG_DIR = path.join(STATE_DIR, 'logs');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const STATUS_MD = path.join(STATE_DIR, 'STATUS.md');

function emptyState(): InstallerState {
  const phases = {} as Record<PhaseId, PhaseState>;
  for (const m of PHASE_META) {
    phases[m.id] = {
      id: m.id,
      title: m.title,
      blurb: m.blurb,
      destructive: m.destructive,
      status: 'idle',
      summary: '',
    };
  }
  return {
    version: '0.1.0',
    updatedAt: new Date().toISOString(),
    machine: os.hostname(),
    os: `${os.type()} ${os.release()}`,
    activePhase: null,
    lastError: null,
    device: { target: process.env.SWONAL_TARGET || '', adbConnected: false, board: null, firmware: null },
    backup: { dir: process.env.SWONAL_BACKUP_DIR || path.join(os.homedir(), 'tonal-backup'), verified: false, files: [] },
    patch: { inputSha: null, outputPath: null, outputSha: null },
    phases,
  };
}

export class Store extends EventEmitter {
  state: InstallerState;

  constructor() {
    super();
    fs.mkdirSync(LOG_DIR, { recursive: true });
    this.state = emptyState();
    // Keep phase metadata fresh even if an old state.json is loaded.
    if (fs.existsSync(STATE_FILE)) {
      try {
        const loaded = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as InstallerState;
        this.state = { ...emptyState(), ...loaded, phases: this.mergePhases(loaded) };
      } catch {
        /* corrupt state, start fresh */
      }
    }
    this.persist();
  }

  private mergePhases(loaded: InstallerState): Record<PhaseId, PhaseState> {
    const fresh = emptyState().phases;
    for (const m of PHASE_META) {
      const prev = loaded.phases?.[m.id];
      if (prev) fresh[m.id] = { ...fresh[m.id], status: prev.status, summary: prev.summary, blockedReason: prev.blockedReason, checks: prev.checks, startedAt: prev.startedAt, endedAt: prev.endedAt };
    }
    return fresh;
  }

  get(): InstallerState {
    return this.state;
  }

  persist(): void {
    this.state.updatedAt = new Date().toISOString();
    fs.writeFileSync(STATE_FILE, JSON.stringify(this.state, null, 2));
    fs.writeFileSync(STATUS_MD, this.statusMarkdown());
    this.emit('state', this.state);
  }

  logPath(phase: PhaseId): string {
    return path.join(LOG_DIR, `${phase}.log`);
  }

  log(phase: PhaseId, line: string): void {
    const ts = new Date().toISOString();
    fs.appendFileSync(this.logPath(phase), `${ts} ${line}\n`);
    this.emit('log', { phase, line, ts });
  }

  setPhase(id: PhaseId, patch: Partial<PhaseState>): void {
    this.state.phases[id] = { ...this.state.phases[id], ...patch };
    this.persist();
  }

  patchState(patch: Partial<InstallerState>): void {
    this.state = { ...this.state, ...patch };
    this.persist();
  }

  private statusMarkdown(): string {
    const s = this.state;
    const mark = (st: PhaseStatus) => (st === 'passed' ? 'x' : st === 'running' ? '~' : st === 'failed' || st === 'blocked' ? '!' : ' ');
    const lines: string[] = [];
    lines.push('# Swonal Installer, live status');
    lines.push('');
    lines.push(`_updated ${s.updatedAt} on ${s.machine} (${s.os})_`);
    lines.push('');
    lines.push(`active phase: ${s.activePhase ?? 'none'}`);
    lines.push(`last error: ${s.lastError ?? 'none'}`);
    lines.push('');
    lines.push('## Phases');
    for (const m of PHASE_META) {
      const p = s.phases[m.id];
      lines.push(`- [${mark(p.status)}] ${m.id} - ${p.status} - ${p.summary || p.blurb}`);
      if (p.blockedReason) lines.push(`    blocked: ${p.blockedReason}`);
      for (const c of p.checks ?? []) {
        if (c.status !== 'pass') lines.push(`    ${c.status.toUpperCase()} ${c.label}: ${c.detail}${c.remedy ? ` -> ${c.remedy}` : ''}`);
      }
    }
    lines.push('');
    lines.push('## Device');
    lines.push(`target: ${s.device.target || 'unset'}  adbConnected: ${s.device.adbConnected}  board: ${s.device.board ?? '?'}  firmware: ${s.device.firmware ?? '?'}`);
    lines.push('');
    lines.push('## Backup');
    lines.push(`dir: ${s.backup.dir ?? 'unset'}  verified: ${s.backup.verified}  files: ${s.backup.files.length}`);
    lines.push('');
    lines.push('## Patch');
    lines.push(`output: ${s.patch.outputPath ?? 'none'}  sha256: ${s.patch.outputSha ?? 'none'}`);
    lines.push('');
    lines.push('## For a Claude session helping out');
    lines.push(`Per-phase logs: ${LOG_DIR}/<phase>.log`);
    lines.push('Read the failed/blocked phase above, then tail its log. Do not touch the Tonal or flash anything without the user.');
    lines.push('');
    return lines.join('\n');
  }
}

export { STATE_DIR, LOG_DIR, STATE_FILE, STATUS_MD };
