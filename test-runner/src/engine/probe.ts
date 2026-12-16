import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, resolve, sep } from 'node:path';
import type { EngineProbeSpec, ProbeExpect } from './contract.js';

/**
 * A deterministic step the engine executes itself. The result is a fact: the
 * engine records what happened and whether the declared expectation held; it
 * never asks a model to interpret the output.
 */
export interface ProbeResult {
  id: string;
  kind: string;
  title?: string;
  run_when: string;
  status: 'ok' | 'failed' | 'skipped';
  duration_ms: number;
  exit_code?: number;
  http_status?: number;
  stdout?: string;
  stderr?: string;
  output_sha256?: string;
  expect?: { matched: boolean; detail: string };
  error?: string;
}

export interface ProbeContext {
  workspace: string;
  jobRoot: string;
  installRoot?: string;
  timeoutMs?: number;
  log?: (message: string) => void;
  /** Registers shell probe children with the job ledger. */
  onProcess?: (pid: number, command: string) => void;
}

const OUTPUT_LIMIT = 64 * 1024;
const CAPTURE_LIMIT = 1 << 20;

/**
 * Probes are authored once and run on machines with different install paths,
 * so paths may reference the runtime roots instead of hard-coding them.
 */
export function expandProbeValue(value: string, ctx: Pick<ProbeContext, 'workspace' | 'jobRoot' | 'installRoot'>): string {
  return value
    .replace(/\$\{WORKSPACE\}/g, ctx.workspace)
    .replace(/\$\{JOB_ROOT\}/g, ctx.jobRoot)
    .replace(/\$\{INSTALL_ROOT\}/g, ctx.installRoot ?? '');
}

function clip(value: string): string {
  return value.length > OUTPUT_LIMIT ? value.slice(0, OUTPUT_LIMIT) + '\n[truncated]' : value;
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

function inside(root: string, candidate: string): boolean {
  const base = resolve(root);
  const full = resolve(candidate);
  return full === base || full.startsWith(base + sep);
}

function resolveJSONPath(value: unknown, path: string): unknown {
  let current = value;
  const normalized = path.replace(/^\$/, '');
  for (const part of normalized.split('.').filter(Boolean)) {
    const match = /^([^[\]]*)((?:\[\d+\])*)$/.exec(part);
    if (!match) return undefined;
    const [, key, indexes] = match;
    if (key) {
      if (current === null || typeof current !== 'object') return undefined;
      current = (current as Record<string, unknown>)[key];
    }
    for (const index of indexes?.match(/\d+/g) ?? []) {
      if (!Array.isArray(current)) return undefined;
      current = current[Number(index)];
    }
  }
  return current;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Apply the probe's exact expectation to the observed output. */
export function evaluateExpect(expect: ProbeExpect | undefined, observed: {
  exit_code?: number; status?: number; text: string; json?: unknown;
}): {matched: boolean; detail: string} | undefined {
  if (!expect) return undefined;
  const checks: Array<[boolean, string]> = [];
  if (expect.exit_code) checks.push([expect.exit_code.includes(observed.exit_code ?? NaN), 'exit_code=' + observed.exit_code]);
  if (expect.status) checks.push([expect.status.includes(observed.status ?? NaN), 'status=' + observed.status]);
  if (expect.exists !== undefined) {
    const exists = observed.json && typeof observed.json === 'object' && 'exists' in observed.json
      ? (observed.json as {exists?: boolean}).exists === true
      : Boolean(observed.json);
    checks.push([exists === expect.exists, 'exists=' + exists]);
  }
  const value = expect.json_path ? resolveJSONPath(observed.json, expect.json_path) : undefined;
  if (expect.equals !== undefined) checks.push([same(value, expect.equals), 'value=' + JSON.stringify(value)]);
  if (expect.matches !== undefined) {
    let ok = false;
    try { ok = new RegExp(expect.matches).test(typeof value === 'string' ? value : observed.text); }
    catch { ok = false; }
    checks.push([ok, 'matches=' + expect.matches]);
  }
  if (expect.contains !== undefined) {
    const haystack = expect.json_path ? JSON.stringify(value) : observed.text;
    checks.push([haystack.includes(expect.contains), 'contains=' + expect.contains]);
  }
  if (expect.at_least !== undefined) {
    const count = typeof value === 'number' ? value : Array.isArray(value) ? value.length : NaN;
    checks.push([count >= expect.at_least, 'count=' + count]);
  }
  const failed = checks.filter(([ok]) => !ok).map(([, detail]) => detail);
  return {matched: failed.length === 0, detail: failed.length ? 'failed: ' + failed.join(', ') : checks.map(([, d]) => d).join(', ')};
}

function run(command: string, args: string[], options: {cwd?: string; env?: Record<string, string>; timeoutMs: number;
  onSpawn?: (pid: number, command: string) => void}):
  Promise<{code: number; stdout: string; stderr: string; timedOut: boolean}> {
  return new Promise(resolvePromise => {
    const child = spawn(command, args, {
      cwd: options.cwd, env: {...process.env, ...(options.env ?? {})}, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], shell: false,
    });
    if (child.pid) options.onSpawn?.(child.pid, command);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', chunk => { if (stdout.length < CAPTURE_LIMIT) stdout += chunk.toString(); });
    child.stderr.on('data', chunk => { if (stderr.length < CAPTURE_LIMIT) stderr += chunk.toString(); });
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore'}).unref();
      else child.kill('SIGKILL');
    }, Math.max(100, options.timeoutMs));
    child.once('error', error => {
      clearTimeout(timer);
      resolvePromise({code: -1, stdout, stderr: stderr + String(error), timedOut});
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolvePromise({code: code ?? -1, stdout, stderr, timedOut});
    });
  });
}

