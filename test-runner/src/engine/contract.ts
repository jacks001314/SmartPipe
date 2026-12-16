// The engine consumes inputs that SmartPipe's scheduler already acquired. It
// never runs `git clone` and never resolves branches: a job only contains
// immutable blobs with hashes plus the story/hotswap references that point
// inside them.

export type JobMode = 'story' | 'bug' | 'explore' | 'hotswap' | 'gate';
export type CheckStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'SKIPPED';
export type Severity = 'blocker' | 'critical' | 'major' | 'minor' | 'info';

export interface EngineInputSpec {
  name: string;
  kind: 'workspace' | 'artifacts' | 'stories' | 'hotswap' | 'file';
  sha256: string;
  bytes?: number;
  unpack?: 'tar.gz' | 'zip' | 'none';
  target?: string;
}

export interface EngineStorySpec {
  input: string;
  path: string;
  title?: string;
  required_checks?: string[];
}

export interface HotswapSpec {
  input: string;
  path: string;
  restore_policy?: 'always' | 'on_failure' | 'never';
}

export interface EngineAgentSpec {
  command?: string;
  model?: string;
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  args?: string[];
  extra_args?: string[];
  timeout_seconds?: number;
  env?: Record<string, string>;
}

export const PROBE_KINDS = ['shell', 'http', 'fs', 'ui'] as const;
export const PROBE_RUN_WHEN = ['before_agent', 'on_demand', 'after_agent'] as const;
export type ProbeKind = (typeof PROBE_KINDS)[number];
export type ProbeRunWhen = (typeof PROBE_RUN_WHEN)[number];

/**
 * What a probe asserts. Every field is an exact condition: the engine never
 * scores a probe, it only reports whether the expectation held.
 */
export interface ProbeExpect {
  exit_code?: number[];
  status?: number[];
  json_path?: string;
  equals?: unknown;
  matches?: string;
  contains?: string;
  at_least?: number;
  exists?: boolean;
}

/** One deterministic step the engine runs itself, before or beside the agent. */
export interface EngineProbeSpec {
  id: string;
  title?: string;
  kind: ProbeKind;
  run_when?: ProbeRunWhen;
  timeout_ms?: number;
  /** A failing probe with required=false is recorded but does not block the job. */
  required?: boolean;
  /** Check id (test method) this probe's result is recorded under. */
  check?: string;
  expect?: ProbeExpect;
  shell?: { executable: string; args?: string[]; cwd?: string; env?: Record<string, string> };
  http?: { url: string; method?: string; headers?: Record<string, string>; body?: string };
  fs?: { path: string };
  ui?: { title?: string; full_screen?: boolean };
}

export interface EngineGateBaselineSpec {
  input: string;
  path: string;
}

export interface EngineGateNegativeSpec {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** Body template; `${METHOD}` is replaced with the method name. */
  body?: string;
  expect?: ProbeExpect;
  timeout_ms?: number;
  max_methods?: number;
}

/**
 * `mode: gate` compares a baseline contract with the current build and can
 * probe the live endpoint's error contract. It never starts the agent.
 */
export interface EngineGateSpec {
  baseline: EngineGateBaselineSpec;
  /** Probe id whose stdout is the current manifest. */
  current_probe?: string;
  /** Or a manifest file inside another input. */
  current?: EngineGateBaselineSpec;
  negative?: EngineGateNegativeSpec;
  fail_on_removed?: boolean;
  fail_on_changed?: boolean;
}

/** One story trigger and the check id (test method) that validates it. */
export interface StoryEventSpec {
  id: string;
  title: string;
  trigger?: string;
  trigger_kind?: 'ui' | 'shell' | 'http' | 'manual';
  method: string;
  expected?: string;
  /** Links the event to an engine probe that decides the method's result. */
  probe_id?: string;
}

export interface EngineSpec {
  inputs?: EngineInputSpec[];
  stories?: EngineStorySpec[];
  hotswap?: HotswapSpec;
  agent?: EngineAgentSpec;
  probes?: EngineProbeSpec[];
  gate?: EngineGateSpec;
  /** Bug runs must prove the defect with a failing probe before the agent starts. */
  repro?: EngineReproSpec;
  env?: Record<string, string>;
  workdir?: string;
}

export interface EngineReproSpec {
  probe_id: string;
}

export interface SessionSpec {
  project_id: string;
  title: string;
  kind?: string;
  mode?: JobMode;
  environment: string;
  platform: string;
  story_ref?: string;
  story?: string;
  inputs?: Record<string, string>;
  required_checks?: string[];
  events?: StoryEventSpec[];
  timeout_seconds: number;
  work_dir?: string;
  engine?: EngineSpec;
}

export interface SessionCheck {
  id: string;
  status: CheckStatus;
  evidence?: string;
  note?: string;
  updated_at?: string;
}

