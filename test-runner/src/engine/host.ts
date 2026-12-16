import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DesktopLease } from '../session.js';
import { SessionMachineClient, type SessionLease } from '../session-client.js';
import { runAgent } from './agent.js';
import { jobModeOf, validateStoryEvents, type EngineGateSpec, type EngineProbeSpec, type Finding, type SessionCheck, type SessionSpec } from './contract.js';
import { HotswapExecutor, parseHotswapPlan, type HotswapPlan } from './hotswap.js';
import { materializeInputs, resolveInside, type MaterializedInput } from './inputs.js';
import { JobRegistry, type EngineJobState, type JobEvent } from './job-state.js';
import { fingerprintChanged, fingerprintInstallRoot, probeReports, writeJobReport, type FileFingerprint } from './report.js';
import { runProbe, runProbes, type ProbeContext, type ProbeResult } from './probe.js';
import { runGate } from './gate.js';
import { captureScreenshot } from './screenshot.js';
import { startEngineServer, type EngineServerHandle } from './server.js';
import { ProcessLedger } from './process-ledger.js';
import { loadStories, requiredChecks, storyCheckWarnings } from './stories.js';

export interface EngineHostConfig {
  apiURL: string;
  machineID: string;
  stateRoot: string;
  workingDirectory: string;
  environments?: string[];
  allowedRoots?: string[];
  screenshotScript?: string;
  screenshotTitle?: string;
  screenshotCDPPort?: number;
  screenshotCDPURLMatch?: string;
  screenshotCDPProcess?: string;
  codexCommand?: string;
  enginePort?: number;
  /** Runner slot leased by this process; 0 is the legacy desktop owner. */
  slot?: number;
  maxJobSeconds?: number;
  log?: (message: string) => void;
}

const here = fileURLToPath(new URL('.', import.meta.url));

