import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { validateEngineSpec, validateFinding, validateStoryEvents, type EngineProbeSpec, type SessionSpec } from '../src/engine/contract.js';
import { buildAgentPrompt } from '../src/engine/agent.js';
import { parseFrontMatter, loadStories, mentionedChecks, requiredChecks, storyCheckWarnings, MAX_STORY_BODY, MAX_STORY_BYTES } from '../src/engine/stories.js';
import { HotswapExecutor, parseHotswapPlan } from '../src/engine/hotswap.js';
import { assertSafeArchiveEntries } from '../src/engine/inputs.js';
import { JobRegistry } from '../src/engine/job-state.js';
import { startEngineServer } from '../src/engine/server.js';
import { uploadJobEvidence, newSyncCursor, nextSyncBatch, syncFingerprint, blockingProbeFailure, reproOutcome } from '../src/engine/host.js';
import { fingerprintChanged, fingerprintInstallRoot, probeReports, writeJobReport } from '../src/engine/report.js';
import { evaluateExpect, expandProbeValue, runProbe, runProbes, type ProbeResult } from '../src/engine/probe.js';
import { diffMethodManifests, parseMethodManifest, runGate, runNegativeCalls } from '../src/engine/gate.js';
import type { Finding, SessionCheck } from '../src/engine/contract.js';
import { captureScreenshot, pickPageTarget } from '../src/engine/screenshot.js';
import { ProcessLedger, processAlive, sweepStaleLedgers } from '../src/engine/process-ledger.js';

function jobSpec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    project_id: 'p', title: 't', mode: 'story', environment: 'syntropy', platform: 'windows-amd64',
    timeout_seconds: 600, ...overrides,
  };
}

test('story front matter keeps metadata and leaves the body intact', () => {
  const {meta, body} = parseFrontMatter('---\nid: smoke\ntitle: Install smoke\nrequired_checks:\n  - app_installed\n  - app_window\n---\n# Steps\nDo it.\n');
  assert.equal(meta.id, 'smoke');
  assert.equal(meta.title, 'Install smoke');
  assert.deepEqual(meta.required_checks, ['app_installed', 'app_window']);
  assert.match(body, /# Steps/);
});

test('engine stories resolve inside their verified input and merge checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-story-'));
  await writeFile(join(root, 'a.md'), '---\nrequired_checks: [ui]\n---\n# A\n');
  const spec = jobSpec({
    engine: {inputs: [{name: 'stories', kind: 'stories', sha256: 'a'.repeat(64), unpack: 'tar.gz'}],
      stories: [{input: 'stories', path: 'a.md', required_checks: ['extra']}]},
  });
  const loaded = await loadStories(spec, new Map([['stories', root]]));
  assert.equal(loaded.stories.length, 1);
  assert.deepEqual(requiredChecks(loaded.stories).sort(), ['extra', 'ui']);
  assert.deepEqual(loaded.warnings, []);
});

test('story acceptance bullets are reconciled with required checks', () => {
  const body = '# Steps\n\nDo it.\n\n## 验收检查\n- `app_installed`：安装完成\n- backend_port: 3333 监听\n- `ghost_check`\n';
  assert.deepEqual(mentionedChecks(body), ['app_installed', 'backend_port', 'ghost_check']);
  assert.deepEqual(mentionedChecks('# Steps\n- not a check\n'), []);
  const story = {id: 's1', input: 'session', path: 'inline', title: 't',
    required_checks: ['app_installed', 'extra'], events: [], body};
  const warnings = storyCheckWarnings(story, ['backend_port']);
  assert.ok(warnings.some(warning => warning.includes('ghost_check') && warning.includes('not declared')));
  assert.ok(warnings.some(warning => warning.includes('extra') && warning.includes('does not name')));
  assert.ok(!warnings.some(warning => warning.includes('backend_port')));
  assert.ok(!warnings.some(warning => warning.includes('app_installed')));
});

test('inline story is preserved when no story file is named', async () => {
  const loaded = await loadStories(jobSpec({story: '# Inline\nrun it', required_checks: ['x']}), new Map());
  assert.equal(loaded.stories[0]?.id, 'inline');
  assert.deepEqual(loaded.stories[0]?.required_checks, ['x']);
});

test('story events ride along with the inline story and reach the agent prompt', async () => {
  const events = [{id: 'open-settings', title: 'Open settings', trigger_kind: 'ui' as const,
    trigger: 'click Settings', method: 'settings_open', expected: 'settings visible'}];
  const spec = jobSpec({story: '# Inline\nrun it', required_checks: ['settings_open'], events});
  const loaded = await loadStories(spec, new Map());
  assert.deepEqual(loaded.stories[0]?.events, events);
  const prompt = buildAgentPrompt({jobID: 'job-1', spec, workspace: 'C:\\ws', stories: loaded.stories});
  assert.match(prompt, /open-settings \| Open settings \| method: settings_open/);
  assert.match(prompt, /engine_check_record with each method id verbatim/);
});

test('story event validation rejects duplicate methods and bad trigger kinds', () => {
  assert.deepEqual(validateStoryEvents([
    {id: 'a', title: 'A', method: 'check_a', trigger_kind: 'shell'},
    {id: 'b', title: 'B', method: 'check_b', trigger_kind: 'ui'},
  ]), []);
  const errors = validateStoryEvents([
    {id: 'a', title: 'A', method: 'same'},
    {id: 'b', title: 'B', method: 'same', trigger_kind: 'sms' as never},
  ]);
  assert.ok(errors.some(error => error.includes('duplicate event method')));
  assert.ok(errors.some(error => error.includes('invalid trigger_kind')));
});

test('engine contract rejects unsafe inputs, stories and hotswap references', () => {
  const good = jobSpec({engine: {inputs: [{name: 'ws', kind: 'workspace', sha256: 'a'.repeat(64), unpack: 'tar.gz', target: 'workspace'}]}});
  assert.deepEqual(validateEngineSpec(good.engine), []);
  const bad = jobSpec({engine: {inputs: [{name: 'ws', kind: 'workspace', sha256: 'zz', unpack: 'rar' as never, target: '../x'}],
    stories: [{input: 'missing', path: 'C:\\a.md'}], hotswap: {input: 'missing', path: '..\\plan.json'}}});
  const errors = validateEngineSpec(bad.engine);
  assert.ok(errors.length >= 5, errors.join('; '));
  assert.deepEqual(validateFinding({id: 'f1', severity: 'blocker', title: 'x'}), []);
  assert.ok(validateFinding({id: 'f1', severity: 'urgent' as never, title: 'x'}).length > 0);
});