export interface Finding {
  id: string;
  severity: Severity;
  status?: 'open' | 'observed' | 'fixed' | 'wontfix';
  title: string;
  detail?: string;
  repro?: string;
  expected?: string;
  actual?: string;
  evidence?: string[];
  check_ref?: string;
}

export interface StoryDocument {
  id: string;
  input: string;
  path: string;
  title: string;
  required_checks: string[];
  events: StoryEventSpec[];
  body: string;
}

export const MODES: JobMode[] = ['story', 'bug', 'explore', 'hotswap', 'gate'];
export const TRIGGER_KINDS = ['ui', 'shell', 'http', 'manual'];
const INPUT_KINDS = ['workspace', 'artifacts', 'stories', 'hotswap', 'file'];
const UNPACK = ['tar.gz', 'zip', 'none'];
const SANDBOX = ['read-only', 'workspace-write', 'danger-full-access'];

export function isSafeRelative(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(trimmed)) return false;
  if (trimmed.includes('//') || trimmed.includes('\\\\')) return false;
  return trimmed.split(/[\\/]/).every(part => part && part !== '.' && part !== '..');
}

export function validCheckID(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value);
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || value.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(value) ||
    /^\$\{(WORKSPACE|JOB_ROOT|INSTALL_ROOT)\}[\\/]/i.test(value);
}

/** Relative to the workspace, or an absolute/placeholder path the runner re-checks at runtime. */
function isProbeFSPath(value: string): boolean {
  return isSafeRelative(value) || isAbsolutePath(value);
}

/** Validate the story event contract the console authored. */
export function validateStoryEvents(events: StoryEventSpec[] | undefined): string[] {
  if (!events?.length) return [];
  const errors: string[] = [];
  if (events.length > 64) errors.push('too many story events');
  const ids = new Set<string>();
  const methods = new Set<string>();
  for (const event of events) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(event.id ?? '')) errors.push('invalid event id ' + event.id);
    if (ids.has(event.id)) errors.push('duplicate event id ' + event.id);
    ids.add(event.id);
    if (!event.title?.trim() || event.title.length > 200) errors.push('invalid event title ' + event.id);
    if (!validCheckID(event.method)) errors.push('invalid event method ' + event.method);
    if (methods.has(event.method)) errors.push('duplicate event method ' + event.method);
    methods.add(event.method);
    if (event.trigger_kind && !TRIGGER_KINDS.includes(event.trigger_kind)) errors.push('invalid trigger_kind for ' + event.id);
    if ((event.trigger ?? '').length > 4000 || (event.expected ?? '').length > 4000) errors.push('event text too long for ' + event.id);
    if (event.probe_id !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(event.probe_id)) {
      errors.push('invalid probe_id for ' + event.id);
    }
  }
  return errors;
}