async function windowsFor(title: string | undefined): Promise<unknown> {
  const filter = title ? "$_.MainWindowTitle -like '*" + title.replace(/'/g, "''") + "*'" : '$true';
  const script = 'Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ' + filter +
    ' } | Select-Object Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress';
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {timeoutMs: 20_000});
  if (result.code !== 0) throw new Error('window query failed: ' + result.stderr.slice(0, 300));
  const text = result.stdout.trim();
  const parsed = text ? JSON.parse(text) as unknown : [];
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return {count: list.length, windows: list};
}

async function execute(spec: EngineProbeSpec, ctx: ProbeContext): Promise<Omit<ProbeResult, 'id' | 'kind' | 'title' | 'run_when' | 'duration_ms' | 'expect'>> {
  const timeoutMs = spec.timeout_ms ?? ctx.timeoutMs ?? 30_000;
  switch (spec.kind) {
    case 'shell': {
      const executable = expandProbeValue(spec.shell?.executable ?? '', ctx);
      const args = (spec.shell?.args ?? []).map(arg => expandProbeValue(arg, ctx));
      const env = spec.shell?.env
        ? Object.fromEntries(Object.entries(spec.shell.env).map(([key, value]) => [key, expandProbeValue(value, ctx)]))
        : undefined;
      if (!isAbsolute(executable)) return {status: 'failed', error: 'shell executable must be absolute'};
      const cwd = spec.shell?.cwd ? resolve(ctx.workspace, expandProbeValue(spec.shell.cwd, ctx)) : ctx.workspace;
      if (!inside(ctx.workspace, cwd) && !(ctx.installRoot && inside(ctx.installRoot, cwd))) {
        return {status: 'failed', error: 'shell cwd escapes the workspace'};
      }
      const result = await run(executable, args, {cwd, env, timeoutMs, onSpawn: ctx.onProcess});
      const text = result.stdout + (result.stderr ? '\n' + result.stderr : '');
      return {status: result.timedOut ? 'failed' : 'ok', exit_code: result.code,
        stdout: clip(result.stdout), stderr: clip(result.stderr), output_sha256: sha256(text),
        ...(result.timedOut ? {error: 'timed out after ' + timeoutMs + 'ms'} : {})};
    }
    case 'http': {
      const url = expandProbeValue(spec.http?.url ?? '', ctx);
      const method = (spec.http?.method ?? 'GET').toUpperCase();
      const headers = spec.http?.headers
        ? Object.fromEntries(Object.entries(spec.http.headers).map(([key, value]) => [key, expandProbeValue(value, ctx)]))
        : undefined;
      const requestBody = spec.http?.body === undefined ? undefined : expandProbeValue(spec.http.body, ctx);
      const response = await fetch(url, {method, headers, body: requestBody,
        redirect: 'manual', signal: AbortSignal.timeout(timeoutMs)});
      const text = await response.text();
      const body = text.slice(0, CAPTURE_LIMIT);
      return {status: 'ok', http_status: response.status, stdout: clip(body), output_sha256: sha256(body)};
    }
    case 'fs': {
      const raw = expandProbeValue(spec.fs?.path ?? '', ctx);
      const path = isAbsolute(raw) ? raw : resolve(ctx.workspace, raw);
      const allowed = inside(ctx.workspace, path) || Boolean(ctx.installRoot && inside(ctx.installRoot, path));
      if (!allowed) return {status: 'failed', error: 'fs path escapes the workspace and install root'};
      const info = await stat(path).catch(() => undefined);
      if (!info) return {status: 'ok', stdout: JSON.stringify({exists: false}), output_sha256: sha256('{}')};
      const doc: Record<string, unknown> = {exists: true, bytes: info.size, directory: info.isDirectory()};
      if (info.isFile() && info.size <= 64 << 20) doc.sha256 = sha256(await readFile(path));
      const text = JSON.stringify(doc);
      return {status: 'ok', stdout: text, output_sha256: sha256(text)};
    }
    case 'ui': {
      if (process.platform !== 'win32') return {status: 'skipped', error: 'ui probes require Windows'};
      const doc = await windowsFor(spec.ui?.title);
      const text = JSON.stringify(doc);
      return {status: 'ok', stdout: text, output_sha256: sha256(text)};
    }
    default:
      return {status: 'failed', error: 'unsupported probe kind ' + (spec as {kind: string}).kind};
  }
}