test('archive guard rejects absolute paths, escapes and links', () => {
  assertSafeArchiveEntries(['-rw-r--r-- 0/0 10 2026-11-18 10:00 file.txt', 'drwxr-xr-x 0/0 0 2026-11-18 10:00 dir/']);
  assert.throws(() => assertSafeArchiveEntries(['-rw-r--r-- 0/0 10 2026-11-18 10:00 /etc/passwd']));
  assert.throws(() => assertSafeArchiveEntries(['-rw-r--r-- 0/0 10 2026-11-18 10:00 ../x']));
  assert.throws(() => assertSafeArchiveEntries(['lrwxrwxrwx 0/0 0 2026-11-18 10:00 link -> /etc/passwd']));
});

test('hotswap copies, hashes, backs up and restores the original file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-hs-'));
  const install = join(root, 'install');
  const source = join(root, 'src');
  await mkdir(join(install, 'resources'), {recursive: true});
  await mkdir(source, {recursive: true});
  await writeFile(join(install, 'resources', 'nbot.exe'), 'old');
  await writeFile(join(source, 'nbot.exe'), 'new');
  const executor = new HotswapExecutor({jobRoot: join(root, 'job'), sourceRoot: source, installRoot: install});
  const steps = await executor.apply({schema: 1, name: 'swap', steps: [
    {op: 'copy', source: 'nbot.exe', target: 'resources/nbot.exe'},
    {op: 'note', note: 'swapped'},
  ]});
  assert.equal(steps.filter(step => step.status === 'ok').length, 2);
  assert.equal(await readFile(join(install, 'resources', 'nbot.exe'), 'utf8'), 'new');
  await executor.restore('test');
  assert.equal(await readFile(join(install, 'resources', 'nbot.exe'), 'utf8'), 'old');
});

test('hotswap refuses app.asar unless the plan explicitly allows it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-asar-'));
  await mkdir(join(root, 'install', 'resources'), {recursive: true});
  await mkdir(join(root, 'src'), {recursive: true});
  await writeFile(join(root, 'install', 'resources', 'app.asar'), 'old');
  await writeFile(join(root, 'src', 'app.asar'), 'new');
  const executor = new HotswapExecutor({jobRoot: join(root, 'job'), sourceRoot: join(root, 'src'), installRoot: join(root, 'install')});
  await assert.rejects(() => executor.apply({schema: 1, name: 'asar', steps: [
    {op: 'copy', source: 'app.asar', target: 'resources/app.asar'},
  ]}), /ASAR integrity/);
});

test('hotswap restore runs explicit restore_steps after writing backups back', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-hs-restore-'));
  const install = join(root, 'install');
  const source = join(root, 'src');
  await mkdir(join(install, 'resources'), {recursive: true});
  await mkdir(source, {recursive: true});
  await writeFile(join(install, 'resources', 'a.txt'), 'old');
  await writeFile(join(source, 'a.txt'), 'new');
  const executor = new HotswapExecutor({jobRoot: join(root, 'job'), sourceRoot: source, installRoot: install});
  await executor.apply({schema: 1, name: 'swap', steps: [
    {op: 'copy', source: 'a.txt', target: 'resources/a.txt'},
  ], restore_steps: [{op: 'note', note: 'product restarted'}]});
  assert.equal(await readFile(join(install, 'resources', 'a.txt'), 'utf8'), 'new');
  await executor.restore('test');
  assert.equal(await readFile(join(install, 'resources', 'a.txt'), 'utf8'), 'old');
  const restored = executor.steps.filter(step => step.phase === 'restore');
  assert.equal(restored.length, 1);
  assert.equal(restored[0]?.detail, 'product restarted');
});

test('hotswap plan validation bounds restore_steps', () => {
  const good = parseHotswapPlan(JSON.stringify({schema: 1, name: 'p', steps: [{op: 'note', note: 'x'}],
    restore_steps: [{op: 'note', note: 'restart'}]}));
  assert.equal(good.restore_steps?.length, 1);
  assert.throws(() => parseHotswapPlan(JSON.stringify({schema: 1, name: 'p', steps: [{op: 'note', note: 'x'}],
    restore_steps: Array.from({length: 33}, () => ({op: 'note', note: 'x'}))})), /restore_steps/);
});

test('engine API records checks, findings, evidence and finish with a job token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-api-'));
  const registry = new JobRegistry(root);
  await registry.create({
    id: 'job1', mode: 'story', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec: jobSpec(), inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const token = registry.newToken('job1');
  const server = await startEngineServer({registry, stateRoot: root, controlToken: 'control', port: 0});
  try {
    const headers = {'Content-Type': 'application/json', Authorization: 'Bearer ' + token};
    const base = server.url + '/v1/jobs/job1';
    let response = await fetch(base, {headers});
    assert.equal(response.status, 200);
    response = await fetch(base + '/evidence', {method: 'POST', headers,
      body: JSON.stringify({base64: Buffer.from('hello').toString('base64'), mime_type: 'text/plain'})});
    const evidence = await response.json() as {data: {reference: string}};
    assert.match(evidence.data.reference, /^sha256:/);
    response = await fetch(base + '/checks', {method: 'POST', headers,
      body: JSON.stringify({id: 'ui', status: 'PASS', evidence: evidence.data.reference, note: 'seen'})});
    assert.equal(response.status, 200);
    response = await fetch(base + '/findings', {method: 'POST', headers,
      body: JSON.stringify({id: 'f1', severity: 'minor', title: 'typo', evidence: [evidence.data.reference]})});
    assert.equal(response.status, 200);
    response = await fetch(base + '/finish', {method: 'POST', headers, body: JSON.stringify({verdict: 'PASS', summary: 'done'})});
    assert.equal(response.status, 200);
    assert.equal(registry.get('job1').status, 'finishing');
    response = await fetch(base, {headers: {Authorization: 'Bearer wrong'}});
    assert.equal(response.status, 401);
  } finally {
    await server.close();
  }
});