/** Validate the engine half of a session defensively. The server already did this. */
export function validateEngineSpec(spec: EngineSpec | undefined): string[] {
  if (!spec) return [];
  const errors: string[] = [];
  const inputs = spec.inputs ?? [];
  if (inputs.length > 16) errors.push('too many engine inputs');
  const names = new Set<string>();
  for (const input of inputs) {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(input.name)) errors.push('invalid input name ' + input.name);
    if (names.has(input.name)) errors.push('duplicate input ' + input.name);
    names.add(input.name);
    if (!INPUT_KINDS.includes(input.kind)) errors.push('invalid input kind ' + input.kind);
    if (!/^[a-f0-9]{64}$/i.test(input.sha256)) errors.push('invalid sha256 for ' + input.name);
    if (input.unpack && !UNPACK.includes(input.unpack)) errors.push('invalid unpack for ' + input.name);
    if (input.target && !isSafeRelative(input.target)) errors.push('invalid target for ' + input.name);
    if (input.bytes !== undefined && (!Number.isSafeInteger(input.bytes) || input.bytes < 0)) errors.push('invalid size for ' + input.name);
  }
  for (const story of spec.stories ?? []) {
    if (!names.has(story.input)) errors.push('story references unknown input ' + story.input);
    if (!isSafeRelative(story.path)) errors.push('invalid story path ' + story.path);
    for (const check of story.required_checks ?? []) if (!validCheckID(check)) errors.push('invalid story check ' + check);
  }
  if (spec.hotswap) {
    if (!names.has(spec.hotswap.input)) errors.push('hotswap references unknown input');
    if (!isSafeRelative(spec.hotswap.path)) errors.push('invalid hotswap path');
    if (spec.hotswap.restore_policy && !['always', 'on_failure', 'never'].includes(spec.hotswap.restore_policy)) {
      errors.push('invalid restore policy');
    }
  }
  if (spec.agent?.sandbox && !SANDBOX.includes(spec.agent.sandbox)) errors.push('invalid agent sandbox');
  const probes = spec.probes ?? [];
  if (probes.length > 32) errors.push('too many probes');
  const probeIDs = new Set<string>();
  for (const probe of probes) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(probe.id ?? '')) errors.push('invalid probe id ' + probe.id);
    if (probeIDs.has(probe.id)) errors.push('duplicate probe id ' + probe.id);
    probeIDs.add(probe.id);
    if (!PROBE_KINDS.includes(probe.kind)) errors.push('invalid probe kind for ' + probe.id);
    if (probe.run_when && !PROBE_RUN_WHEN.includes(probe.run_when)) errors.push('invalid run_when for ' + probe.id);
    if (probe.timeout_ms !== undefined &&
      (!Number.isSafeInteger(probe.timeout_ms) || probe.timeout_ms < 100 || probe.timeout_ms > 600_000)) {
      errors.push('invalid timeout_ms for ' + probe.id);
    }
    if (probe.check && !validCheckID(probe.check)) errors.push('invalid probe check ' + probe.check);
    if (probe.kind === 'shell' && !isAbsolutePath(probe.shell?.executable ?? '')) {
      errors.push('probe shell executable must be absolute: ' + probe.id);
    }
    if (probe.kind === 'http' && !/^https?:\/\//i.test(probe.http?.url ?? '')) {
      errors.push('probe http url must be http(s): ' + probe.id);
    }
    if (probe.kind === 'fs' && !isProbeFSPath(probe.fs?.path ?? '')) {
      errors.push('probe fs path must be relative to the workspace or an allowed root: ' + probe.id);
    }
    if (probe.expect && !Object.keys(probe.expect).length) errors.push('probe expect must not be empty: ' + probe.id);
  }
  const gate = spec.gate;
  if (spec.repro) {
    const repro = probes.find(probe => probe.id === spec.repro?.probe_id);
    if (!repro) errors.push('repro probe is not declared: ' + spec.repro.probe_id);
    else {
      if ((repro.run_when ?? 'on_demand') !== 'before_agent') errors.push('repro probe must run before the agent');
      if (repro.check) errors.push('repro probe must not record a check');
    }
  }
  if (gate) {
    if (!names.has(gate.baseline.input)) errors.push('gate baseline references unknown input');
    if (!isSafeRelative(gate.baseline.path)) errors.push('invalid gate baseline path');
    if (!gate.current_probe && !gate.current) errors.push('gate needs current_probe or a current manifest');
    if (gate.current_probe && gate.current) errors.push('gate accepts either current_probe or current');
    if (gate.current_probe && !probeIDs.has(gate.current_probe)) {
      errors.push('gate current_probe is not declared: ' + gate.current_probe);
    }
    if (gate.current) {
      if (!names.has(gate.current.input)) errors.push('gate current references unknown input');
      if (!isSafeRelative(gate.current.path)) errors.push('invalid gate current path');
    }
    const negative = gate.negative;
    if (negative) {
      if (!/^https?:\/\//i.test(negative.url ?? '')) errors.push('gate negative url must be http(s)');
      if (negative.timeout_ms !== undefined &&
        (!Number.isSafeInteger(negative.timeout_ms) || negative.timeout_ms < 100 || negative.timeout_ms > 600_000)) {
        errors.push('invalid gate negative timeout_ms');
      }
      if (negative.max_methods !== undefined &&
        (!Number.isSafeInteger(negative.max_methods) || negative.max_methods < 1 || negative.max_methods > 500)) {
        errors.push('invalid gate max_methods');
      }
      if (negative.expect && !Object.keys(negative.expect).length) errors.push('gate negative expect must not be empty');
    }
  }
  return errors;
}

export function validateFinding(finding: Finding): string[] {
  const errors: string[] = [];
  if (!validCheckID(finding.id)) errors.push('invalid finding id');
  if (!['blocker', 'critical', 'major', 'minor', 'info'].includes(finding.severity)) errors.push('invalid severity');
  if (finding.status && !['open', 'observed', 'fixed', 'wontfix'].includes(finding.status)) errors.push('invalid status');
  if (!finding.title?.trim() || finding.title.length > 200) errors.push('title is required and limited to 200 chars');
  for (const ref of finding.evidence ?? []) {
    if (!/^sha256:[a-f0-9]{64}$/.test(ref)) errors.push('evidence must be sha256 references');
  }
  if ((finding.evidence ?? []).length > 16) errors.push('too many evidence references');
  if (finding.check_ref && !validCheckID(finding.check_ref)) errors.push('invalid check_ref');
  return errors;
}

export function jobModeOf(spec: SessionSpec): JobMode {
  const mode = spec.mode ?? spec.kind ?? 'story';
  return (MODES as string[]).includes(mode) ? mode as JobMode : 'story';
}