function defaultScreenshotScript(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  return resolve(here, '../../../scenarios/windows/capture-window.ps1');
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolvePromise(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

// Evidence collected through the engine API lives in the job directory, but the
// console and the verdict check read it from SmartPipe. Upload every referenced
// blob before its check or finding, and skip the ones already accepted.
export async function uploadJobEvidence(
  client: {evidence(sessionID: string, generation: number,
    evidence: {sha256: string; mime_type: string; payload: string}): Promise<string>},
  jobID: string, generation: number, job: EngineJobState, sent: Set<string>,
): Promise<void> {
  for (const [sha256, record] of Object.entries(job.evidence)) {
    if (sent.has(sha256)) continue;
    const bytes = await readFile(record.path);
    if (bytes.length > 8 << 20) {
      // The backend caps evidence at 8 MiB; the transcript is uploaded through
      // collectFinalEvidence and anything larger is reported, not silently lost.
      sent.add(sha256);
      continue;
    }
    await client.evidence(jobID, generation, {sha256, mime_type: record.mimeType, payload: bytes.toString('base64')});
    sent.add(sha256);
  }
}

/**
 * What the engine has already pushed for one job. Checks and findings are
 * keyed by id and compared by content: JobRegistry.check() upserts, so a
 * replaced record keeps its array slot and a length-based cursor would never
 * send it again. Event progress stays a sequence number.
 */
/**
 * A required probe that failed is a hard fact: the job may never be reported
 * as PASS. Optional probes (required === false) are recorded only.
 */
export function blockingProbeFailure(
  runs: Array<{spec: EngineProbeSpec; result: ProbeResult}>,
): {spec: EngineProbeSpec; result: ProbeResult} | undefined {
  return runs.find(({spec, result}) => spec.required !== false && result.status === 'failed');
}

export type ReproState = 'none' | 'missing' | 'reproduced' | 'not_reproduced';

/**
 * A bug run is only meaningful when the defect shows up first. The repro probe
 * is expected to fail; a passing probe means the bug is already gone (or was
 * never real), which blocks the run instead of letting the agent "fix" nothing.
 */
export function reproOutcome(
  spec: SessionSpec,
  runs: Array<{spec: EngineProbeSpec; result: ProbeResult}>,
): {state: ReproState; probe?: ProbeResult} {
  const repro = spec.engine?.repro;
  if (!repro) return {state: 'none'};
  const run = runs.find(item => item.spec.id === repro.probe_id);
  if (!run) return {state: 'missing'};
  return {state: run.result.status === 'failed' ? 'reproduced' : 'not_reproduced', probe: run.result};
}

export interface SyncCursor {
  checks: Map<string, string>;
  findings: Map<string, string>;
  events: number;
}

export function newSyncCursor(): SyncCursor {
  return {checks: new Map(), findings: new Map(), events: 0};
}

export function syncFingerprint(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Pick the records that still have to reach SmartPipe. Pure so the upsert
 * behaviour can be tested without a lease or a network client.
 */
export function nextSyncBatch(job: EngineJobState, cursor: SyncCursor):
  {checks: SessionCheck[]; findings: Finding[]; events: JobEvent[]} {
  const checks = job.checks.filter(check => cursor.checks.get(check.id) !== syncFingerprint(check));
  const findings = job.findings.filter(finding => cursor.findings.get(finding.id) !== syncFingerprint(finding));
  // The console renders the timeline, but agent JSONL lines belong in the
  // transcript evidence, not in the session event table.
  const events = job.events.filter(event => event.seq > cursor.events && event.kind !== 'agent-event').slice(0, 100);
  return {checks, findings, events};
}

/**
 * EngineHost is the supervisor half of the engine: it owns the machine lease,
 * claims one SmartPipe job, materialises staged inputs, applies the hotswap
 * plan, launches the local Codex agent and reports independently collected
 * evidence back to SmartPipe.
 */
export class EngineHost {
  private lease?: DesktopLease;
  private server?: EngineServerHandle;
  private readonly registry: JobRegistry;
  private readonly log: (message: string) => void;
  private readonly screenshotScript?: string;
  private readonly syncFailures = new Set<string>();
  private readonly sentEvidence = new Set<string>();
  private readonly syncCursors = new Map<string, SyncCursor>();
  private readonly syncChain = new Map<string, Promise<void>>();

  constructor(private readonly config: EngineHostConfig) {
    this.registry = new JobRegistry(join(config.stateRoot, 'engine-jobs'));
    this.log = config.log ?? (message => console.error(message));
    const script = config.screenshotScript ?? defaultScreenshotScript();
    this.screenshotScript = script && existsSync(script) ? script : undefined;
  }

  async startServer(): Promise<EngineServerHandle> {
    const controlToken = createHash('sha256').update(String(process.pid) + Date.now()).digest('hex');
    this.server = await startEngineServer({
      registry: this.registry, stateRoot: join(this.config.stateRoot, 'engine-jobs'),
      controlToken, port: this.config.enginePort ?? 0, screenshotScript: this.screenshotScript,
      screenshotCDPPort: this.config.screenshotCDPPort, screenshotCDPURLMatch: this.config.screenshotCDPURLMatch,
      screenshotCDPProcess: this.config.screenshotCDPProcess,
      evidenceRoots: this.config.allowedRoots,
      log: this.log,
    });
    (globalThis as {__smartpipeEngineControlToken?: string}).__smartpipeEngineControlToken = controlToken;
    this.log('engine api listening on ' + this.server.url);
    return this.server;
  }

  async close(): Promise<void> {
    if (this.server) await this.server.close();
    this.server = undefined;
  }

  async runOnce(signal?: AbortSignal): Promise<boolean> {
    if (this.lease) throw new Error('previous job has not been cleaned');
    const machineToken = process.env.SMARTPIPE_TEST_MACHINE_TOKEN;
    if (!machineToken) throw new Error('SMARTPIPE_TEST_MACHINE_TOKEN must be provisioned by the operator');
    const client = new SessionMachineClient(this.config.apiURL, this.config.machineID, machineToken);
    this.lease = await DesktopLease.acquire(this.config.stateRoot, 4 * 60 * 60 * 1000);
    let assignment: SessionLease | undefined;
    try {
      assignment = await client.claim(this.config.environments ?? [''], this.config.slot ?? 0, signal);
      if (!assignment) return false;
      if (assignment.machine_id !== this.config.machineID || !Number.isSafeInteger(assignment.generation)) {
        throw new Error('invalid session assignment identity');
      }
      if ((assignment.slot ?? 0) !== (this.config.slot ?? 0)) {
        throw new Error('session was leased to slot ' + assignment.slot + ' but this runner owns slot ' + (this.config.slot ?? 0));
      }
      await this.runJob(client, assignment, signal);
      return true;
    } finally {
      await this.lease.close();
      this.lease = undefined;
    }
  }

  private async runJob(client: SessionMachineClient, assignment: SessionLease, outer?: AbortSignal): Promise<void> {
    const session = assignment.session;
    const spec = session.spec as SessionSpec;
    const jobID = assignment.session_id;
    const jobRoot = join(this.config.stateRoot, 'engine-jobs', jobID);
    await mkdir(jobRoot, {recursive: true});
    const ledger = new ProcessLedger(join(jobRoot, 'processes.json'));
    await ledger.load();

    const errors = validateSpec(spec);
    if (errors.length) throw new Error('invalid engine session: ' + errors.join('; '));

    const mode = jobModeOf(spec);
    const startedAt = new Date().toISOString();
    const deadline = assignment.deadline ?? new Date(Date.now() + spec.timeout_seconds * 1000).toISOString();
    await this.registry.create({
      id: jobID, mode, title: spec.title, platform: spec.platform, environment: spec.environment,
      status: 'running', startedAt, deadline, workspace: this.config.workingDirectory, spec,
      inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
    });
    const token = this.registry.newToken(jobID);
    // One job at a time (the lease guarantees it), so per-job upload and sync
    // bookkeeping must start clean: identical evidence bytes in a later job
    // still have to be uploaded under that job id.
    this.sentEvidence.clear();
    this.syncCursors.delete(jobID);
    await this.registry.event(jobID, 'claimed', 'machine ' + this.config.machineID + ' claimed session');

    const controller = new AbortController();
    const abort = () => controller.abort(outer?.reason ?? new Error('host interrupted'));
    outer?.addEventListener('abort', abort, {once: true});
    const deadlineMs = Math.max(1000, Date.parse(deadline) - Date.now());
    const deadlineTimer = setTimeout(() => controller.abort(new Error('job deadline exceeded')), deadlineMs);

    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    const heartbeat = async () => {
      try {
        await client.heartbeat(jobID, assignment.generation, controller.signal);
        if (!controller.signal.aborted) heartbeatTimer = setTimeout(() => void heartbeat(), 15_000);
      } catch (error) { controller.abort(error); }
    };
    heartbeatTimer = setTimeout(() => void heartbeat(), 15_000);

    let hotswap: HotswapExecutor | undefined;
    let plan: HotswapPlan | undefined;
    let verdict = 'BLOCKED';
    let summary = '';
    let installRoot: string | undefined = spec.inputs?.install_root;
    let hotswapTargets: string[] = [];
    let fingerprintBefore: FileFingerprint | null = null;
    let fingerprintAfter: FileFingerprint | null = null;
    let probeContext: ProbeContext | undefined;
    const probeRuns: Array<{spec: EngineProbeSpec; result: ProbeResult}> = [];
    let syncTimer: ReturnType<typeof setInterval> | undefined;
    try {
      const inputs = await materializeInputs({
        jobRoot, spec,
        fetchInput: name => client.input(jobID, assignment.generation, name, controller.signal),
        log: message => { void this.registry.event(jobID, 'input', message); },
      });
      await this.registry.update(jobID, {
        inputs: [...inputs.values()].map(input => ({name: input.name, kind: input.kind, sha256: input.sha256, bytes: input.bytes, root: input.root})),
      });

      const loaded = await loadStories(spec, new Map([...inputs].map(([name, input]) => [name, input.root])));
      for (const warning of loaded.warnings) await this.registry.event(jobID, 'warning', warning);
      if (!loaded.stories.length && mode !== 'gate') throw new Error('no readable story was supplied');
      await this.registry.update(jobID, {stories: loaded.stories});
      const explained = (spec.engine?.probes ?? [])
        .map(probe => probe.check)
        .filter((id): id is string => Boolean(id));
      for (const story of loaded.stories) {
        for (const warning of storyCheckWarnings(story, explained)) {
          await this.registry.event(jobID, 'warning', warning);
        }
      }

      const workspace = await this.resolveWorkspace(jobRoot, inputs);
      await this.registry.update(jobID, {workspace});

      if (spec.engine?.hotswap) {
        const input = inputs.get(spec.engine.hotswap.input);
        if (!input) throw new Error('hotswap input was not materialised');
        const planPath = resolveInside(input.root, spec.engine.hotswap.path);
        plan = parseHotswapPlan(await readFile(planPath, 'utf8'));
        installRoot = plan.install_root ?? installRoot;
        // The on-demand probe API runs outside this function, so the resolved
        // root has to survive in job state; otherwise ${INSTALL_ROOT} expands
        // to an empty string for hotswap jobs.
        if (installRoot) await this.registry.update(jobID, {installRoot});
        if (process.platform === 'win32' && installRoot) {
          const manifest = join(installRoot, 'resources', 'release-manifest.json');
          try { await stat(manifest); }
          catch { await this.registry.event(jobID, 'warning', 'install root has no release-manifest.json: ' + installRoot); }
        }
        // Snapshot the parts a plan may replace before touching the install.
        hotswapTargets = plan.steps.flatMap(step => step.op === 'copy' || step.op === 'remove' ? [step.target] : []);
        fingerprintBefore = await fingerprintInstallRoot(installRoot, hotswapTargets);
        hotswap = new HotswapExecutor({jobRoot, sourceRoot: dirname(planPath), installRoot,
          log: message => { void this.registry.event(jobID, 'hotswap', message); },
          onStart: (pid, command, keep) => { void ledger.record({pid, source: 'hotswap', command, keep_after_job: keep}); }});
        const steps = await hotswap.apply(plan);
        await this.registry.update(jobID, {hotswap: {plan: plan.name, steps: steps as unknown as Array<Record<string, unknown>>}});
      }
      if (!fingerprintBefore) fingerprintBefore = await fingerprintInstallRoot(installRoot, hotswapTargets);

      // Probes that must hold before the model touches the desktop. They run
      // after the hotswap so a health check exercises the swapped product, and
      // a failure aborts the job before it spends tokens.
      probeContext = {workspace, jobRoot, installRoot,
        log: message => { void this.registry.event(jobID, 'probe', message); },
        onProcess: (pid, command) => { void ledger.record({pid, source: 'probe', command, keep_after_job: false}); }};
      const before = await runProbes(spec.engine?.probes, 'before_agent', probeContext);
      probeRuns.push(...before);
      await this.recordProbeResults(jobID, before);
      const repro = reproOutcome(spec, before);
      if (repro.state === 'missing') {
        throw new Error('repro probe did not run: ' + (spec.engine?.repro?.probe_id ?? ''));
      }
      if (repro.state === 'reproduced') {
        await this.registry.finding(jobID, {
          id: 'bug_reproduced', severity: 'info', title: '缺陷已复现',
          detail: 'repro probe failed as expected: ' + (spec.engine?.repro?.probe_id ?? ''),
          check_ref: undefined,
        });
      }
      if (repro.state === 'not_reproduced') {
        await this.registry.finding(jobID, {
          id: 'not_reproduced', severity: 'major', title: '缺陷未能复现',
          detail: 'repro probe passed, so the expected failure never happened: ' + (spec.engine?.repro?.probe_id ?? ''),
        });
        throw new Error('bug was not reproduced: probe ' + (spec.engine?.repro?.probe_id ?? '') + ' passed');
      }
      const reproID = spec.engine?.repro?.probe_id;
      const blocking = blockingProbeFailure(before.filter(item => item.spec.id !== reproID));
      if (blocking) {
        throw new Error('probe failed before the agent started: ' + blocking.spec.id +
          (blocking.result.expect?.detail ? ' (' + blocking.result.expect.detail + ')' : ''));
      }

      // A gate job is deterministic: compare the contract and stop. There is
      // no model in the loop, so nothing can reinterpret a removed method.
      if (mode === 'gate') {
        const gate = spec.engine?.gate;
        if (!gate) throw new Error('gate mode requires engine.gate');
        const outcome = await runGate({
          jobID, jobRoot, spec, gate, inputs, ctx: probeContext, probeRuns,
          registry: this.registry,
          recordProbes: runs => this.recordProbeResults(jobID, runs),
        });
        verdict = outcome.verdict;
        summary = outcome.summary;
        await this.registry.update(jobID, {status: 'finishing', verdict, summary});
        return;
      }

      syncTimer = setInterval(() => { void this.sync(client, assignment, jobID); }, 10_000);
      const agent = await runAgent({
        jobID, jobRoot, spec, workspace, stories: loaded.stories,
        engineURL: this.server!.url, engineToken: token,
        command: spec.engine?.agent?.command || this.config.codexCommand,
        timeoutSeconds: spec.engine?.agent?.timeout_seconds ?? spec.timeout_seconds,
        log: message => { void this.registry.event(jobID, 'agent', message); },
        onLine: line => { void this.registry.event(jobID, 'agent-event', truncate(line, 2000)); },
        onSpawn: (pid, command) => { void ledger.record({pid, source: 'agent', command, keep_after_job: false}); },
      });
      await this.registry.update(jobID, {agent});
      const job = this.registry.get(jobID);
      verdict = job.verdict ?? 'BLOCKED';
      summary = job.summary ?? '';
      if (!job.verdict) {
        summary = agent.timedOut ? 'agent timed out before finishing the story'
          : 'agent exited with code ' + agent.exitCode + ' without calling engine_finish';
      }
      await this.registry.update(jobID, {status: 'finishing', verdict, summary});
    } catch (error) {
      verdict = 'BLOCKED';
      summary = error instanceof Error ? error.message : String(error);
      await this.registry.update(jobID, {status: 'finishing', verdict, summary}).catch(() => undefined);
    } finally {
      if (syncTimer) clearInterval(syncTimer);
      try {
        // Post-agent probes and the final fingerprint must observe the product
        // while the hotswap is still applied. Restoring first would turn both
        // facts into "nothing changed".
        if (probeContext) {
          try {
            const after = await runProbes(spec.engine?.probes, 'after_agent', probeContext);
            probeRuns.push(...after);
            await this.recordProbeResults(jobID, after);
            const blocking = blockingProbeFailure(after);
            if (blocking && verdict === 'PASS') {
              verdict = 'FAIL';
              summary = 'required probe failed after the agent: ' + blocking.spec.id +
                (blocking.result.expect?.detail ? ' (' + blocking.result.expect.detail + ')' : '');
            }
          } catch (error) {
            // Observation failing must never skip restore or report.json: the
            // next run would otherwise inherit a swapped install tree.
            const message = error instanceof Error ? error.message : String(error);
            await this.registry.event(jobID, 'warning', 'after_agent probes failed: ' + message).catch(() => undefined);
            if (verdict === 'PASS') {
              verdict = 'FAIL';
              summary = 'after_agent probes failed: ' + message;
            }
          }
        }
        try {
          fingerprintAfter = await fingerprintInstallRoot(installRoot, hotswapTargets);
        } catch (error) {
          await this.registry.event(jobID, 'warning', 'fingerprint after failed: ' + String(error)).catch(() => undefined);
        }
        const restorePolicy = spec.engine?.hotswap?.restore_policy ?? 'always';
        const failed = verdict !== 'PASS';
        if (hotswap && (restorePolicy === 'always' || (restorePolicy === 'on_failure' && failed))) {
          await hotswap.restore(summary || 'job finished').catch(() => undefined);
          await this.registry.update(jobID, {hotswap: {
            plan: plan?.name ?? this.registry.get(jobID).hotswap?.plan ?? 'unknown',
            steps: hotswap.steps as unknown as Array<Record<string, unknown>>,
            restored: true,
          }});
        }
        // Facts first: the report is written and uploaded before the verdict
        // leaves the machine, so a reviewer can always see what was observed.
        const reaped = await ledger.reap(message => { void this.registry.event(jobID, 'process', message); })
          .catch(() => 0);
        if (reaped) {
          await this.registry.event(jobID, 'process', 'reaped ' + reaped + ' leftover process(es)').catch(() => undefined);
        }
        try {
          const written = await writeJobReport(jobRoot, this.registry.get(jobID), {
            fingerprintBefore, fingerprintAfter, probes: probeReports(probeRuns),
          });
          const changed = fingerprintChanged(fingerprintBefore, fingerprintAfter);
          await this.registry.event(jobID, 'report', 'wrote report.json' + (changed ? ' (install changed)' : ''));
          await this.uploadEvidence(client, assignment, jobID, written.path, 'application/json');
        } catch (error) {
          await this.registry.event(jobID, 'warning', 'report.json failed: ' + String(error)).catch(() => undefined);
        }
        await this.collectFinalEvidence(client, assignment, jobID);
        await this.sync(client, assignment, jobID);
        await this.registry.completed(jobID, verdict as EngineJobState['status'], summary || 'finished').catch(() => undefined);
        await this.registry.event(jobID, 'report', 'submitting ' + verdict + ' to SmartPipe').catch(() => undefined);
        try {
          await client.reportWithFindings(jobID, assignment.generation, {
            verdict, summary: summary || 'finished',
            checks: this.registry.get(jobID).checks,
            findings: this.registry.get(jobID).findings as unknown as Array<Record<string, unknown>>,
          });
          await this.registry.event(jobID, 'report', 'SmartPipe accepted ' + verdict).catch(() => undefined);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.log('report failed: ' + message);
          await this.registry.event(jobID, 'error', 'report failed: ' + message).catch(() => undefined);
          throw error;
        }
        // Push the report lifecycle events before the lease is released.
        await this.sync(client, assignment, jobID);
        await client.release(jobID, assignment.generation).catch(error => this.log('release failed: ' + String(error)));
      } finally {
        // Keep the lease alive through evidence collection and reporting: a slow
        // screenshot or a large transcript upload must not expire the machine
        // lease before the verdict is accepted, and a failed report must still
        // clear every timer that would keep the runner process alive.
        controller.abort(new Error('job finished'));
        if (heartbeatTimer) clearTimeout(heartbeatTimer);
        this.syncCursors.delete(jobID);
        outer?.removeEventListener('abort', abort);
        clearTimeout(deadlineTimer);
      }
    }
  }

  private async resolveWorkspace(jobRoot: string, inputs: Map<string, MaterializedInput>): Promise<string> {
    const workspaceInput = [...inputs.values()].find(input => input.kind === 'workspace');
    if (workspaceInput) return workspaceInput.root;
    const directory = join(jobRoot, 'workspace');
    await mkdir(directory, {recursive: true});
    return directory;
  }

  /**
   * A probe that names a check becomes that check, with the probe output as
   * evidence. The agent still owns the judgement for model-driven checks; this
   * path exists so deterministic facts never depend on the model restating them.
   */
  private async recordProbeResults(jobID: string, runs: Array<{spec: EngineProbeSpec; result: ProbeResult}>): Promise<void> {
    for (const {spec, result} of runs) {
      if (!spec.check) continue;
      const reference = await this.registry.addEvidence(jobID, 'probe-' + spec.id + '.json', 'application/json',
        Buffer.from(JSON.stringify(result, null, 2)));
      const status = result.status === 'skipped' ? 'SKIPPED'
        : result.expect ? (result.expect.matched ? 'PASS' : 'FAIL')
        : (result.status === 'ok' ? 'PASS' : 'FAIL');
      await this.registry.check(jobID, {
        id: spec.check, status, evidence: reference,
        note: truncate(result.expect?.detail ?? result.error ?? result.status, 4000),
      });
    }
  }

  private async sync(client: SessionMachineClient, assignment: SessionLease, jobID: string): Promise<void> {
    // A timer tick can still be uploading while the final sync starts. Chain
    // the calls per job so a record is never pushed twice and the cursor never
    // races the payload that describes it.
    const previous = this.syncChain.get(jobID) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.syncOnce(client, assignment, jobID));
    this.syncChain.set(jobID, next);
    try {
      await next;
    } finally {
      if (this.syncChain.get(jobID) === next) this.syncChain.delete(jobID);
    }
  }

  private async syncOnce(client: SessionMachineClient, assignment: SessionLease, jobID: string): Promise<void> {
    try {
      const job = this.registry.get(jobID);
      await uploadJobEvidence(client, jobID, assignment.generation, job, this.sentEvidence);
      const cursor = this.syncCursors.get(jobID) ?? newSyncCursor();
      this.syncCursors.set(jobID, cursor);
      const batch = nextSyncBatch(job, cursor);
      for (const check of batch.checks) {
        await client.check(jobID, assignment.generation, check);
        cursor.checks.set(check.id, syncFingerprint(check));
      }
      for (const finding of batch.findings) {
        await client.finding(jobID, assignment.generation, finding as unknown as Record<string, unknown>);
        cursor.findings.set(finding.id, syncFingerprint(finding));
      }
      for (let page = 0; page < 20; page++) {
        const events = nextSyncBatch(job, cursor).events;
        if (!events.length) break;
        await client.events(jobID, assignment.generation, events.map(event => ({
          seq: event.seq, kind: event.kind, message: truncate(event.message, 4000), at: event.at,
        })));
        const last = events[events.length - 1];
        if (last) cursor.events = last.seq;
      }
    } catch (error) {
      // The final report is authoritative, but a silent failure hides lease
      // and token problems, so record the first failure of each message.
      const message = error instanceof Error ? error.message : String(error);
      if (this.syncFailures.has(message)) return;
      this.syncFailures.add(message);
      await this.registry.event(jobID, 'warning', 'incremental sync failed: ' + message).catch(() => undefined);
    }
  }

  private async collectFinalEvidence(client: SessionMachineClient, assignment: SessionLease, jobID: string): Promise<void> {
    const jobRoot = join(this.config.stateRoot, 'engine-jobs', jobID);
    const directory = join(jobRoot, 'final');
    await mkdir(directory, {recursive: true});
    if (this.screenshotScript) {
      const out = join(directory, 'final-screen.png');
      try {
        const shot = await captureScreenshot(out, {
          script: this.screenshotScript, title: this.config.screenshotTitle,
          cdpPort: this.config.screenshotCDPPort, cdpURLMatch: this.config.screenshotCDPURLMatch,
          cdpProcess: this.config.screenshotCDPProcess,
          timeoutSec: 30,
        });
        if (shot.ok) await this.uploadEvidence(client, assignment, jobID, out, 'image/png', ' via ' + shot.via);
        else await this.registry.event(jobID, 'warning', 'final screenshot failed: ' + (shot.error ?? 'unknown error').slice(0, 300));
      } catch (error) { await this.registry.event(jobID, 'warning', 'final screenshot failed: ' + String(error)); }
    }
    try {
      const script = "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress";
      const snapshot = await new Promise<string>((resolvePromise) => {
        const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {windowsHide: true});
        let stdout = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString(); });
        child.once('close', () => resolvePromise(stdout.trim()));
      });
      if (snapshot) {
        const path = join(directory, 'windows.json');
        await writeFile(path, snapshot);
        await this.uploadEvidence(client, assignment, jobID, path, 'application/json');
      }
    } catch (error) { await this.registry.event(jobID, 'warning', 'process snapshot failed: ' + String(error)); }
    const transcript = this.registry.get(jobID).agent?.transcript;
    if (transcript) {
      try { await this.uploadEvidence(client, assignment, jobID, transcript, 'application/json'); }
      catch (error) { await this.registry.event(jobID, 'warning', 'transcript upload failed: ' + String(error)); }
    }
  }

  private async uploadEvidence(client: SessionMachineClient, assignment: SessionLease, jobID: string, path: string, mimeType: string, suffix = ''): Promise<void> {
    const bytes = await readFile(path);
    if (bytes.length > 8 << 20) {
      await this.registry.event(jobID, 'warning', 'evidence too large to upload: ' + path + ' (' + bytes.length + ' bytes)');
      return;
    }
    const reference = await client.evidence(jobID, assignment.generation, {
      sha256: createHash('sha256').update(bytes).digest('hex'), mime_type: mimeType, payload: bytes.toString('base64'),
    });
    await this.registry.event(jobID, 'evidence', 'uploaded ' + path + suffix, {reference});
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function validateSpec(spec: SessionSpec): string[] {
  const errors: string[] = [];
  if (!spec?.project_id) errors.push('project_id is required');
  if (!spec?.platform) errors.push('platform is required');
  if (!spec?.timeout_seconds) errors.push('timeout_seconds is required');
  errors.push(...validateStoryEvents(spec?.events));
  const required = new Set(spec?.required_checks ?? []);
  for (const event of spec?.events ?? []) {
    if (!required.has(event.method)) errors.push('event method is not a required check: ' + event.method);
  }
  return errors;
}