/** Run one probe and attach its expectation verdict. Never throws. */
export async function runProbe(spec: EngineProbeSpec, ctx: ProbeContext): Promise<ProbeResult> {
  const started = Date.now();
  const base = {id: spec.id, kind: spec.kind, ...(spec.title ? {title: spec.title} : {}), run_when: spec.run_when ?? 'on_demand'};
  try {
    const observed = await execute(spec, ctx);
    const text = observed.stdout ?? '';
    let json: unknown;
    try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
    const expect = evaluateExpect(spec.expect, {exit_code: observed.exit_code, status: observed.http_status, text, json});
    const failed = observed.status === 'failed' || (expect ? !expect.matched : false);
    return {...base, ...observed, status: failed ? 'failed' : observed.status,
      ...(expect ? {expect} : {}), duration_ms: Date.now() - started};
  } catch (error) {
    return {...base, status: 'failed', error: error instanceof Error ? error.message : String(error),
      duration_ms: Date.now() - started};
  }
}

/** Run every probe scheduled for one phase, in declaration order. */
export async function runProbes(
  specs: EngineProbeSpec[] | undefined, when: string, ctx: ProbeContext,
): Promise<Array<{spec: EngineProbeSpec; result: ProbeResult}>> {
  const selected = (specs ?? []).filter(spec => (spec.run_when ?? 'on_demand') === when);
  const out: Array<{spec: EngineProbeSpec; result: ProbeResult}> = [];
  for (const spec of selected) {
    ctx.log?.('probe ' + spec.id + ' (' + spec.kind + ')');
    out.push({spec, result: await runProbe(spec, ctx)});
  }
  return out;
}