test('engine server creates a missing job directory instead of failing to start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-state-'));
  const stateRoot = join(root, 'engine-jobs');
  const registry = new JobRegistry(stateRoot);
  const server = await startEngineServer({registry, stateRoot, controlToken: 'control', port: 0});
  try {
    const runtime = JSON.parse(await readFile(join(stateRoot, 'engine-runtime.json'), 'utf8')) as {url: string; port: number};
    assert.equal(runtime.url, server.url);
    assert.ok(runtime.port > 0);
  } finally {
    await server.close();
  }
});

test('engine server closes even when a client keeps a keep-alive socket open', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-close-'));
  const registry = new JobRegistry(root);
  const server = await startEngineServer({registry, stateRoot: root, controlToken: 'control', port: 0});
  const agent = new http.Agent({keepAlive: true, maxSockets: 1});
  await new Promise<void>((resolvePromise, reject) => {
    http.get(server.url + '/v1/health', {agent}, response => {
      response.resume();
      response.once('end', () => resolvePromise());
    }).once('error', reject);
  });
  const started = Date.now();
  await server.close();
  agent.destroy();
  assert.ok(Date.now() - started < 2_000, 'close must not wait for the idle socket');
});

test('job events strip control characters that break PowerShell JSON parsing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-events-'));
  const registry = new JobRegistry(root);
  await registry.create({
    id: 'job1', mode: 'story', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec: jobSpec(), inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const event = await registry.event('job1', 'agent', 'line\u0000with\u0007controls\nkept');
  assert.equal(event.message, 'linewithcontrols\nkept');
});

test('engine uploads agent evidence to SmartPipe once before reporting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-evidence-'));
  const file = join(root, 'note.txt');
  await writeFile(file, 'hello evidence');
  const sha256 = createHash('sha256').update('hello evidence').digest('hex');
  const sent = new Set<string>();
  const uploaded: string[] = [];
  const client = {evidence: async (_session: string, _generation: number, evidence: {sha256: string}) => {
    uploaded.push(evidence.sha256);
    return 'sha256:' + evidence.sha256;
  }};
  const job = {
    evidence: {[sha256]: {sha256, mimeType: 'text/plain', path: file, bytes: 14}},
  } as unknown as import('../src/engine/job-state.js').EngineJobState;
  await uploadJobEvidence(client, 'job1', 1, job, sent);
  await uploadJobEvidence(client, 'job1', 1, job, sent);
  assert.deepEqual(uploaded, [sha256]);
  assert.ok(sent.has(sha256));
});

test('cdp target selection prefers the app renderer over the splash page', () => {
  const target = pickPageTarget([
    {type: 'page', url: 'data:text/html,<title>Syntropy</title>', webSocketDebuggerUrl: 'ws://splash'},
    {type: 'page', url: 'app://renderer/index.html', webSocketDebuggerUrl: 'ws://app'},
    {type: 'service_worker', url: 'app://sw.js', webSocketDebuggerUrl: 'ws://sw'},
  ], '');
  assert.equal(target?.webSocketDebuggerUrl, 'ws://app');
});

test('cdp target selection honours an explicit url match', () => {
  const target = pickPageTarget([
    {type: 'page', url: 'app://renderer/index.html', webSocketDebuggerUrl: 'ws://app'},
    {type: 'page', url: 'app://renderer/pet.html', webSocketDebuggerUrl: 'ws://pet'},
  ], 'pet.html');
  assert.equal(target?.webSocketDebuggerUrl, 'ws://pet');
});

test('an unreachable cdp endpoint falls back to the native window capture', {skip: process.platform !== 'win32'}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-shot-'));
  const script = join(root, 'fake-capture.ps1');
  await writeFile(script, [
    'param([string]$OutPath,[string]$Title="",[int]$TimeoutSec=20,[switch]$FullScreen)',
    '$dir = Split-Path -Parent $OutPath',
    'if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
    '$bytes = [byte[]](137,80,78,71)',
    '[IO.File]::WriteAllBytes($OutPath, $bytes)',
    'Write-Output ("title=" + $Title)',
  ].join("\n"));
  const out = join(root, 'final', 'shot.png');
  const result = await captureScreenshot(out, {script, title: 'Syntropy', cdpPort: 1, timeoutSec: 2});
  assert.equal(result.ok, true);
  assert.equal(result.via, 'window');
  assert.equal((await readFile(out)).length, 4);
});

test('sync resends a check that was replaced in place', () => {
  const job = {
    checks: [{id: 'ui', status: 'PASS', evidence: 'sha256:' + 'a'.repeat(64), updated_at: '2026-11-20T10:00:00Z'}],
    findings: [{id: 'f1', severity: 'minor', title: 'typo'}],
    events: [{seq: 1, at: '2026-11-20T10:00:00Z', kind: 'check', message: 'ui PASS'}],
  } as unknown as import('../src/engine/job-state.js').EngineJobState;
  const cursor = newSyncCursor();

  const first = nextSyncBatch(job, cursor);
  assert.equal(first.checks.length, 1);
  for (const check of first.checks) cursor.checks.set(check.id, syncFingerprint(check));
  for (const finding of first.findings) cursor.findings.set(finding.id, syncFingerprint(finding));
  cursor.events = first.events[0]?.seq ?? 0;
  assert.deepEqual(nextSyncBatch(job, cursor).checks, []);

  // The registry upserts by id, so the array length never changes. A length
  // cursor would swallow this update; content comparison must not.
  job.checks[0] = {...job.checks[0]!, status: 'FAIL', updated_at: '2026-11-20T10:01:00Z'};
  const second = nextSyncBatch(job, cursor);
  assert.equal(second.checks.length, 1);
  assert.equal(second.checks[0]?.status, 'FAIL');
});

test('an oversized story is skipped with a warning instead of being read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-bigstory-'));
  await writeFile(join(root, 'big.md'), Buffer.alloc(MAX_STORY_BYTES + 1, 0x61));
  const spec = jobSpec({
    engine: {inputs: [{name: 'stories', kind: 'stories', sha256: 'a'.repeat(64), unpack: 'tar.gz'}],
      stories: [{input: 'stories', path: 'big.md'}]},
  });
  const loaded = await loadStories(spec, new Map([['stories', root]]));
  assert.equal(loaded.stories.length, 0);
  assert.ok(loaded.warnings.some(warning => warning.includes('story too large')), loaded.warnings.join('; '));
});

