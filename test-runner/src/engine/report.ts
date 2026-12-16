import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { EngineJobState } from './job-state.js';
import type { ProbeResult } from './probe.js';

/**
 * One observable fact about the installed product: a version string plus the
 * hashes of the files a hotswap is allowed to replace. Captured before and
 * after a job so "the swap took effect" is evidence, not an inference.
 */
export interface FileFingerprint {
  root: string;
  version?: string;
  files: Record<string, string>;
  skipped?: string[];
}

export interface ProbeReport {
  id: string;
  kind: string;
  /** Check id this probe's result is recorded under, when it has one. */
  check?: string;
  status: 'ok' | 'failed' | 'skipped';
  duration_ms: number;
  expect?: {matched?: boolean; detail?: string};
  stdout_sha256?: string;
  detail?: string;
}

/**
 * Copy probe results into the report, adding the check id each probe recorded
 * so the console can jump from a probe straight to its check.
 */
export function probeReports(runs: Array<{spec: {check?: string}; result: ProbeResult}>): ProbeReport[] {
  return runs.map(run => ({...run.result, ...(run.spec.check ? {check: run.spec.check} : {})}));
}

export interface EngineReport {
  schema: 1;
  job: string;
  mode: string;
  title: string;
  status: string;
  verdict?: string;
  summary?: string;
  environment: string;
  platform: string;
  started_at: string;
  finished_at: string;
  inputs: Array<{name: string; kind: string; sha256: string; bytes: number}>;
  stories: Array<{id: string; path: string; required_checks: string[]}>;
  fingerprint: {before: FileFingerprint | null; after: FileFingerprint | null};
  probes: ProbeReport[];
  checks: EngineJobState['checks'];
  findings: EngineJobState['findings'];
  hotswap: {plan: string; restored: boolean; steps: number} | null;
}

const MAX_FILES = 200;
const MAX_DEPTH = 4;
const MAX_FILE_BYTES = 256 << 20;

// The only paths a hotswap plan may replace today. Hashing more would make
// every job read the whole install tree without adding evidence value.
const CANDIDATES = ['Syntropy.exe', 'resources/app.asar', 'resources/bin/win32-x64', 'node/artifacts'];

async function hashFile(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function collect(root: string, target: string, files: Record<string, string>, skipped: string[]): Promise<void> {
  if (Object.keys(files).length >= MAX_FILES) return;
  const info = await stat(target).catch(() => undefined);
  if (!info) return;
  if (info.isFile()) {
    if (info.size > MAX_FILE_BYTES) { skipped.push(relative(root, target) + ': too large'); return; }
    files[relative(root, target).split(sep).join('/')] = await hashFile(target);
    return;
  }
  if (!info.isDirectory()) return;
  const depth = relative(root, target).split(sep).filter(Boolean).length;
  if (depth >= MAX_DEPTH) { skipped.push(relative(root, target) + ': depth limit'); return; }
  const entries = await readdir(target, {withFileTypes: true}).catch(() => []);
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (Object.keys(files).length >= MAX_FILES) { skipped.push('file limit reached'); return; }
    await collect(root, join(target, entry.name), files, skipped);
  }
}

function versionOf(manifest: unknown): string | undefined {
  if (!manifest || typeof manifest !== 'object') return undefined;
  for (const key of ['version', 'app_version', 'appVersion', 'product_version']) {
    const value = (manifest as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Hash the parts of an install tree a hotswap can change. `extra` lists the
 * relative targets the plan will touch, so a plugin-only swap still shows up
 * as an install change instead of an empty diff. Returns null without a root.
 */
export async function fingerprintInstallRoot(root: string | undefined, extra: string[] = []): Promise<FileFingerprint | null> {
  if (!root) return null;
  const files: Record<string, string> = {};
  const skipped: string[] = [];
  const candidates = [...CANDIDATES];
  for (const path of extra) {
    const relativePath = relative(root, isAbsolute(path) ? path : join(root, path)).split(sep).join('/');
    if (!relativePath || relativePath.startsWith('../') || relativePath === '..') continue;
    if (!candidates.includes(relativePath)) candidates.push(relativePath);
  }
  for (const candidate of candidates) await collect(root, join(root, candidate), files, skipped);
  let version: string | undefined;
  try {
    version = versionOf(JSON.parse(await readFile(join(root, 'resources', 'release-manifest.json'), 'utf8')));
  } catch { /* older installs have no manifest */ }
  const fingerprint: FileFingerprint = {root, files: Object.fromEntries(Object.entries(files).sort())};
  if (version) fingerprint.version = version;
  if (skipped.length) fingerprint.skipped = skipped.slice(0, 20);
  return fingerprint;
}

/** True when the after-state differs from the before-state in at least one file. */
export function fingerprintChanged(before: FileFingerprint | null, after: FileFingerprint | null): boolean {
  if (!before || !after) return false;
  const keys = new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  for (const key of keys) if (before.files[key] !== after.files[key]) return true;
  return before.version !== after.version;
}

export async function writeJobReport(
  jobRoot: string,
  job: EngineJobState,
  options: {fingerprintBefore: FileFingerprint | null; fingerprintAfter: FileFingerprint | null; probes?: ProbeReport[]},
): Promise<{path: string; report: EngineReport}> {
  const report: EngineReport = {
    schema: 1,
    job: job.id, mode: job.mode, title: job.title, status: job.status,
    ...(job.verdict ? {verdict: job.verdict} : {}),
    ...(job.summary ? {summary: job.summary} : {}),
    environment: job.environment, platform: job.platform,
    started_at: job.startedAt, finished_at: job.finishedAt ?? new Date().toISOString(),
    inputs: job.inputs.map(input => ({name: input.name, kind: input.kind, sha256: input.sha256, bytes: input.bytes})),
    stories: job.stories.map(story => ({id: story.id, path: story.path, required_checks: story.required_checks})),
    fingerprint: {before: options.fingerprintBefore, after: options.fingerprintAfter},
    probes: options.probes ?? [],
    checks: job.checks,
    findings: job.findings,
    hotswap: job.hotswap ? {plan: job.hotswap.plan, restored: job.hotswap.restored === true, steps: job.hotswap.steps.length} : null,
  };
  await mkdir(jobRoot, {recursive: true});
  const path = join(jobRoot, 'report.json');
  await writeFile(path, JSON.stringify(report, null, 2));
  return {path, report};
}
