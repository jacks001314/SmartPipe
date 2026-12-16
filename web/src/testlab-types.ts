export interface DesktopSpec {
 project_id:string;source_sha:string;artifact_sha256:string;scenario:string;
 scenario_version:string;platform:string;required_checks:string[];
}
export interface DesktopRun {
 id:string;spec:DesktopSpec;status:string;created_at:string;finished_at?:string;
 report?:{checks:Array<{id:string;status:string;evidence:string}>};
}
export interface DesktopMachine {
 id:string;platform:string;enabled:boolean;generation:number;run_id:string;
 lease_until?:string;last_seen?:string;
}

export type TestMode = "story" | "bug" | "explore" | "hotswap" | "gate";

export interface EngineInputSpec {
 name:string;kind:"workspace"|"artifacts"|"stories"|"hotswap"|"file";
 sha256:string;bytes?:number;unpack?:"tar.gz"|"zip"|"none";target?:string;
}

export interface EngineSpec {
 inputs?:EngineInputSpec[];
 stories?:Array<{input:string;path:string;title?:string;required_checks?:string[]}>;
 hotswap?:{input:string;path:string;restore_policy?:"always"|"on_failure"|"never"};
 agent?:{command?:string;model?:string;sandbox?:string;args?:string[];extra_args?:string[];timeout_seconds?:number};
 probes?:EngineProbeSpec[];
 env?:Record<string,string>;
 workdir?:string;
}

export type ProbeKind = "shell" | "http" | "fs" | "ui";
export type ProbeRunWhen = "before_agent" | "on_demand" | "after_agent";

/** Exact conditions: every field that is set must hold. There is no score. */
export interface ProbeExpect {
 exit_code?:number[];
 status?:number[];
 json_path?:string;
 equals?:unknown;
 matches?:string;
 contains?:string;
 at_least?:number;
 exists?:boolean;
}

export interface EngineProbeSpec {
 id:string;
 title?:string;
 kind:ProbeKind;
 run_when?:ProbeRunWhen;
 timeout_ms?:number;
 required?:boolean;
 /** Check id this probe's result is recorded under. */
 check?:string;
 expect?:ProbeExpect;
 shell?:{executable:string;args?:string[];cwd?:string;env?:Record<string,string>};
 http?:{url:string;method?:string;headers?:Record<string,string>;body?:string};
 fs?:{path:string};
 ui?:{title?:string;full_screen?:boolean};
}

export interface TestStory {
 id:string;project_id:string;slug:string;title:string;body:string;mode:TestMode;
 environment:string;platform:string;required_checks:string[];tags:string[];
 events:TestStoryEvent[];probes?:EngineProbeSpec[];
 repro_probe_id?:string;
 timeout_seconds:number;created_at?:string;updated_at?:string;
}

export interface StoryCheckCoverage { id:string; events:string[]; probes:string[]; covered:boolean }

export interface StoryEventCoverage { id:string; method:string; probe_id?:string; deterministic:boolean }

export interface StoryCoverage {
 slug:string; mode:string; ok:boolean;
 checks:StoryCheckCoverage[]; events:StoryEventCoverage[];
 unused_probes:string[]; warnings:string[];
}

export interface TestBatch { id:string; project_id:string; strategy:string; created_at:string }

export type StoryTriggerKind = "ui" | "shell" | "http" | "manual";

export interface TestStoryEvent {
 id:string;title:string;trigger?:string;trigger_kind?:StoryTriggerKind;
 method:string;expected?:string;probe_id?:string;
}

export interface SessionCheck {
 id:string;status:"PASS"|"FAIL"|"BLOCKED"|"SKIPPED";evidence?:string;note?:string;updated_at?:string;
}

export interface SessionFinding {
 id:string;severity:"blocker"|"critical"|"major"|"minor"|"info";
 status?:string;title:string;detail?:string;repro?:string;expected?:string;actual?:string;
 evidence?:string[];check_ref?:string;
}

export interface SessionSpec {
 project_id:string;title:string;kind?:string;mode?:TestMode;environment:string;platform:string;
 story_ref?:string;story?:string;required_checks?:string[];events?:TestStoryEvent[];
 timeout_seconds:number;engine?:EngineSpec;
}

export interface TestSession {
 id:string;spec:SessionSpec;status:string;machine_id?:string;verdict?:string;summary?:string;
 checks?:SessionCheck[];findings?:SessionFinding[];
 created_at:string;started_at?:string;finished_at?:string;deadline?:string;
}

export interface TestSessionInput {
 name:string;kind:string;sha256:string;mime_type:string;bytes:number;
}

export interface SessionEvent {
 seq:number;kind:string;message:string;at:string;
}

export interface SessionEvidence {
 sha256:string;mime_type:string;bytes:number;
}

/** The facts the engine writes to jobRoot/report.json and uploads as evidence. */
export interface EngineFileFingerprint {
 root:string;
 version?:string;
 files:Record<string,string>;
 skipped?:string[];
}

export interface EngineProbeReport {
 id:string;
 kind:string;
 title?:string;
 run_when?:string;
  check?:string;
 status:"ok"|"failed"|"skipped";
 duration_ms:number;
 exit_code?:number;
 http_status?:number;
 expect?:{matched?:boolean;detail?:string};
 output_sha256?:string;
 error?:string;
}

export interface EngineReport {
 schema:1;
 job:string;
 mode:string;
 title:string;
 status:string;
 verdict?:string;
 environment:string;
 platform:string;
 started_at:string;
 finished_at:string;
 inputs:Array<{name:string;kind:string;sha256:string;bytes:number}>;
 fingerprint:{before:EngineFileFingerprint|null;after:EngineFileFingerprint|null};
 probes:EngineProbeReport[];
 checks:SessionCheck[];
 hotswap:{plan:string;restored:boolean;steps:number}|null;
}

/** jobRoot/gate.json: the contract matrix written by mode=gate. */
export interface GateReport {
 schema:1;
 baseline:number;current:number;unchanged:number;
 added:string[];removed:string[];
 changed:Array<{method:string;before:string;after:string}>;
 baseline_source:string;current_source:string;
 negative?:Array<{method:string;status?:number;matched?:boolean;detail?:string;error?:string}>;
 started_at:string;finished_at:string;
}