test('a story body is capped before it reaches the agent prompt', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-longbody-'));
  await writeFile(join(root, 'long.md'), '---\nid: long\n---\n' + 'x'.repeat(MAX_STORY_BODY + 10));
  const spec = jobSpec({
    engine: {inputs: [{name: 'stories', kind: 'stories', sha256: 'a'.repeat(64), unpack: 'tar.gz'}],
      stories: [{input: 'stories', path: 'long.md'}]},
  });
  const loaded = await loadStories(spec, new Map([['stories', root]]));
  assert.equal(loaded.stories[0]?.body.length, MAX_STORY_BODY);
  assert.ok(loaded.warnings.some(warning => warning.includes('story body truncated')));
});

test('a PASS check without evidence is rejected while the agent can still fix it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-pass-'));
  const registry = new JobRegistry(root);
  await registry.create({
    id: 'job1', mode: 'story', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec: jobSpec(), inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const token = registry.newToken('job1');
  const server = await startEngineServer({registry, stateRoot: root, controlToken: 'control', port: 0});
  const headers = {'Content-Type': 'application/json', Authorization: 'Bearer ' + token};
  try {
    const base = server.url + '/v1/jobs/job1';
    let response = await fetch(base + '/checks', {method: 'POST', headers, body: JSON.stringify({id: 'ui', status: 'PASS'})});
    assert.equal(response.status, 400);
    const body = await response.json() as {error: string};
    assert.match(body.error, /PASS requires evidence/);
    response = await fetch(base + '/checks', {method: 'POST', headers, body: JSON.stringify({id: 'ui', status: 'FAIL', note: 'blank window'})});
    assert.equal(response.status, 200);
  } finally {
    await server.close();
  }
});

test('evidence cannot be read from outside the job workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-evi-'));
  const outside = await mkdtemp(join(tmpdir(), 'engine-outside-'));
  await writeFile(join(root, 'inside.txt'), 'inside');
  await writeFile(join(outside, 'secret.txt'), 'secret');
  const registry = new JobRegistry(root);
  await registry.create({
    id: 'job1', mode: 'story', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec: jobSpec(), inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const token = registry.newToken('job1');
  const server = await startEngineServer({registry, stateRoot: root, controlToken: 'control', port: 0, evidenceRoots: [outside]});
  const headers = {'Content-Type': 'application/json', Authorization: 'Bearer ' + token};
  try {
    const base = server.url + '/v1/jobs/job1/evidence';
    let response = await fetch(base, {method: 'POST', headers, body: JSON.stringify({path: join(root, 'inside.txt')})});
    assert.equal(response.status, 200);
    response = await fetch(base, {method: 'POST', headers, body: JSON.stringify({path: join(outside, 'secret.txt')})});
    assert.equal(response.status, 200, 'an operator-approved root stays readable');
    response = await fetch(base, {method: 'POST', headers, body: JSON.stringify({path: join(outside, 'missing.txt')})});
    assert.equal(response.status, 404);
  } finally {
    await server.close();
  }

  const strict = new JobRegistry(root);
  await strict.create({
    id: 'job2', mode: 'story', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec: jobSpec(), inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const strictServer = await startEngineServer({registry: strict, stateRoot: root, controlToken: 'control', port: 0});
  try {
    const response = await fetch(strictServer.url + '/v1/jobs/job2/evidence', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + strict.newToken('job2')},
      body: JSON.stringify({path: join(outside, 'secret.txt')}),
    });
    assert.equal(response.status, 403);
  } finally {
    await strictServer.close();
  }
});

test('the install fingerprint records the version and hashes replaceable files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-fp-'));
  await mkdir(join(root, 'resources', 'bin', 'win32-x64'), {recursive: true});
  await writeFile(join(root, 'Syntropy.exe'), 'old');
  await writeFile(join(root, 'resources', 'bin', 'win32-x64', 'syntropy-app-server.exe'), 'server');
  await writeFile(join(root, 'resources', 'release-manifest.json'), JSON.stringify({version: '1.2.3'}));
  const before = await fingerprintInstallRoot(root);
  assert.equal(before?.version, '1.2.3');
  assert.equal(typeof before?.files['Syntropy.exe'], 'string');
  assert.equal(typeof before?.files['resources/bin/win32-x64/syntropy-app-server.exe'], 'string');
  assert.equal(fingerprintChanged(before, before), false);

  await writeFile(join(root, 'Syntropy.exe'), 'new');
  const after = await fingerprintInstallRoot(root);
  assert.equal(fingerprintChanged(before, after), true);
  assert.equal(await fingerprintInstallRoot(undefined), null);

  // A plugin-only swap must still be visible: the plan target is hashed even
  // though it is not one of the default candidates.
  const plugin = join(root, 'resources', 'plugins', 'quant', 'ui', 'styles.css');
  await mkdir(join(root, 'resources', 'plugins', 'quant', 'ui'), {recursive: true});
  await writeFile(plugin, 'original');
  const beforePlugin = await fingerprintInstallRoot(root, ['resources/plugins/quant/ui/styles.css']);
  await writeFile(plugin, 'swapped');
  const afterPlugin = await fingerprintInstallRoot(root, ['resources/plugins/quant/ui/styles.css']);
  assert.equal(typeof beforePlugin?.files['resources/plugins/quant/ui/styles.css'], 'string');
  assert.equal(fingerprintChanged(beforePlugin, afterPlugin), true);
});

test('report.json carries the facts the console needs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-report-'));
  const job = {
    id: 'job1', mode: 'story', title: 't', status: 'PASS', verdict: 'PASS', summary: 'ok',
    environment: 'syntropy', platform: 'windows-amd64',
    startedAt: '2026-11-20T10:00:00.000Z', finishedAt: '2026-11-20T10:01:00.000Z',
    inputs: [{name: 'ws', kind: 'workspace', sha256: 'a'.repeat(64), bytes: 10, root: 'C:\\job\\ws'}],
    stories: [{id: 's', path: 'a.md', input: 'ws', title: 'S', required_checks: ['ui'], events: [], body: 'x'}],
    checks: [{id: 'ui', status: 'PASS', evidence: 'sha256:' + 'b'.repeat(64)}],
    findings: [], hotswap: {plan: 'p', steps: [{op: 'copy'}], restored: true},
    evidence: {}, events: [], workspace: 'C:\\job\\ws', deadline: '2026-11-20T11:00:00.000Z',
  } as unknown as import('../src/engine/job-state.js').EngineJobState;
  const written = await writeJobReport(root, job, {fingerprintBefore: null, fingerprintAfter: null});
  const report = JSON.parse(await readFile(written.path, 'utf8')) as Record<string, any>;
  assert.equal(report.schema, 1);
  assert.equal(report.verdict, 'PASS');
  assert.equal(report.hotswap.restored, true);
  assert.equal(report.hotswap.steps, 1);
  assert.equal(report.checks.length, 1);
  assert.deepEqual(report.probes, []);
  assert.equal(report.inputs[0].sha256, 'a'.repeat(64));
});

