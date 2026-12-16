import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface LedgerEntry {
  pid: number;
  source: 'hotswap' | 'agent' | 'probe';
  command: string;
  started_at: string;
  /** Restore steps intentionally bring the product back up and must survive. */
  keep_after_job: boolean;
}

export function killTree(pid: number): Promise<void> {
  return new Promise(resolvePromise => {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      resolvePromise();
      return;
    }
    if (process.platform === 'win32') {
      const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'});
      child.once('exit', () => resolvePromise());
      child.once('error', () => resolvePromise());
      setTimeout(resolvePromise, 10_000).unref();
    } else {
      try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      resolvePromise();
    }
  });
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}

/** Best-effort guard against killing an unrelated process that reused the pid. */
export function processImageName(pid: number): Promise<string> {
  return new Promise(resolvePromise => {
    if (process.platform !== 'win32') {
      resolvePromise('');
      return;
    }
    const child = spawn('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], {windowsHide: true});
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.once('error', () => resolvePromise(''));
    child.once('exit', () => {
      const match = /^"([^"]+)"/.exec(output.trim());
      resolvePromise(match?.[1] ? match[1].toLowerCase() : '');
    });
    setTimeout(() => resolvePromise(''), 5_000).unref();
  });
}

function commandImageName(command: string): string {
  const trimmed = command.trim().replace(/^"|"$/g, '');
  const whole = basename(trimmed);
  // Windows paths routinely contain spaces ("C:\Program Files\nodejs\node.exe"),
  // so prefer the full string when it already names an executable.
  if (/\.exe$/i.test(whole)) return whole.toLowerCase();
  const first = trimmed.split(/\s+/)[0] ?? '';
  return basename(first.replace(/^"|"$/g, '')).toLowerCase();
}

/**
 * One job's process ledger. A crashed or timed-out job used to leave the agent,
 * probe children or a half-swapped product running; the next job then observed
 * a polluted machine. Every process the engine starts is recorded here and the
 * teardown kills what the plan did not explicitly ask to keep.
 */
export class ProcessLedger {
  private readonly entries = new Map<number, LedgerEntry>();

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as {entries?: LedgerEntry[]};
      for (const entry of raw.entries ?? []) {
        if (Number.isSafeInteger(entry.pid) && entry.pid > 0) this.entries.set(entry.pid, entry);
      }
    } catch { /* first job in this directory */ }
  }

  list(): LedgerEntry[] {
    return [...this.entries.values()].sort((a, b) => a.started_at.localeCompare(b.started_at));
  }

  async record(entry: Omit<LedgerEntry, 'started_at'>): Promise<void> {
    if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0) return;
    this.entries.set(entry.pid, {...entry, started_at: new Date().toISOString()});
    await this.flush();
  }

  async forget(pid: number): Promise<void> {
    if (this.entries.delete(pid)) await this.flush();
  }

  /** Kill everything the plan did not mark to keep. Returns the kill count. */
  async reap(log?: (message: string) => void): Promise<number> {
    let killed = 0;
    for (const entry of this.list()) {
      if (entry.keep_after_job) continue;
      if (!processAlive(entry.pid)) {
        this.entries.delete(entry.pid);
        continue;
      }
      await killTree(entry.pid);
      this.entries.delete(entry.pid);
      killed++;
      log?.('reaped ' + entry.source + ' pid ' + entry.pid + ' (' + entry.command.slice(0, 200) + ')');
    }
    await this.flush();
    return killed;
  }

  private async flush(): Promise<void> {
    await mkdir(dirname(this.path), {recursive: true});
    await writeFile(this.path, JSON.stringify({entries: this.list()}, null, 2));
  }
}

export interface SweepResult {
  scanned: number;
  killed: number;
}

/**
 * A hard kill (crash, reboot, power loss) can leave a job's ledger behind with
 * live children. Reap those on worker startup, but only when the ledger is old
 * enough that no live runner can still own it, and never touch entries the plan
 * asked to keep (restore steps relaunch the product).
 */
export async function sweepStaleLedgers(
  stateRoot: string,
  options: {olderThanMs?: number; log?: (message: string) => void} = {},
): Promise<SweepResult> {
  const olderThanMs = options.olderThanMs ?? 5 * 60_000;
  const marker = join(stateRoot, '.ledger-swept');
  try {
    const seen = await stat(marker);
    if (Date.now() - seen.mtimeMs < olderThanMs) return {scanned: 0, killed: 0};
  } catch { /* first sweep */ }

  const jobsDir = join(stateRoot, 'engine-jobs');
  let names: string[] = [];
  try { names = await readdir(jobsDir); } catch { return {scanned: 0, killed: 0}; }

  let scanned = 0;
  let killed = 0;
  for (const name of names) {
    const file = join(jobsDir, name, 'processes.json');
    let mtime: number;
    try { mtime = (await stat(file)).mtimeMs; } catch { continue; }
    const age = Date.now() - mtime;
    // NTFS timestamps can round up past the wall clock; a negative age is
    // stale, not fresh.
    if (age > 0 && age < olderThanMs) continue;

    let entries: LedgerEntry[] = [];
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as {entries?: LedgerEntry[]};
      entries = Array.isArray(raw.entries) ? raw.entries : [];
    } catch { continue; }
    scanned++;
    const kept: LedgerEntry[] = [];
    for (const entry of entries) {
      if (entry.keep_after_job) { kept.push(entry); continue; }
      if (!Number.isSafeInteger(entry.pid) || !processAlive(entry.pid)) continue;
      const image = await processImageName(entry.pid);
      const expected = commandImageName(entry.command);
      if (image && expected && image !== expected) continue;
      await killTree(entry.pid);
      killed++;
      options.log?.('swept stale ' + entry.source + ' pid ' + entry.pid + ' from ' + name);
    }
    await writeFile(file, JSON.stringify({entries: kept}, null, 2));
  }
  await writeFile(marker, new Date().toISOString());
  return {scanned, killed};
}

