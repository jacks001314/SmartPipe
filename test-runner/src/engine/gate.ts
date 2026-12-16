import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type {
  EngineGateNegativeSpec,
  EngineGateSpec,
  EngineProbeSpec,
  Finding,
  ProbeExpect,
  SessionCheck,
  SessionSpec,
} from './contract.js';
import { evaluateExpect, expandProbeValue, runProbe, type ProbeContext, type ProbeResult } from './probe.js';

/**
 * The gate mode answers one question without a model: did the contract between
 * two builds change? A baseline manifest is compared with the current one, and
 * malformed calls are sent to the live endpoint to record its error contract.
 */
export interface GateMethod {
  method: string;
  signature: string;
}

export interface GateChange {
  method: string;
  before: string;
  after: string;
}

export interface GateDiff {
  baseline: number;
  current: number;
  unchanged: number;
  added: string[];
  removed: string[];
  changed: GateChange[];
}

export interface GateNegativeResult {
  method: string;
  status?: number;
  matched?: boolean;
  detail?: string;
  error?: string;
}

export interface GateDocument extends GateDiff {
  schema: 1;
  baseline_source: string;
  current_source: string;
  /**
   * The current manifest, so a passing release can become the next baseline
   * without re-running the product. Kept in the report; promote tooling reads it.
   */
  current_methods: GateMethod[];
  negative?: GateNegativeResult[];
  started_at: string;
  finished_at: string;
}

const MAX_METHODS = 5_000;

function methodName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim();
  if (!name || name.length > 200 || /\s/.test(name)) return undefined;
  return name;
}

/**
 * A signature must be stable across builds. Chunk file names and timestamps
 * are build noise, so only the declared shape counts: an explicit signature,
 * then kind and parameter names.
 */
function signatureOf(descriptor: unknown): string {
  if (!descriptor || typeof descriptor !== 'object') return '';
  const doc = descriptor as Record<string, unknown>;
  if (typeof doc.signature === 'string' && doc.signature.trim()) return doc.signature.trim().slice(0, 500);
  const parts: string[] = [];
  if (typeof doc.kind === 'string') parts.push(doc.kind);
  if (Array.isArray(doc.params)) {
    parts.push(doc.params.map(param => typeof param === 'string' ? param.trim() : JSON.stringify(param)).join(','));
  } else if (doc.params && typeof doc.params === 'object') {
    parts.push(Object.keys(doc.params as Record<string, unknown>).sort().join(','));
  }
  return parts.join('|');
}

function collect(target: Map<string, GateMethod>, name: unknown, descriptor?: unknown): void {
  const method = methodName(name);
  if (!method || target.has(method) || target.size >= MAX_METHODS) return;
  target.set(method, {method, signature: signatureOf(descriptor)});
}

/**
 * Accept the manifest shapes we already produce: a name array, `{methods}`,
 * `{groups}`, `{routes}`, or a plain method→descriptor map.
 */
export function parseMethodManifest(value: unknown): Map<string, GateMethod> {
  const out = new Map<string, GateMethod>();
  const addList = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === 'string') collect(out, item);
      else if (item && typeof item === 'object') {
        const doc = item as Record<string, unknown>;
        collect(out, doc.method ?? doc.name ?? doc.id, doc);
      }
    }
  };
  const addMap = (map: unknown) => {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return;
    for (const [name, descriptor] of Object.entries(map as Record<string, unknown>)) collect(out, name, descriptor);
  };
  if (Array.isArray(value)) addList(value);
  else if (value && typeof value === 'object') {
    const doc = value as Record<string, unknown>;
    if (Array.isArray(doc.methods)) addList(doc.methods);
    else if (doc.methods && typeof doc.methods === 'object') addMap(doc.methods);
    else if (doc.groups && typeof doc.groups === 'object') {
      for (const group of Object.values(doc.groups as Record<string, unknown>)) {
        if (Array.isArray(group)) addList(group);
        else addMap(group);
      }
    } else if (Array.isArray(doc.routes)) addList(doc.routes);
    else addMap(doc);
  }
  return out;
}

export function diffMethodManifests(baseline: Map<string, GateMethod>, current: Map<string, GateMethod>): GateDiff {
  const added = [...current.keys()].filter(name => !baseline.has(name)).sort();
  const removed = [...baseline.keys()].filter(name => !current.has(name)).sort();
  const changed: GateChange[] = [];
  let unchanged = 0;
  for (const [name, before] of baseline) {
    const after = current.get(name);
    if (!after) continue;
    if (before.signature && after.signature && before.signature !== after.signature) {
      changed.push({method: name, before: before.signature, after: after.signature});
    } else {
      unchanged += 1;
    }
  }
  changed.sort((a, b) => a.method.localeCompare(b.method));
  return {baseline: baseline.size, current: current.size, unchanged, added, removed, changed};
}