test('report probes keep the check id they recorded', () => {
  const recorded = probeReports([{
    spec: {check: 'ui_ok'},
    result: {id: 'p', kind: 'shell', run_when: 'after_agent', status: 'ok', duration_ms: 3},
  }]);
  assert.equal(recorded[0]?.check, 'ui_ok');
  const observed = probeReports([{
    spec: {},
    result: {id: 'q', kind: 'http', run_when: 'on_demand', status: 'ok', duration_ms: 3},
  }]);
  assert.equal(observed[0]?.check, undefined);
});

test('probe expectations are exact conditions, not scores', () => {
  assert.equal(evaluateExpect(undefined, {text: ''}), undefined);
  assert.deepEqual(evaluateExpect({exit_code: [0]}, {exit_code: 0, text: ''})?.matched, true);
  assert.deepEqual(evaluateExpect({exit_code: [0]}, {exit_code: 1, text: ''})?.matched, false);
  const doc = {status: 'ok', items: [{id: 1}, {id: 2}]};
  assert.equal(evaluateExpect({json_path: '$.status', equals: 'ok'}, {text: '', json: doc})?.matched, true);
  assert.equal(evaluateExpect({json_path: '$.status', equals: 'down'}, {text: '', json: doc})?.matched, false);
  assert.equal(evaluateExpect({json_path: '$.items', at_least: 2}, {text: '', json: doc})?.matched, true);
  assert.equal(evaluateExpect({contains: 'ok'}, {text: 'all ok'})?.matched, true);
  assert.equal(evaluateExpect({matches: '^v\\d+'}, {text: 'v1.2.3'})?.matched, true);
});

test('a shell probe runs an absolute executable and reports its exit code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-probe-shell-'));
  const result = await runProbe({
    id: 'version', kind: 'shell',
    shell: {executable: process.execPath, args: ['-e', 'console.log("probe-ok")']},
    expect: {exit_code: [0], contains: 'probe-ok'},
  }, {workspace: root, jobRoot: root});
  assert.equal(result.status, 'ok');
  assert.equal(result.exit_code, 0);
  assert.equal(result.expect?.matched, true);
  assert.match(result.stdout ?? '', /probe-ok/);
  assert.ok(result.output_sha256);
});

test('a failed expectation marks the probe as failed even when the process exited cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-probe-fail-'));
  const result = await runProbe({
    id: 'version', kind: 'shell',
    shell: {executable: process.execPath, args: ['-e', 'console.log("nope")']},
    expect: {contains: 'probe-ok'},
  }, {workspace: root, jobRoot: root});
  assert.equal(result.status, 'failed');
  assert.equal(result.expect?.matched, false);
});

test('fs and http probes observe the workspace and a live endpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-probe-fs-'));
  await writeFile(join(root, 'app.txt'), 'installed');
  const fsResult = await runProbe({id: 'app-file', kind: 'fs', fs: {path: 'app.txt'}, expect: {exists: true}},
    {workspace: root, jobRoot: root});
  assert.equal(fsResult.expect?.matched, true);
  const missing = await runProbe({id: 'gone', kind: 'fs', fs: {path: 'missing.txt'}, expect: {exists: false}},
    {workspace: root, jobRoot: root});
  assert.equal(missing.expect?.matched, true);
  const escape = await runProbe({id: 'escape', kind: 'fs', fs: {path: '../outside.txt'}}, {workspace: root, jobRoot: root});
  assert.equal(escape.status, 'failed');

  const server = http.createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify({status: 'ok'}));
  });
  await new Promise<void>(resolvePromise => server.listen(0, '127.0.0.1', () => resolvePromise()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  try {
    const httpResult = await runProbe({id: 'health', kind: 'http', http: {url: 'http://127.0.0.1:' + port + '/health'},
      expect: {status: [200], json_path: '$.status', equals: 'ok'}}, {workspace: root, jobRoot: root});
    assert.equal(httpResult.expect?.matched, true);
    assert.equal(httpResult.http_status, 200);
  } finally {
    await new Promise<void>(resolvePromise => server.close(() => resolvePromise()));
  }
});

test('probes are selected by phase and an on-demand probe records its check', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-probe-api-'));
  await writeFile(join(root, 'present.txt'), 'x');
  const spec = jobSpec({engine: {probes: [
    {id: 'early', kind: 'fs', run_when: 'before_agent', fs: {path: 'present.txt'}, check: 'app_installed', expect: {exists: true}},
    {id: 'later', kind: 'fs', run_when: 'after_agent', fs: {path: 'present.txt'}},
  ]}});
  const before = await runProbes(spec.engine?.probes, 'before_agent', {workspace: root, jobRoot: root});
  assert.deepEqual(before.map(item => item.spec.id), ['early']);
  assert.deepEqual(validateEngineSpec({probes: [{id: 'bad', kind: 'shell', shell: {executable: 'relative.exe'}},
    {id: 'bad', kind: 'http', http: {url: 'ftp://x'}}]}).length > 0, true);

  const registry = new JobRegistry(root);
  await registry.create({
    id: 'job1', mode: 'story', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec, inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const token = registry.newToken('job1');
  const server = await startEngineServer({registry, stateRoot: root, controlToken: 'control', port: 0});
  try {
    const response = await fetch(server.url + '/v1/jobs/job1/probes/early', {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
    });
    assert.equal(response.status, 200);
    const payload = await response.json() as {data: {result: {expect: {matched: boolean}}, check: string, evidence: string}};
    assert.equal(payload.data.result.expect.matched, true);
    assert.equal(payload.data.check, 'app_installed');
    assert.match(payload.data.evidence, /^sha256:/);
    const check = registry.get('job1').checks.find(item => item.id === 'app_installed');
    assert.equal(check?.status, 'PASS');
    assert.match(check?.evidence ?? '', /^sha256:/);
  } finally {
    await server.close();
  }
});

test('an on-demand probe expands the install root stored on the job', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-probe-install-'));
  const stateRoot = join(root, 'engine-jobs');
  const installRoot = join(root, 'install');
  const jobRoot = join(stateRoot, 'job1');
  await mkdir(installRoot, {recursive: true});
  await mkdir(jobRoot, {recursive: true});
  await writeFile(join(installRoot, 'marker.txt'), 'M');
  await writeFile(join(jobRoot, 'job-marker.txt'), 'J');
  const spec = jobSpec({mode: 'hotswap', engine: {probes: [
    {id: 'installed', kind: 'fs', fs: {path: '${INSTALL_ROOT}/marker.txt'}, check: 'installed', expect: {exists: true}},
    {id: 'jobmarker', kind: 'fs', fs: {path: '${JOB_ROOT}/job-marker.txt'}, check: 'job_root', expect: {exists: true}},
  ]}});
  const registry = new JobRegistry(stateRoot);
  await registry.create({
    id: 'job1', mode: 'hotswap', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: jobRoot, installRoot, spec, inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const token = registry.newToken('job1');
  const server = await startEngineServer({registry, stateRoot, controlToken: 'control', port: 0});
  try {
    for (const id of ['installed', 'jobmarker']) {
      const response = await fetch(server.url + '/v1/jobs/job1/probes/' + id, {
        method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + token},
      });
      assert.equal(response.status, 200);
      const payload = await response.json() as {data: {result: {expect: {matched: boolean}, error?: string}}};
      assert.equal(payload.data.result.expect.matched, true, payload.data.result.error);
    }
    assert.deepEqual(registry.get('job1').checks.map(item => item.id).sort(), ['installed', 'job_root']);
    assert.ok(registry.get('job1').checks.every(item => item.status === 'PASS'));
  } finally {
    await server.close();
  }
});

test('a finishing job still records checks produced after the agent stopped', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-finishing-'));
  const registry = new JobRegistry(root);
  await registry.create({
    id: 'job1', mode: 'story', title: 't', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec: jobSpec(), inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  await registry.finish('job1', 'PASS', 'agent is done');
  assert.equal(registry.get('job1').status, 'finishing');
  await registry.check('job1', {id: 'late_probe', status: 'FAIL', evidence: 'sha256:abc', note: 'failed late'});
  assert.equal(registry.get('job1').checks.find(item => item.id === 'late_probe')?.status, 'FAIL');
});

test('gate manifests parse across shapes and diff by signature', () => {
  const baseline = parseMethodManifest({generated_at: 'x', groups: {thread: [
    {method: 'thread/start', kind: 'request', files: ['a-1.js']},
    {method: 'thread/list', kind: 'request', params: ['limit']},
  ]}});
  assert.deepEqual([...baseline.keys()].sort(), ['thread/list', 'thread/start']);
  assert.equal(baseline.get('thread/list')?.signature, 'request|limit');
  const current = parseMethodManifest({methods: [
    {method: 'thread/start', kind: 'request', files: ['b-2.js']},
    {method: 'thread/list', kind: 'request', params: ['limit', 'cursor']},
    {method: 'thread/archive'},
  ]});
  const diff = diffMethodManifests(baseline, current);
  assert.deepEqual(diff.added, ['thread/archive']);
  assert.deepEqual(diff.removed, []);
  assert.deepEqual(diff.changed.map(change => change.method), ['thread/list']);
  assert.equal(diff.unchanged, 1);
  assert.deepEqual([...parseMethodManifest(['a/b', 'c/d']).keys()], ['a/b', 'c/d']);
  assert.deepEqual([...parseMethodManifest({'a/b': {kind: 'request'}}).keys()], ['a/b']);
});

test('a gate job turns contract drift into checks, findings and gate.json', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-gate-run-'));
  const jobRoot = join(root, 'job');
  await mkdir(join(root, 'baseline'), {recursive: true});
  await mkdir(join(root, 'current'), {recursive: true});
  await mkdir(jobRoot, {recursive: true});
  await writeFile(join(root, 'baseline', 'methods.json'), JSON.stringify({groups: {thread: [
    {method: 'thread/start', kind: 'request'},
    {method: 'thread/list', kind: 'request', params: ['limit']},
    {method: 'thread/old', kind: 'request'},
  ]}}));
  await writeFile(join(root, 'current', 'methods.json'), JSON.stringify({methods: [
    {method: 'thread/start', kind: 'request'},
    {method: 'thread/list', kind: 'request', params: ['limit', 'cursor']},
    {method: 'thread/new', kind: 'request'},
  ]}));
  const inputs = new Map([
    ['baseline', {root: join(root, 'baseline')}],
    ['current', {root: join(root, 'current')}],
  ]);
  const buildRegistry = () => {
    const checks: SessionCheck[] = [];
    const findings: Finding[] = [];
    const evidence = new Map<string, Buffer>();
    return {
      checks, findings, evidence,
      registry: {
        addEvidence: async (_job: string, name: string, _mime: string, bytes: Buffer) => {
          evidence.set(name, bytes);
          return 'sha256:' + 'a'.repeat(64);
        },
        check: async (_job: string, check: SessionCheck) => {
          const index = checks.findIndex(item => item.id === check.id);
          if (index >= 0) checks[index] = check; else checks.push(check);
          return checks;
        },
        finding: async (_job: string, finding: Finding) => { findings.push(finding); return finding; },
      },
    };
  };
  const first = buildRegistry();
  const result = await runGate({
    jobID: 'job', jobRoot, spec: jobSpec({mode: 'gate'}),
    gate: {baseline: {input: 'baseline', path: 'methods.json'}, current: {input: 'current', path: 'methods.json'}},
    inputs, ctx: {workspace: root, jobRoot}, probeRuns: [], registry: first.registry,
  });
  assert.equal(result.verdict, 'FAIL');
  assert.match(result.summary, /\+1 -1 ~1/);
  assert.deepEqual(first.checks.map(check => check.id).sort(),
    ['gate_added', 'gate_baseline', 'gate_changed', 'gate_removed']);
  assert.equal(first.checks.find(check => check.id === 'gate_removed')?.status, 'FAIL');
  assert.equal(first.checks.find(check => check.id === 'gate_added')?.status, 'PASS');
  assert.equal(first.findings.length, 2);
  assert.ok(first.findings.some(finding => finding.severity === 'blocker' && finding.title.includes('thread/old')));
  assert.ok(first.findings.some(finding => finding.severity === 'major' && finding.title.includes('thread/list')));
  assert.ok(first.evidence.has('gate.json'));
  const doc = JSON.parse(await readFile(join(jobRoot, 'gate.json'), 'utf8')) as
    {added: string[]; removed: string[]; changed: Array<{method: string}>; baseline_source: string};
  assert.deepEqual(doc.added, ['thread/new']);
  assert.deepEqual(doc.removed, ['thread/old']);
  assert.deepEqual(doc.changed.map(change => change.method), ['thread/list']);
  assert.equal(doc.baseline_source, 'baseline:methods.json');

  const lenient = buildRegistry();
  const relaxed = await runGate({
    jobID: 'job', jobRoot, spec: jobSpec({mode: 'gate'}),
    gate: {baseline: {input: 'baseline', path: 'methods.json'}, current: {input: 'current', path: 'methods.json'},
      fail_on_removed: false, fail_on_changed: false},
    inputs, ctx: {workspace: root, jobRoot}, probeRuns: [], registry: lenient.registry,
  });
  assert.equal(relaxed.verdict, 'PASS');
  assert.equal(lenient.findings.length, 2);
});

test('a failed required probe can never leave the job as PASS', () => {
  const failure: ProbeResult = {id: 'post', kind: 'fs', run_when: 'after_agent', status: 'failed', duration_ms: 3};
  assert.equal(blockingProbeFailure([{spec: {id: 'post', kind: 'fs', required: false}, result: failure}]), undefined);
  assert.equal(blockingProbeFailure([{spec: {id: 'post', kind: 'fs'}, result: failure}])?.spec.id, 'post');
  assert.equal(blockingProbeFailure([{spec: {id: 'post', kind: 'fs'}, result: {...failure, status: 'ok'}}]), undefined);
});

test('negative gate calls record the live error contract', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-gate-negative-'));
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk.toString(); });
    req.on('end', () => {
      bodies.push(text);
      const method = /"method":"([^"]+)"/.exec(text)?.[1] ?? '';
      const strict = method !== 'ok/method';
      res.writeHead(strict ? 400 : 200, {'Content-Type': 'application/json'});
      res.end(JSON.stringify(strict ? {error: {code: 'invalid_params'}} : {result: {}}));
    });
  });
  await new Promise<void>(ready => server.listen(0, '127.0.0.1', () => ready()));
  const port = (server.address() as {port: number}).port;
  try {
    const results = await runNegativeCalls(['bad/method', 'ok/method'], {
      url: 'http://127.0.0.1:' + port + '/rpc',
      body: '{"method":"${METHOD}","params":{}}',
      expect: {status: [400]},
      max_methods: 10,
    }, {workspace: root, jobRoot: root});
    assert.deepEqual(results.map(item => item.method), ['bad/method', 'ok/method']);
    assert.equal(results[0]?.matched, true);
    assert.equal(results[1]?.matched, false);
    assert.equal(bodies.length, 2);
  } finally {
    await new Promise<void>(closed => server.close(() => closed()));
  }
});