function fillBody(template: string, method: string): string {
  return template.split('${METHOD_JSON}').join(JSON.stringify(method)).split('${METHOD}').join(method);
}

/**
 * Send every method a deliberately malformed call. When the caller declares an
 * expectation the result is judged exactly; otherwise the status is recorded as
 * part of the error contract without inventing a pass/fail rule.
 */
export async function runNegativeCalls(
  methods: string[],
  spec: EngineGateNegativeSpec,
  ctx: Pick<ProbeContext, 'workspace' | 'jobRoot' | 'installRoot'>,
): Promise<GateNegativeResult[]> {
  const limit = Math.max(1, Math.min(spec.max_methods ?? 50, methods.length, 500));
  const timeoutMs = spec.timeout_ms ?? 10_000;
  const headers = spec.headers
    ? Object.fromEntries(Object.entries(spec.headers).map(([key, value]) => [key, expandProbeValue(value, ctx)]))
    : undefined;
  const out: GateNegativeResult[] = [];
  for (const method of methods.slice(0, limit)) {
    const url = expandProbeValue(spec.url, ctx);
    const body = spec.body === undefined ? undefined : fillBody(expandProbeValue(spec.body, ctx), method);
    try {
      const response = await fetch(url, {
        method: (spec.method ?? 'POST').toUpperCase(), headers, body,
        redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let json: unknown;
      try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
      const expect: ProbeExpect | undefined = spec.expect;
      const verdict = evaluateExpect(expect, {status: response.status, text, json});
      out.push({method, status: response.status, ...(verdict ? {matched: verdict.matched, detail: verdict.detail} : {})});
    } catch (error) {
      out.push({method, error: error instanceof Error ? error.message : String(error)});
    }
  }
  return out;
}

/** Load a manifest from a materialised input directory. */
export async function readMethodManifest(root: string, path: string): Promise<unknown> {
  const full = resolve(root, path);
  const base = resolve(root) + sep;
  if (full !== resolve(root) && !full.startsWith(base)) throw new Error('manifest path escapes its input');
  return JSON.parse(await readFile(full, 'utf8')) as unknown;
}

/** The small slice of JobRegistry the gate needs; keeps the run testable. */
export interface GateRegistry {
  addEvidence(jobID: string, filename: string, mimeType: string, bytes: Buffer): Promise<string>;
  check(jobID: string, check: SessionCheck): Promise<unknown>;
  finding(jobID: string, finding: Finding): Promise<unknown>;
}

export interface GateRunInput {
  jobID: string;
  jobRoot: string;
  spec: SessionSpec;
  gate: EngineGateSpec;
  inputs: Map<string, {root: string}>;
  ctx: ProbeContext;
  probeRuns: Array<{spec: EngineProbeSpec; result: ProbeResult}>;
  registry: GateRegistry;
  recordProbes?: (runs: Array<{spec: EngineProbeSpec; result: ProbeResult}>) => Promise<void>;
}

/**
 * Compare the baseline contract with the current build, optionally probe the
 * live error contract, and turn every difference into a check and a finding.
 * No model is involved, so a removed method can never be explained away.
 */
export async function runGate(params: GateRunInput): Promise<{verdict: 'PASS' | 'FAIL' | 'BLOCKED'; summary: string}> {
  const {jobID, jobRoot, spec, gate, inputs, ctx, probeRuns, registry, recordProbes} = params;
  const startedAt = new Date().toISOString();
  const baselineInput = inputs.get(gate.baseline.input);
  if (!baselineInput) throw new Error('gate baseline input was not materialised');
  const baseline = parseMethodManifest(await readMethodManifest(baselineInput.root, gate.baseline.path));
  if (!baseline.size) throw new Error('gate baseline manifest has no methods');

  let currentSource = '';
  let current: Map<string, GateMethod>;
  if (gate.current_probe) {
    const probeSpec = (spec.engine?.probes ?? []).find(probe => probe.id === gate.current_probe);
    if (!probeSpec) throw new Error('gate current probe is not declared: ' + gate.current_probe);
    const result = await runProbe(probeSpec, ctx);
    probeRuns.push({spec: probeSpec, result});
    await recordProbes?.([{spec: probeSpec, result}]);
    if (result.status !== 'ok') {
      await registry.check(jobID, {
        id: 'gate_baseline', status: 'PASS',
        evidence: await registry.addEvidence(jobID, 'gate-baseline.json', 'application/json', Buffer.from(JSON.stringify({
          baseline_source: gate.baseline.input + ':' + gate.baseline.path,
          methods: [...baseline.keys()].sort(),
        }, null, 2))),
        note: baseline.size + ' baseline methods',
      });
      return {
        verdict: 'BLOCKED',
        summary: 'gate current probe failed: ' + gate.current_probe + (result.error ? ' (' + result.error + ')' : ''),
      };
    }
    currentSource = 'probe:' + gate.current_probe;
    try {
      current = parseMethodManifest(JSON.parse(result.stdout ?? ''));
    } catch (error) {
      return {
        verdict: 'BLOCKED',
        summary: 'gate current probe did not return a manifest: ' + (error instanceof Error ? error.message : String(error)),
      };
    }
  } else {
    const input = inputs.get(gate.current!.input);
    if (!input) throw new Error('gate current input was not materialised');
    currentSource = gate.current!.input + ':' + gate.current!.path;
    current = parseMethodManifest(await readMethodManifest(input.root, gate.current!.path));
  }
  if (!current.size) return {verdict: 'BLOCKED', summary: 'gate current manifest has no methods'};

  const diff = diffMethodManifests(baseline, current);
  const negative = gate.negative?.url ? await runNegativeCalls([...current.keys()].sort(), gate.negative, ctx) : undefined;
  const failedNegative = (negative ?? []).filter(item => item.matched === false);
  const doc = {
    schema: 1 as const, ...diff, baseline_source: gate.baseline.input + ':' + gate.baseline.path,
    current_source: currentSource,
    current_methods: [...current.values()].sort((a, b) => a.method.localeCompare(b.method)),
    ...(negative ? {negative} : {}),
    started_at: startedAt, finished_at: new Date().toISOString(),
  };
  const payload = JSON.stringify(doc, null, 2);
  // A stable path for the API in addition to the content-addressed evidence.
  await writeFile(join(jobRoot, 'gate.json'), payload);
  const evidence = await registry.addEvidence(jobID, 'gate.json', 'application/json', Buffer.from(payload));

  const removedFail = diff.removed.length > 0 && gate.fail_on_removed !== false;
  const changedFail = diff.changed.length > 0 && gate.fail_on_changed !== false;
  await registry.check(jobID, {
    id: 'gate_baseline', status: 'PASS', evidence,
    note: baseline.size + ' baseline methods; current ' + current.size,
  });
  await registry.check(jobID, {
    id: 'gate_removed', status: removedFail ? 'FAIL' : 'PASS', evidence,
    note: diff.removed.length ? 'removed: ' + diff.removed.slice(0, 40).join(', ') : 'no methods removed',
  });
  await registry.check(jobID, {
    id: 'gate_changed', status: changedFail ? 'FAIL' : 'PASS', evidence,
    note: diff.changed.length
      ? 'changed: ' + diff.changed.slice(0, 40).map(item => item.method + ' ' + item.before + ' -> ' + item.after).join('; ')
      : 'no signatures changed',
  });
  await registry.check(jobID, {
    id: 'gate_added', status: 'PASS', evidence,
    note: diff.added.length ? 'added: ' + diff.added.slice(0, 40).join(', ') : 'no methods added',
  });
  if (negative) {
    await registry.check(jobID, {
      id: 'gate_negative', status: failedNegative.length ? 'FAIL' : 'PASS', evidence,
      note: negative.length + ' calls; ' + failedNegative.length + ' did not match the declared error contract',
    });
  }

  const used = new Set<string>();
  const findingID = (prefix: string, method: string): string => {
    const base = (prefix + method.replace(/[^A-Za-z0-9_.-]/g, '-')).slice(0, 76);
    let id = base;
    for (let n = 2; used.has(id); n += 1) id = base + '-' + n;
    used.add(id);
    return id;
  };
  for (const method of diff.removed.slice(0, 20)) {
    await registry.finding(jobID, {
      id: findingID('gate-removed-', method), severity: 'blocker',
      title: ('契约方法被移除：' + method).slice(0, 200), actual: 'baseline 中存在，当前构建缺失',
      check_ref: 'gate_removed', evidence: [evidence],
    });
  }
  for (const change of diff.changed.slice(0, 20)) {
    await registry.finding(jobID, {
      id: findingID('gate-changed-', change.method), severity: 'major',
      title: ('契约签名变化：' + change.method).slice(0, 200), expected: change.before, actual: change.after,
      check_ref: 'gate_changed', evidence: [evidence],
    });
  }
  for (const item of failedNegative.slice(0, 10)) {
    await registry.finding(jobID, {
      id: findingID('gate-negative-', item.method), severity: 'major',
      title: ('负向请求未按契约失败：' + item.method).slice(0, 200), actual: item.detail ?? ('status=' + item.status),
      check_ref: 'gate_negative', evidence: [evidence],
    });
  }

  const failed = removedFail || changedFail || failedNegative.length > 0;
  const summary = 'gate +' + diff.added.length + ' -' + diff.removed.length + ' ~' + diff.changed.length +
    ' (baseline ' + baseline.size + ', current ' + current.size + ')' +
    (negative ? ', negative calls ' + negative.length : '');
  return {verdict: failed ? 'FAIL' : 'PASS', summary};
}