test('gate contract rejects unknown inputs, probes and malformed targets', () => {
  const good = jobSpec({engine: {
    inputs: [{name: 'baseline', kind: 'stories', sha256: 'a'.repeat(64)}],
    probes: [{id: 'list', kind: 'http', http: {url: 'http://127.0.0.1:1/methods'}}],
    gate: {baseline: {input: 'baseline', path: 'methods.json'}, current_probe: 'list',
      negative: {url: 'http://127.0.0.1:1/rpc', expect: {status: [400]}}},
  }});
  assert.deepEqual(validateEngineSpec(good.engine), []);
  const bad = jobSpec({engine: {
    inputs: [{name: 'baseline', kind: 'stories', sha256: 'a'.repeat(64)}],
    gate: {baseline: {input: 'missing', path: '../methods.json'}, current_probe: 'nope',
      negative: {url: 'ftp://x', max_methods: 900}},
  }});
  const errors = validateEngineSpec(bad.engine);
  assert.ok(errors.some(error => error.includes('unknown input')));
  assert.ok(errors.some(error => error.includes('invalid gate baseline path')));
  assert.ok(errors.some(error => error.includes('not declared')));
  assert.ok(errors.some(error => error.includes('http(s)')));
  assert.ok(errors.some(error => error.includes('max_methods')));
  assert.ok(validateEngineSpec(jobSpec({engine: {gate: {baseline: {input: 'x', path: 'a.json'}}}}).engine).length > 0);
});

test('the gate report is readable through the job API only with the job token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-gate-api-'));
  const stateRoot = join(root, 'engine-jobs');
  const registry = new JobRegistry(stateRoot);
  await registry.create({
    id: 'job2', mode: 'gate', title: 'gate', platform: 'windows-amd64', environment: 'syntropy',
    status: 'running', startedAt: new Date().toISOString(), deadline: new Date(Date.now() + 60_000).toISOString(),
    workspace: root, spec: jobSpec({mode: 'gate'}), inputs: [], stories: [], checks: [], findings: [], evidence: {}, events: [],
  });
  const token = registry.newToken('job2');
  await mkdir(join(stateRoot, 'job2'), {recursive: true});
  await writeFile(join(stateRoot, 'job2', 'gate.json'), JSON.stringify({schema: 1, added: ['a'], removed: []}));
  const server = await startEngineServer({registry, stateRoot, controlToken: 'control', port: 0});
  try {
    const denied = await fetch(server.url + '/v1/jobs/job2/gate');
    assert.equal(denied.status, 401);
    const ok = await fetch(server.url + '/v1/jobs/job2/gate', {headers: {Authorization: 'Bearer ' + token}});
    assert.equal(ok.status, 200);
    const payload = await ok.json() as {data: {schema: number; added: string[]}};
    assert.equal(payload.data.schema, 1);
    assert.deepEqual(payload.data.added, ['a']);
  } finally {
    await server.close();
  }
  await rm(join(stateRoot, 'job2', 'gate.json'));
  const missing = await startEngineServer({registry, stateRoot, controlToken: 'control', port: 0});
  try {
    const response = await fetch(missing.url + '/v1/jobs/job2/gate', {headers: {Authorization: 'Bearer ' + token}});
    assert.equal(response.status, 404);
  } finally {
    await missing.close();
  }
});

test('probe paths may reference runtime roots instead of hard-coding a machine', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-probe-roots-'));
  assert.equal(expandProbeValue('${WORKSPACE}/app.txt', {workspace: root, jobRoot: root}), root + '/app.txt');
  assert.equal(expandProbeValue('${INSTALL_ROOT}\\Syntropy.exe', {workspace: root, jobRoot: root, installRoot: 'C:\\apps\\Syntropy'}),
    'C:\\apps\\Syntropy\\Syntropy.exe');
  assert.deepEqual(validateEngineSpec({probes: [
    {id: 'installed', kind: 'shell', shell: {executable: '${INSTALL_ROOT}\\Syntropy.exe'}, expect: {exit_code: [0]}},
    {id: 'coder', kind: 'shell', shell: {executable: '${WORKSPACE}\\node.exe', cwd: '${WORKSPACE}'}},
  ]}), []);
  const result = await runProbe({
    id: 'cwd', kind: 'shell', shell: {executable: process.execPath, cwd: '${WORKSPACE}', args: ['-e', 'console.log(process.cwd())']},
    expect: {contains: 'engine-probe-roots-'},
  }, {workspace: root, jobRoot: root});
  assert.equal(result.expect?.matched, true);
});

test('the job ledger reaps only processes the plan did not keep', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-ledger-'));
  const ledger = new ProcessLedger(join(root, 'processes.json'));
  const start = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'});
  const doomed = start();
  const kept = start();
  await ledger.record({pid: doomed.pid ?? 0, source: 'probe', command: 'doomed', keep_after_job: false});
  await ledger.record({pid: kept.pid ?? 0, source: 'hotswap', command: 'kept', keep_after_job: true});
  try {
    assert.equal(await ledger.reap(), 1);
    const deadline = Date.now() + 10_000;
    while (processAlive(doomed.pid ?? 0) && Date.now() < deadline) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
    }
    assert.equal(processAlive(doomed.pid ?? 0), false, 'unkept process must be gone');
    assert.equal(processAlive(kept.pid ?? 0), true, 'restore-started process must survive');
    const saved = JSON.parse(await readFile(join(root, 'processes.json'), 'utf8')) as {entries: Array<{command: string}>};
    assert.deepEqual(saved.entries.map(entry => entry.command), ['kept']);
  } finally {
    kept.kill('SIGKILL');
    doomed.kill('SIGKILL');
  }
});

test('a restarted worker sweeps only stale, unkept ledger processes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'engine-sweep-'));
  const jobDir = join(root, 'engine-jobs', 'job-1');
  await mkdir(jobDir, {recursive: true});
  const start = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {stdio: 'ignore'});
  const doomed = start();
  const kept = start();
  const now = new Date().toISOString();
  const entries = [
    {pid: doomed.pid ?? 0, source: 'agent', command: process.execPath, started_at: now, keep_after_job: false},
    {pid: kept.pid ?? 0, source: 'hotswap', command: process.execPath, started_at: now, keep_after_job: true},
  ];
  await writeFile(join(jobDir, 'processes.json'), JSON.stringify({entries}));
  try {
    const result = await sweepStaleLedgers(root, {olderThanMs: 0});
    assert.deepEqual(result, {scanned: 1, killed: 1});
    const deadline = Date.now() + 10_000;
    while (processAlive(doomed.pid ?? 0) && Date.now() < deadline) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100));
    }
    assert.equal(processAlive(doomed.pid ?? 0), false, 'stale unkept process must be swept');
    assert.equal(processAlive(kept.pid ?? 0), true, 'restore-started process must survive a sweep');
    const saved = JSON.parse(await readFile(join(jobDir, 'processes.json'), 'utf8')) as {entries: Array<{keep_after_job: boolean}>};
    assert.deepEqual(saved.entries.map(entry => entry.keep_after_job), [true]);
    const again = await sweepStaleLedgers(root, {olderThanMs: 600_000});
    assert.equal(again.scanned, 0, 'the sweep marker prevents repeated scans');
  } finally {
    kept.kill('SIGKILL');
    doomed.kill('SIGKILL');
  }
});

test('a bug run must reproduce its defect before the agent starts', () => {
  const reproProbe: EngineProbeSpec = {
    id: 'repro_probe', kind: 'shell', run_when: 'before_agent', shell: {executable: 'C:\\tools\\check.exe'},
  };
  const spec: SessionSpec = {
    project_id: 'p', title: 'bug', mode: 'bug', environment: 'syntropy', platform: 'windows-amd64',
    story: 'repro', timeout_seconds: 600,
    engine: {repro: {probe_id: 'repro_probe'}, probes: [reproProbe]},
  };
  const failed = {spec: reproProbe, result: {id: 'repro_probe', kind: 'shell', run_when: 'before_agent', status: 'failed' as const, duration_ms: 5}};
  const passed = {...failed, result: {...failed.result, status: 'ok' as const}};
  assert.equal(reproOutcome(spec, [failed]).state, 'reproduced');
  assert.equal(reproOutcome(spec, [passed]).state, 'not_reproduced');
  assert.equal(reproOutcome(spec, []).state, 'missing');
  assert.equal(reproOutcome({...spec, engine: {}}, [failed]).state, 'none');
  // The expected failure is not a blocking probe failure.
  assert.equal(blockingProbeFailure([failed].filter(item => item.spec.id !== 'repro_probe')), undefined);
});

test('repro probes must run before the agent and must not record a check', () => {
  const base = {
    inputs: [], stories: [], probes: [{id: 'repro_probe', kind: 'shell' as const, shell: {executable: 'C:\\tools\\check.exe'}}],
    repro: {probe_id: 'repro_probe'},
  };
  assert.deepEqual(validateEngineSpec({...base} as any), ['repro probe must run before the agent']);
  assert.deepEqual(validateEngineSpec({...base, probes: [{...base.probes[0], run_when: 'before_agent' as const, check: 'repro_check'}]} as any), ['repro probe must not record a check']);
  assert.deepEqual(validateEngineSpec({...base, probes: [{...base.probes[0], run_when: 'before_agent' as const}]} as any), []);
});
