import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeSanitize from "rehype-sanitize";
import { api, getToken } from "../api";
import type { Notify } from "../App";
import { Pager, usePaging } from "../components/Pager";
import type { Project } from "../types";
import type {
  EngineProbeSpec,
  EngineReport,
  GateReport,
  SessionEvent,
  SessionEvidence,
  SessionFinding,
  TestSession,
  TestSessionInput,
  TestStoryEvent,
  TestStory,
  TestMode,
  StoryTriggerKind,
  StoryCoverage,
  TestBatch,
} from "../testlab-types";

type DraftEvent = {
  id: string;
  title: string;
  trigger_kind: StoryTriggerKind;
  trigger: string;
  method: string;
  expected: string;
  probe_id: string;
};

type Draft = {
  id?: string;
  project_id: string;
  slug: string;
  title: string;
  body: string;
  mode: TestMode;
  environment: string;
  platform: string;
  checks: string;
  tags: string;
  events: DraftEvent[];
  probes: string;
  repro_probe_id: string;
  timeout_seconds: number;
};

const MODES: TestMode[] = ["story", "bug", "explore", "hotswap", "gate"];
const PLATFORMS = ["windows-amd64", "darwin-arm64", "darwin-amd64", "linux-amd64"];
const TRIGGER_KINDS: StoryTriggerKind[] = ["ui", "shell", "http", "manual"];

function toDraftEvent(event: TestStoryEvent): DraftEvent {
  return {
    id: event.id,
    title: event.title,
    trigger_kind: event.trigger_kind ?? "ui",
    trigger: event.trigger ?? "",
    method: event.method,
    expected: event.expected ?? "",
    probe_id: event.probe_id ?? "",
  };
}

function emptyEvent(): DraftEvent {
  return { id: "", title: "", trigger_kind: "ui", trigger: "", method: "", expected: "", probe_id: "" };
}

function slugify(value: string): string {
  return value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

function toDraft(story: TestStory): Draft {
  return {
    id: story.id,
    project_id: story.project_id,
    slug: story.slug,
    title: story.title,
    body: story.body,
    mode: story.mode,
    environment: story.environment,
    platform: story.platform,
    checks: story.required_checks.join(", "),
    tags: story.tags.join(", "),
    events: (story.events ?? []).map(toDraftEvent),
    probes: (story.probes ?? []).length ? JSON.stringify(story.probes, null, 2) : "",
    repro_probe_id: story.repro_probe_id ?? "",
    timeout_seconds: story.timeout_seconds || 1800,
  };
}

function emptyDraft(projectId: string): Draft {
  return {
    project_id: projectId, slug: "", title: "", body: "",
    mode: "story", environment: "syntropy", platform: "windows-amd64",
    checks: "", tags: "", events: [], probes: "", repro_probe_id: "", timeout_seconds: 1800,
  };
}

function emptyBugDraft(projectId: string): Draft {
  const shell = (command: string, check?: string) => ({
    id: check ?? "repro_probe",
    title: check ? "修复后验证探针" : "缺陷复现探针（应先失败）",
    kind: "shell",
    run_when: check ? "after_agent" : "before_agent",
    timeout_ms: 30000,
    ...(check ? {check} : {}),
    shell: {
      executable: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", command],
    },
    expect: {exit_code: [0]},
  });
  return {
    ...emptyDraft(projectId),
    title: "缺陷复现：",
    mode: "bug",
    checks: "fix_verified",
    repro_probe_id: "repro_probe",
    probes: JSON.stringify([shell("exit 1"), shell("exit 0", "fix_verified")], null, 2),
    body: "# 缺陷复现\n\n## 现象\n\n## 复现步骤\n1. \n\n## 预期\n\n## 修复后验证\n",
  };
}

function splitList(value: string): string[] {
  return value.split(/[\s,，]+/).map(item => item.trim()).filter(Boolean);
}

const PROBE_KINDS = ["shell", "http", "fs", "ui"];
const PROBE_RUN_WHEN = ["before_agent", "on_demand", "after_agent"];
const ROOT_PREFIX = /^\$\{(WORKSPACE|JOB_ROOT|INSTALL_ROOT)\}[\\/]/i;

function looksAbsolute(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\") || /^[a-zA-Z]:[\\/]/.test(value) || ROOT_PREFIX.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Probes are exact facts, so the console refuses to save a probe the engine
 * could not execute. The server re-validates with the same rules.
 */
function parseProbes(text: string): { probes: EngineProbeSpec[]; error?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { probes: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { probes: [], error: "探针必须是合法 JSON（数组，或包含 probes 数组的对象）" };
  }
  const list = Array.isArray(parsed) ? parsed : isPlainObject(parsed) ? parsed.probes : undefined;
  if (!Array.isArray(list)) return { probes: [], error: "探针 JSON 必须是数组，或形如 {\"probes\": [...]}" };
  if (list.length > 32) return { probes: [], error: "探针最多 32 条" };
  const ids = new Set<string>();
  for (const raw of list) {
    if (!isPlainObject(raw)) return { probes: [], error: "每条探针都必须是对象" };
    const id = typeof raw.id === "string" ? raw.id : "";
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) return { probes: [], error: "探针 ID 只能用小写字母、数字、- 和 _：" + (id || "(空)") };
    if (ids.has(id)) return { probes: [], error: "探针 ID 不能重复：" + id };
    ids.add(id);
    const kind = typeof raw.kind === "string" ? raw.kind : "";
    if (!PROBE_KINDS.includes(kind)) return { probes: [], error: "探针 " + id + " 的 kind 必须是 shell/http/fs/ui" };
    if (raw.run_when !== undefined && !PROBE_RUN_WHEN.includes(String(raw.run_when))) {
      return { probes: [], error: "探针 " + id + " 的 run_when 必须是 before_agent/on_demand/after_agent" };
    }
    if (raw.timeout_ms !== undefined && (!Number.isInteger(raw.timeout_ms) || (raw.timeout_ms as number) < 100 || (raw.timeout_ms as number) > 600_000)) {
      return { probes: [], error: "探针 " + id + " 的 timeout_ms 必须在 100..600000 之间" };
    }
    if (raw.check !== undefined && !/^[a-zA-Z0-9_.-]{1,80}$/.test(String(raw.check))) {
      return { probes: [], error: "探针 " + id + " 的 check 不是合法检查项 ID" };
    }
    if (raw.expect !== undefined && (!isPlainObject(raw.expect) || Object.keys(raw.expect).length === 0)) {
      return { probes: [], error: "探针 " + id + " 的 expect 不能为空对象" };
    }
    if (kind === "shell") {
      const shell = isPlainObject(raw.shell) ? raw.shell : {};
      if (typeof shell.executable !== "string" || !looksAbsolute(shell.executable)) {
        return { probes: [], error: "探针 " + id + " 的 shell.executable 必须是绝对路径或用 ${WORKSPACE}/${INSTALL_ROOT} 开头" };
      }
    }
    if (kind === "http") {
      const http = isPlainObject(raw.http) ? raw.http : {};
      if (typeof http.url !== "string" || !/^https?:\/\//i.test(http.url)) {
        return { probes: [], error: "探针 " + id + " 的 http.url 必须以 http:// 或 https:// 开头" };
      }
    }
    if (kind === "fs") {
      const fsSpec = isPlainObject(raw.fs) ? raw.fs : {};
      if (typeof fsSpec.path !== "string" || !fsSpec.path.trim()) {
        return { probes: [], error: "探针 " + id + " 需要 fs.path" };
      }
    }
  }
  return { probes: list as EngineProbeSpec[] };
}

function statusClass(status?: string): string {
  switch (status) {
    case "PASS": return "chip ok";
    case "FAIL": return "chip bad";
    case "BLOCKED": return "chip warn";
    case "RUNNING": return "chip";
    case "QUEUED": return "chip";
    default: return "chip";
  }
}

function severityClass(severity: string): string {
  if (severity === "blocker" || severity === "critical") return "chip bad";
  if (severity === "major") return "chip warn";
  return "chip";
}

/** Files whose sha256 differs between the pre- and post-job fingerprint. */
function changedFiles(report: EngineReport): string[] {
  const before = report.fingerprint.before?.files ?? {};
  const after = report.fingerprint.after?.files ?? {};
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(name => before[name] !== after[name])
    .sort();
}

/** One row per probe: which check it feeds and which story events rely on it. */
function probeMatrix(probesText: string, events: DraftEvent[]) {
  const parsed = parseProbes(probesText);
  return (parsed.probes ?? []).map(probe => ({
    id: probe.id,
    runWhen: probe.run_when ?? "on_demand",
    check: probe.check ?? "",
    events: events.filter(event => event.probe_id === probe.id).map(event => event.id),
  }));
}

const TERMINAL_STATUSES = ["PASS", "FAIL", "BLOCKED", "CANCELLED"];

/** Sessions remember their story as `test-story:<id>`; the batch view needs the id back. */
function storyIDOf(session: TestSession): string {
  const ref = session.spec.story_ref ?? "";
  return ref.startsWith("test-story:") ? ref.slice("test-story:".length) : "";
}

/** 内网 HTTP 部署没有 navigator.clipboard，退回 textarea + execCommand。 */
async function writeClipboard(text: string) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  try {
    if (!document.execCommand("copy")) throw new Error("copy failed");
  } finally {
    document.body.removeChild(area);
  }
}

type TestStoriesProps = {
  notify: Notify;
  storyId?: string;
  storyEdit?: boolean;
  sessionId?: string;
  onOpenStory: (id: string) => void;
  onEditStory: (id: string) => void;
  onNewStory: (kind: "story" | "bug") => void;
  onOpenSession: (id: string) => void;
  onBack: () => void;
};

export function TestStoriesPage(props: TestStoriesProps) {
  const { notify, storyId, storyEdit = false, sessionId, onOpenStory, onEditStory, onNewStory, onOpenSession, onBack } = props;
  const [projects, setProjects] = useState<Project[]>([]);
  const [projectId, setProjectId] = useState("");
  const [query, setQuery] = useState("");
  const [stories, setStories] = useState<TestStory[]>([]);
  const [sessions, setSessions] = useState<TestSession[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [coverage, setCoverage] = useState<StoryCoverage | null>(null);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<TestSession | null>(null);
  const [detailInputs, setDetailInputs] = useState<TestSessionInput[]>([]);
  const [detailEvents, setDetailEvents] = useState<SessionEvent[]>([]);
  const [detailEvidence, setDetailEvidence] = useState<SessionEvidence[]>([]);
  const [detailReport, setDetailReport] = useState<EngineReport | null>(null);
  const [detailGate, setDetailGate] = useState<GateReport | null>(null);
  const [evidencePreview, setEvidencePreview] = useState<{ url: string; label: string } | null>(null);
  const [viewing, setViewing] = useState<TestStory | null>(null);
  const [viewingCoverage, setViewingCoverage] = useState<StoryCoverage | null>(null);
  const [runTarget, setRunTarget] = useState<TestStory | null>(null);
  const [runSelection, setRunSelection] = useState<string[]>([]);
  const [importResult, setImportResult] = useState<Array<{ slug: string; action: string; error?: string }>>([]);
  const [selectedStoryIDs, setSelectedStoryIDs] = useState<string[]>([]);
  const [batchResult, setBatchResult] = useState<Array<{ story_id: string; session_id?: string; error?: string }>>([]);
  const [batchStrategy, setBatchStrategy] = useState<"all" | "fail_fast">("all");
  const [batchID, setBatchID] = useState("");
  const [batchDetail, setBatchDetail] = useState<{ batch: TestBatch; sessions: TestSession[] } | null>(null);
  const [detailImages, setDetailImages] = useState<Array<{ sha: string; url: string }>>([]);
  const [storyPage, setStoryPage] = useState(1);
  const [storyPageSize, setStoryPageSize] = useState(10);
  const [sessionPage, setSessionPage] = useState(1);
  const [sessionPageSize, setSessionPageSize] = useState(8);
  const [sessionTotal, setSessionTotal] = useState(0);
  const [eventQuery, setEventQuery] = useState("");
  const [eventKind, setEventKind] = useState("");
  const [eventsExpanded, setEventsExpanded] = useState(false);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const dirRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    dirRef.current?.setAttribute("webkitdirectory", "");
  }, []);

  const loadStories = useCallback(async (project = projectId, q = query) => {
    const items = await api.listTestStories(project, q);
    setStories(items);
    setSelectedStoryIDs(current => current.filter(id => items.some(story => story.id === id)));
  }, [projectId, query]);

  const loadSessions = useCallback(async (project: string, page: number, size: number) => {
    if (!project) {
      setSessions([]);
      setSessionTotal(0);
      return;
    }
    const result = await api.listTestSessionsPage(project, size, (page - 1) * size);
    setSessions(result.items);
    setSessionTotal(result.total);
    const pages = Math.max(1, Math.ceil(result.total / size));
    if (page > pages) setSessionPage(pages);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const list = await api.listProjects();
        if (cancelled) return;
        setProjects(list);
        setProjectId(current => current || list[0]?.id || "");
      } catch (e) {
        setError(e instanceof Error ? e.message : "读取项目失败");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!projectId) return;
    setStoryPage(1);
    setSessionPage(1);
    setBusy(true);
    void (async () => {
      try {
        await loadStories(projectId, "");
        setError("");
      } catch (e) {
        setError(e instanceof Error ? e.message : "读取故事失败");
      } finally {
        setBusy(false);
      }
    })();
  }, [projectId, loadStories]);

  // 会话列表走服务端分页：翻页/改每页条数都重新取当前页。
  useEffect(() => {
    if (!projectId) return;
    void loadSessions(projectId, sessionPage, sessionPageSize).catch(e => {
      setError(e instanceof Error ? e.message : "读取会话失败");
    });
  }, [projectId, sessionPage, sessionPageSize, loadSessions]);

  useEffect(() => {
    if (!projectId || storyId || sessionId) return;
    const timer = setInterval(() => {
      void loadSessions(projectId, sessionPage, sessionPageSize).catch(() => undefined);
    }, 8000);
    return () => clearInterval(timer);
  }, [projectId, storyId, sessionId, sessionPage, sessionPageSize, loadSessions]);

  // 深链接：编辑器按 id 拉故事；新建用 new / new-bug 作占位 id。
  useEffect(() => {
    if (!storyId) {
      setDraft(null);
      setViewing(null);
      setViewingCoverage(null);
      return;
    }
    if (storyId === "new" || storyId === "new-bug") {
      if (!projectId) return;
      setViewing(null);
      setCoverage(null);
      setDraft(storyId === "new-bug" ? emptyBugDraft(projectId) : emptyDraft(projectId));
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const story = await api.getTestStory(storyId);
        if (cancelled) return;
        if (storyEdit) {
          setCoverage(null);
          setDraft(toDraft(story));
          return;
        }
        setDraft(null);
        setViewing(story);
        setViewingCoverage(null);
        try {
          const report = await api.validateTestStory(story.id);
          if (!cancelled) setViewingCoverage(report);
        } catch {
          // 覆盖率徽标是提示信息，校验失败不影响查看。
        }
      } catch (e) {
        if (!cancelled) notify(e instanceof Error ? e.message : "读取故事失败", "error");
      }
    })();
    return () => { cancelled = true; };
  }, [storyId, storyEdit, projectId, notify]);

  // 深链接：会话详情自己拉齐检查项、事件与证据。
  useEffect(() => {
    setEventQuery("");
    setEventKind("");
    setEventsExpanded(false);
    if (!sessionId) {
      setDetail(null);
      setDetailReport(null);
      setDetailGate(null);
      return;
    }
    void loadSessionDetail(sessionId);
  }, [sessionId]);

  async function refresh() {
    setBusy(true);
    try {
      await Promise.all([loadStories(projectId, query), loadSessions(projectId, 1, sessionPageSize)]);
      setStoryPage(1);
      setSessionPage(1);
    } catch (e) {
      notify(e instanceof Error ? e.message : "刷新失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function copyEvents() {
    const text = filteredEvents
      .map(event => new Date(event.at).toISOString() + " [" + event.kind + "] " + event.message)
      .join("\n");
    try {
      await writeClipboard(text);
      notify("已复制 " + filteredEvents.length + " 条事件");
    } catch {
      notify("复制失败，请手动选择文本", "error");
    }
  }

  async function save() {
    if (!draft) return;
    if (!draft.title.trim() || !draft.body.trim()) {
      notify("标题和故事正文不能为空", "error");
      return;
    }
    setBusy(true);
    try {
      const parsedProbes = parseProbes(draft.probes);
      if (parsedProbes.error) {
        notify(parsedProbes.error, "error");
        return;
      }
      const events = draft.events
        .map((event, index) => ({
          id: event.id.trim() || slugify(event.title) || "event-" + (index + 1),
          title: event.title.trim(),
          trigger_kind: event.trigger_kind,
          trigger: event.trigger.trim(),
          method: event.method.trim() || event.id.trim() || slugify(event.title) || "event-" + (index + 1),
          expected: event.expected.trim(),
          ...(event.probe_id.trim() ? { probe_id: event.probe_id.trim() } : {}),
        }))
        .filter(event => event.title || event.trigger || event.id || event.method);
      for (const event of events) {
        if (!event.title) {
          notify("每个事件都需要标题", "error");
          return;
        }
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(event.id)) {
          notify("事件 ID 只能用小写字母、数字、- 和 _：" + (event.id || event.title), "error");
          return;
        }
        if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(event.method)) {
          notify("测试方法 ID 只能包含字母、数字、_ . -：" + event.method, "error");
          return;
        }
      }
      const eventIDs = events.map(event => event.id);
      const eventMethods = events.map(event => event.method);
      if (new Set(eventIDs).size !== eventIDs.length) {
        notify("事件 ID 不能重复", "error");
        return;
      }
      if (new Set(eventMethods).size !== eventMethods.length) {
        notify("测试方法 ID 不能重复", "error");
        return;
      }
      const probeIDs = new Set(parsedProbes.probes.map(probe => probe.id));
      for (const event of events) {
        if (event.probe_id && !probeIDs.has(event.probe_id)) {
          notify("事件「" + event.id + "」引用了不存在的探针：" + event.probe_id, "error");
          return;
        }
      }
      const reproID = draft.repro_probe_id.trim();
      if (reproID && draft.mode !== "bug") {
        notify("只有 bug 模式可以设置复现探针", "error");
        return;
      }
      if (reproID) {
        const repro = parsedProbes.probes.find(probe => probe.id === reproID);
        if (!repro) {
          notify("复现探针不存在：" + reproID, "error");
          return;
        }
        if ((repro.run_when ?? "on_demand") !== "before_agent") {
          notify("复现探针必须声明 run_when: before_agent", "error");
          return;
        }
        if (repro.check) {
          notify("复现探针不能绑定 check（它预期失败，不能当作检查项）", "error");
          return;
        }
      }
      const body = {
        project_id: draft.project_id,
        slug: draft.slug.trim() || draft.title.trim(),
        title: draft.title.trim(),
        body: draft.body,
        mode: draft.mode,
        environment: draft.environment.trim() || "syntropy",
        platform: draft.platform,
        required_checks: [...new Set([...splitList(draft.checks), ...eventMethods])],
        tags: splitList(draft.tags),
        events,
        probes: parsedProbes.probes,
        repro_probe_id: reproID,
        timeout_seconds: draft.timeout_seconds,
      };
      // Validate the exact payload before storing it: a story whose checks
      // cannot be proven is still saved, but the gap is visible immediately.
      let report: StoryCoverage | null = null;
      try {
        report = await api.validateTestStoryDraft(body);
      } catch {
        report = null;
      }
      setCoverage(report);
      const saved = draft.id
        ? await api.updateTestStory(draft.id, body)
        : await api.createTestStory(body);
      setDraft(toDraft(saved));
      await loadStories();
      notify(report && !report.ok ? "故事已保存，但覆盖校验未通过（见覆盖校验）" : "故事已保存",
        report && !report.ok ? "error" : "ok");
      // 保存后回到详情页，编辑态只在用户明确点“编辑”时停留。
      onOpenStory(saved.id);
    } catch (e) {
      notify(e instanceof Error ? e.message : "保存失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function validateStory() {
    if (!draft?.id) {
      notify("请先保存故事，再校验覆盖情况", "error");
      return;
    }
    setBusy(true);
    try {
      setCoverage(await api.validateTestStory(draft.id));
    } catch (e) {
      notify(e instanceof Error ? e.message : "校验失败", "error");
    } finally {
      setBusy(false);
    }
  }

  function openRun(story: TestStory) {
    setRunTarget(story);
    setRunSelection((story.events ?? []).map(event => event.id));
  }

  function updateDraftEvent(index: number, patch: Partial<DraftEvent>) {
    setDraft(current => current
      ? { ...current, events: current.events.map((event, i) => i === index ? { ...event, ...patch } : event) }
      : current);
  }

  function removeDraftEvent(index: number) {
    setDraft(current => current ? { ...current, events: current.events.filter((_, i) => i !== index) } : current);
  }

  async function remove(story: TestStory) {
    if (!window.confirm("删除故事「" + story.title + "」？已触发的测试记录不受影响。")) return;
    setBusy(true);
    try {
      await api.deleteTestStory(story.id);
      if (draft?.id === story.id) setDraft(null);
      if (viewing?.id === story.id) onBack();
      await loadStories();
      notify("故事已删除");
    } catch (e) {
      notify(e instanceof Error ? e.message : "删除失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function triggerRun(story: TestStory, eventIDs: string[]) {
    setBusy(true);
    try {
      const result = await api.runTestStory(story.id, {
        environment: story.environment,
        platform: story.platform,
        timeout_seconds: story.timeout_seconds,
        event_ids: eventIDs.length > 0 && eventIDs.length < (story.events ?? []).length ? eventIDs : undefined,
      });
      await loadSessions(projectId, 1, sessionPageSize);
      setSessionPage(1);
      setRunTarget(null);
      notify("已排队：" + result.session.id + (eventIDs.length ? "（" + eventIDs.length + " 个事件）" : "") + "，等待测试机领取");
    } catch (e) {
      notify(e instanceof Error ? e.message : "触发失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function importFiles(files: FileList | null) {
    if (!files?.length || !projectId) return;
    setBusy(true);
    try {
      const storiesToImport: Array<{ filename: string; content: string }> = [];
      for (const file of Array.from(files)) {
        if (!/\.md$/i.test(file.name)) continue;
        const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        storiesToImport.push({ filename: relative, content: await file.text() });
      }
      if (!storiesToImport.length) {
        notify("请选择 Markdown（.md）文件", "error");
        return;
      }
      const result = await api.importTestStories({ project_id: projectId, stories: storiesToImport });
      const ok = result.items.filter(item => item.action === "imported").length;
      setImportResult(result.items);
      await loadStories();
      notify("已导入 " + ok + " 个故事" + (ok < result.items.length ? "，其余被拒绝（见导入结果）" : ""));
    } catch (e) {
      notify(e instanceof Error ? e.message : "导入失败", "error");
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
      if (dirRef.current) dirRef.current.value = "";
    }
  }

  async function loadBatch(id: string) {
    if (!id) return;
    const detail = await api.getTestBatch(id);
    setBatchDetail(detail);
  }

  async function runBatch(storyIDs = selectedStoryIDs, strategy = batchStrategy) {
    if (!storyIDs.length) return;
    if (storyIDs === selectedStoryIDs && !window.confirm(
      "为选中的 " + storyIDs.length + " 个故事各创建一个测试会话？\n策略：" +
      (strategy === "fail_fast" ? "任一故事未通过即取消剩余排队" : "全部执行"))) return;
    setBusy(true);
    try {
      const result = await api.runTestStoriesBatch({ story_ids: storyIDs, strategy });
      setBatchResult(result.items.map(item => ({
        story_id: item.story_id, session_id: item.session?.id, error: item.error,
      })));
      setBatchID(result.batch_id);
      setBatchDetail(null);
      await loadBatch(result.batch_id);
      setSelectedStoryIDs([]);
      await loadSessions(projectId, 1, sessionPageSize);
      setSessionPage(1);
      const failed = result.items.filter(item => item.error).length;
      notify("已排队 " + result.queued + " 个故事" + (failed ? "，" + failed + " 个失败（见批次结果）" : ""));
    } catch (e) {
      notify(e instanceof Error ? e.message : "批量触发失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function loadSessionDetail(id: string) {
    setBusy(true);
    try {
      const [fresh, inputs, events, evidence] = await Promise.all([
        api.getTestSession(id),
        api.listTestSessionInputs(id),
        api.listTestSessionEvents(id),
        api.listTestSessionEvidence(id),
      ]);
      setDetail(fresh);
      setDetailInputs(inputs);
      setDetailEvents(events);
      setDetailEvidence(evidence);
      const docs = await loadJobDocs(id, evidence);
      setDetailReport(docs.report);
      setDetailGate(docs.gate);
    } catch (e) {
      notify(e instanceof Error ? e.message : "读取测试详情失败", "error");
    } finally {
      setBusy(false);
    }
  }

  async function loadJobDocs(sessionID: string, evidence: SessionEvidence[]): Promise<{ report: EngineReport | null; gate: GateReport | null }> {
    const headers: Record<string, string> = {};
    const token = getToken();
    if (token) headers.Authorization = "Bearer " + token;
    let report: EngineReport | null = null;
    let gate: GateReport | null = null;
    for (const item of evidence) {
      if (item.mime_type !== "application/json" || item.bytes > 4 << 20) continue;
      try {
        const response = await fetch("/admin/test-sessions/" + encodeURIComponent(sessionID) + "/evidence/" + item.sha256,
          { headers, credentials: "same-origin" });
        if (!response.ok) continue;
        const doc = await response.json() as Partial<EngineReport & GateReport> & { schema?: number };
        if (!doc || doc.schema !== 1) continue;
        if (!report && typeof doc.job === "string" && Array.isArray(doc.probes)) report = doc as EngineReport;
        if (!gate && Array.isArray(doc.added) && Array.isArray(doc.removed) && Array.isArray(doc.changed)) gate = doc as GateReport;
        if (report && gate) break;
      } catch {
        // Not every JSON evidence is a job document; keep looking.
      }
    }
    return { report, gate };
  }

  const detailID = detail?.id;
  const detailRunning = detail?.status === "RUNNING" || detail?.status === "QUEUED";
  useEffect(() => {
    if (!detailID || !detailRunning) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const [fresh, events, evidence] = await Promise.all([
          api.getTestSession(detailID),
          api.listTestSessionEvents(detailID),
          api.listTestSessionEvidence(detailID),
        ]);
        if (cancelled) return;
        setDetail(current => (current?.id === detailID ? fresh : current));
        setDetailEvents(events);
        setDetailEvidence(evidence);
        if (fresh.status !== "RUNNING" && fresh.status !== "QUEUED") {
          const docs = await loadJobDocs(detailID, evidence);
          if (!cancelled) { setDetailReport(docs.report); setDetailGate(docs.gate); }
        }
      } catch {
        // The next tick retries; a transient poll failure must not close the panel.
      }
    };
    const timer = setInterval(() => void tick(), 5_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [detailID, detailRunning]);

  const batchRunning = (batchDetail?.sessions ?? []).some(session => !TERMINAL_STATUSES.includes(session.status));
  useEffect(() => {
    if (!batchID || !batchRunning) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void api.getTestBatch(batchID)
        .then(next => { if (!cancelled) setBatchDetail(next); })
        .catch(() => undefined);
    }, 4_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [batchID, batchRunning]);

  const evidenceKey = detailEvidence.map(item => item.sha256 + ":" + item.mime_type).join(",");
  useEffect(() => {
    const sessionID = detail?.id;
    const images = detailEvidence.filter(item => item.mime_type.startsWith("image/"));
    if (!sessionID || !images.length) {
      setDetailImages([]);
      return;
    }
    let cancelled = false;
    const created: string[] = [];
    void (async () => {
      const headers: Record<string, string> = {};
      const token = getToken();
      if (token) headers.Authorization = "Bearer " + token;
      const next: Array<{ sha: string; url: string }> = [];
      for (const item of images) {
        try {
          const response = await fetch("/admin/test-sessions/" + encodeURIComponent(sessionID) + "/evidence/" + item.sha256,
            { headers, credentials: "same-origin" });
          if (!response.ok) continue;
          const url = URL.createObjectURL(await response.blob());
          created.push(url);
          next.push({ sha: item.sha256, url });
        } catch {
          // One unreadable image must not hide the rest of the gallery.
        }
      }
      if (cancelled) {
        created.forEach(url => URL.revokeObjectURL(url));
        return;
      }
      setDetailImages(next);
    })();
    return () => { cancelled = true; };
  }, [detail?.id, evidenceKey]);

  async function downloadEvidence(sessionID: string, reference?: string) {
    if (!reference || !/^sha256:[a-f0-9]{64}$/.test(reference)) {
      notify("该检查项没有可下载的证据", "error");
      return;
    }
    try {
      const headers: Record<string, string> = {};
      const token = getToken();
      if (token) headers.Authorization = "Bearer " + token;
      const response = await fetch("/admin/test-sessions/" + encodeURIComponent(sessionID) + "/evidence/" + reference.slice(7),
        { headers, credentials: "same-origin" });
      if (!response.ok) throw new Error("证据下载失败（" + response.status + "）");
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = reference.slice(7);
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      notify(e instanceof Error ? e.message : "下载失败", "error");
    }
  }

  async function previewEvidence(sessionID: string, reference?: string) {
    if (!reference || !/^sha256:[a-f0-9]{64}$/.test(reference)) {
      notify("该检查项没有可预览的证据", "error");
      return;
    }
    try {
      const headers: Record<string, string> = {};
      const token = getToken();
      if (token) headers.Authorization = "Bearer " + token;
      const response = await fetch("/admin/test-sessions/" + encodeURIComponent(sessionID) + "/evidence/" + reference.slice(7),
        { headers, credentials: "same-origin" });
      if (!response.ok) throw new Error("证据读取失败（" + response.status + "）");
      const blob = await response.blob();
      if (!blob.type.startsWith("image/")) {
        notify("该证据不是图片（" + (blob.type || "未知类型") + "），请下载查看", "error");
        return;
      }
      setEvidencePreview(current => {
        if (current) URL.revokeObjectURL(current.url);
        return { url: URL.createObjectURL(blob), label: reference.slice(7, 15) };
      });
    } catch (e) {
      notify(e instanceof Error ? e.message : "预览失败", "error");
    }
  }

  function closeEvidencePreview() {
    setEvidencePreview(current => {
      if (current) URL.revokeObjectURL(current.url);
      return null;
    });
  }

  const batchCounts = (batchDetail?.sessions ?? []).reduce<Record<string, number>>((acc, session) => {
    acc[session.status] = (acc[session.status] ?? 0) + 1;
    return acc;
  }, {});
  const failedStoryIDs = [...new Set((batchDetail?.sessions ?? [])
    .filter(session => ["FAIL", "BLOCKED", "CANCELLED"].includes(session.status))
    .map(storyIDOf)
    .filter(Boolean))];

  const isList = !storyId && !sessionId;
  const isEditor = !!storyId && storyEdit;
  const isStory = !!storyId && !storyEdit;
  const storyPageCount = Math.max(1, Math.ceil(stories.length / storyPageSize));
  const currentStoryPage = Math.min(storyPage, storyPageCount);
  const pagedStories = stories.slice((currentStoryPage - 1) * storyPageSize, currentStoryPage * storyPageSize);
  const sessionPageCount = Math.max(1, Math.ceil(sessionTotal / sessionPageSize));
  const currentSessionPage = Math.min(sessionPage, sessionPageCount);
  const pagedSessions = sessions;
  const { paged: pagedBatchSessions, pager: batchPager } = usePaging(batchDetail?.sessions ?? [], 10);
  const selectedPageCount = useMemo(() => {
    const pages = new Set<number>();
    stories.forEach((story, index) => {
      if (selectedStoryIDs.includes(story.id)) pages.add(Math.floor(index / storyPageSize));
    });
    return pages.size;
  }, [stories, selectedStoryIDs, storyPageSize]);
  const eventKinds = useMemo(() => Array.from(new Set(detailEvents.map(event => event.kind))).sort(), [detailEvents]);
  const filteredEvents = useMemo(() => {
    const needle = eventQuery.trim().toLowerCase();
    return detailEvents.filter(event =>
      (!eventKind || event.kind === eventKind) &&
      (!needle || (event.kind + " " + event.message).toLowerCase().includes(needle)));
  }, [detailEvents, eventKind, eventQuery]);
  const EVENT_PREVIEW_LIMIT = 25;
  const shownEvents = eventsExpanded ? filteredEvents : filteredEvents.slice(-EVENT_PREVIEW_LIMIT);
  return <>
    {isList && <>
    <div className="notice">
      故事库是测试的编写入口：导入或编辑 Markdown，选择模式后触发测试。触发时会快照正文，后续修改不会改变历史测试记录。
      引擎只消费 SmartPipe 调度准备好的输入包，不会自己拉取源码。
    </div>
    {error && <div role="alert" className="notice">{error}</div>}

    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-head">
        <div>
          <div className="card-title">故事库</div>
          <div className="card-sub">项目、标签与必测项会随故事一起保存</div>
        </div>
        <div className="row-actions">
          <button className="btn small" disabled={busy} onClick={() => void refresh()}>刷新</button>
          <button className="btn small" disabled={!projectId} onClick={() => fileRef.current?.click()}>导入 Markdown</button>
          <button className="btn small" disabled={!projectId} onClick={() => dirRef.current?.click()}>导入目录</button>
          <select aria-label="批量策略" value={batchStrategy}
            onChange={e => setBatchStrategy(e.target.value === "fail_fast" ? "fail_fast" : "all")}>
            <option value="all">策略：全部执行</option>
            <option value="fail_fast">策略：失败即停</option>
          </select>
          <button className="btn small" disabled={busy || !selectedStoryIDs.length} onClick={() => void runBatch()}>
            批量触发（{selectedStoryIDs.length}）
          </button>
          <button className="btn small primary" disabled={!projectId} onClick={() => onNewStory("story")}>新建故事</button>
          <button className="btn small" disabled={!projectId} onClick={() => onNewStory("bug")}>
            新建缺陷复现
          </button>
          <input ref={fileRef} type="file" multiple accept=".md,text/markdown" style={{ display: "none" }}
            onChange={e => void importFiles(e.target.files)} />
          <input ref={dirRef} type="file" multiple accept=".md,text/markdown" style={{ display: "none" }}
            onChange={e => void importFiles(e.target.files)} />
        </div>
      </div>
      <div className="card-body">
        <div className="grid two">
          <label>项目
            <select value={projectId} onChange={e => setProjectId(e.target.value)}>
              {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>
          <label>搜索
            <input value={query} placeholder="标题或 slug" onChange={e => setQuery(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") void refresh(); }} />
          </label>
        </div>
        {selectedStoryIDs.length > 0 && <div className="selection-bar">
          <span>
            已选 <strong>{selectedStoryIDs.length}</strong> 条 · 跨 {selectedPageCount} 页
            {selectedStoryIDs.length > pagedStories.length && <span className="muted">（含其他页的勾选）</span>}
          </span>
          <div className="row-actions">
            <button className="btn small primary" disabled={busy} onClick={() => void runBatch()}>
              批量触发（{selectedStoryIDs.length}）
            </button>
            <button className="btn small" disabled={busy} onClick={() => setSelectedStoryIDs(pagedStories.map(story => story.id))}>
              只保留本页
            </button>
            <button className="btn small" onClick={() => setSelectedStoryIDs([])}>清空选择</button>
          </div>
        </div>}
        <div className="table-scroll">
        <table className="table">
          <thead><tr>
            <th style={{ width: 32 }}><input type="checkbox" aria-label="选择本页故事"
              checked={pagedStories.length > 0 && pagedStories.every(story => selectedStoryIDs.includes(story.id))}
              onChange={e => setSelectedStoryIDs(current => e.target.checked
                ? Array.from(new Set([...current, ...pagedStories.map(story => story.id)]))
                : current.filter(id => !pagedStories.some(story => story.id === id)))} /></th>
            <th>标题</th><th>模式</th><th>事件 / 测试方法</th><th>必测项</th><th>更新时间</th><th /></tr></thead>
          <tbody>
            {pagedStories.map(story => <tr key={story.id}>
              <td><input type="checkbox" aria-label={"选择故事 " + story.title}
                checked={selectedStoryIDs.includes(story.id)}
                onChange={e => setSelectedStoryIDs(current => e.target.checked
                  ? [...current, story.id]
                  : current.filter(id => id !== story.id))} /></td>
              <td>
                <button className="btn small" style={{ padding: 0, border: "none", background: "none", fontWeight: 600 }}
                  onClick={() => onOpenStory(story.id)}>{story.title}</button>
                <div className="mono muted">{story.slug}</div>
              </td>
              <td><span className="chip">{story.mode}</span></td>
              <td>
                {(story.events ?? []).length
                  ? <div className="mono" title={(story.events ?? []).map(event => event.id + " → " + event.method).join("\n")}>
                      {(story.events ?? []).length} 个事件
                      <div className="muted" style={{ maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {(story.events ?? []).map(event => event.method).join(", ")}
                      </div>
                    </div>
                  : <span className="muted">未定义</span>}
              </td>
              <td className="mono">{story.required_checks.join(", ") || "—"}</td>
              <td className="muted">{story.updated_at ? new Date(story.updated_at).toLocaleString() : "—"}</td>
              <td>
                <div className="row-actions">
                  <button className="btn small" onClick={() => onOpenStory(story.id)}>查看</button>
                  <button className="btn small" onClick={() => onEditStory(story.id)}>编辑</button>
                  <button className="btn small primary" disabled={busy} onClick={() => openRun(story)}>触发测试</button>
                  <button className="btn small danger" disabled={busy} onClick={() => void remove(story)}>删除</button>
                </div>
              </td>
            </tr>)}
            {!stories.length && <tr><td colSpan={7} className="muted">还没有故事。点击「新建故事」或导入 .md 文件。</td></tr>}
          </tbody>
        </table>
        </div>
        <Pager page={currentStoryPage} pages={storyPageCount} total={stories.length} size={storyPageSize}
          sizes={[5, 10, 20, 50]} label="故事" onPage={setStoryPage}
          onSize={size => { setStoryPageSize(size); setStoryPage(1); }} />
        {(batchID || batchResult.length > 0) && <div style={{ marginTop: 12 }}>
          <div className="row-actions" style={{ justifyContent: "space-between" }}>
            <strong>批次 {batchID ? <span className="mono">{batchID}</span> : null}</strong>
            <div className="row-actions">
              {batchDetail && <>
                <span className="chip">{batchDetail.batch.strategy === "fail_fast" ? "失败即停" : "全部执行"}</span>
                {Object.entries(batchCounts).map(([status, count]) =>
                  <span key={status} className={statusClass(status)}>{status} {count}</span>)}
              </>}
              <button className="btn small" disabled={!batchID} onClick={() => void loadBatch(batchID)}>刷新</button>
              <button className="btn small" onClick={() => { setBatchID(""); setBatchDetail(null); setBatchResult([]); }}>关闭</button>
            </div>
          </div>
          {batchDetail && <>
          <div className="table-scroll">
          <table className="table">
            <thead><tr><th>故事</th><th>会话</th><th>状态</th><th>判定</th><th>说明</th><th /></tr></thead>
            <tbody>
              {pagedBatchSessions.map(session => <tr key={session.id}>
                <td>{session.spec.title}</td>
                <td className="mono muted">{session.id.slice(0, 18)}…</td>
                <td><span className={statusClass(session.status)}>{session.status}</span></td>
                <td>{session.verdict ? <span className={statusClass(session.verdict)}>{session.verdict}</span> : <span className="muted">—</span>}</td>
                <td className="muted" style={{ maxWidth: 360, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{session.summary || "—"}</td>
                <td><button className="btn small" onClick={() => onOpenSession(session.id)}>详情</button></td>
              </tr>)}
              {!batchDetail.sessions.length && <tr><td colSpan={6} className="muted">批次里还没有会话。</td></tr>}
            </tbody>
          </table>
          </div>
          <Pager {...batchPager} sizes={[10, 20, 50]} label="批次会话" />
          </>}
          {failedStoryIDs.length > 0 && <div className="row-actions" style={{ marginTop: 8 }}>
            <button className="btn small primary" disabled={busy}
              onClick={() => void runBatch(failedStoryIDs, batchDetail?.batch.strategy === "fail_fast" ? "fail_fast" : "all")}>
              重跑未通过（{failedStoryIDs.length}）
            </button>
            <span className="muted">只重跑 FAIL / BLOCKED / CANCELLED 的故事</span>
          </div>}
          {batchResult.some(item => item.error) && <table className="table" style={{ marginTop: 8 }}>
            <thead><tr><th>未排队的输入</th><th>原因</th></tr></thead>
            <tbody>
              {batchResult.filter(item => item.error).map((item, index) => <tr key={item.story_id + "-" + index}>
                <td className="mono">{item.story_id}</td>
                <td><span className="chip bad">{item.error}</span></td>
              </tr>)}
            </tbody>
          </table>}
        </div>}
        {importResult.length > 0 && <div style={{ marginTop: 12 }}>
          <div className="row-actions" style={{ justifyContent: "space-between" }}>
            <strong>导入结果</strong>
            <button className="btn small" onClick={() => setImportResult([])}>清空</button>
          </div>
          <table className="table">
            <thead><tr><th>Slug</th><th>结果</th><th>原因</th></tr></thead>
            <tbody>
              {importResult.map((item, index) => <tr key={item.slug + "-" + index}>
                <td className="mono">{item.slug}</td>
                <td><span className={item.action === "imported" ? "chip ok" : "chip bad"}>{item.action}</span></td>
                <td className="muted">{item.error || "—"}</td>
              </tr>)}
            </tbody>
          </table>
        </div>}
      </div>
    </div>
    </>}

    {isEditor && draft && <div className="card">
      <div className="card-head">
        <div>
          <div className="card-title">{draft.id ? "编辑故事" : "新建故事"}</div>
          <div className="card-sub">{draft.id ? draft.id : "保存后生成 ID"}</div>
        </div>
        <div className="row-actions">
          <button className="btn small" onClick={() => setPreview(value => !value)}>{preview ? "编辑" : "预览"}</button>
          <button className="btn small" disabled={busy || !draft.id} onClick={() => void validateStory()}
            title={draft.id ? "检查必测项是否有事件或探针覆盖" : "保存后可校验"}>校验覆盖</button>
          <button className="btn small"
            onClick={() => (draft.id ? onOpenStory(draft.id) : onBack())}>
            {draft.id ? "返回详情" : "返回列表"}
          </button>
          <button className="btn small primary" disabled={busy} onClick={() => void save()}>保存</button>
        </div>
      </div>
      <div className="card-body">
        <div className="grid two">
          <label>标题<input value={draft.title} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
          <label>Slug<input value={draft.slug} placeholder="留空则按标题生成" onChange={e => setDraft({ ...draft, slug: e.target.value })} /></label>
          <label>模式<select value={draft.mode} onChange={e => setDraft({ ...draft, mode: e.target.value as TestMode })}>
            {MODES.map(mode => <option key={mode} value={mode}>{mode}</option>)}
          </select></label>
          <label>平台<select value={draft.platform} onChange={e => setDraft({ ...draft, platform: e.target.value })}>
            {PLATFORMS.map(platform => <option key={platform} value={platform}>{platform}</option>)}
          </select></label>
          <label>环境<input value={draft.environment} onChange={e => setDraft({ ...draft, environment: e.target.value })} /></label>
          <label>超时（秒）<input type="number" min={60} max={14400} value={draft.timeout_seconds}
            onChange={e => setDraft({ ...draft, timeout_seconds: Number(e.target.value) || 1800 })} /></label>
          <label>必测项<input value={draft.checks} placeholder="app_installed, app_window"
            onChange={e => setDraft({ ...draft, checks: e.target.value })} /></label>
          <label>标签<input value={draft.tags} placeholder="smoke, ui" onChange={e => setDraft({ ...draft, tags: e.target.value })} /></label>
          {draft.mode === "bug" && <label>复现探针 ID
            <input className="mono" list="story-probe-ids" value={draft.repro_probe_id} placeholder="repro_probe"
              onChange={e => setDraft({ ...draft, repro_probe_id: e.target.value })} />
            <span className="muted">预期失败的 before_agent 探针；它通过说明缺陷未复现，任务直接 BLOCKED。</span>
          </label>}
        </div>
        <div style={{ marginTop: 16 }}>
          <div className="row-actions" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
            <div>
              <strong>事件与测试方法</strong>
              <div className="muted">
                每行是一个可单独触发的测试事件；方法 ID 是 agent 记录检查项时使用的 ID，也是触发时的筛选键。
                保存时会自动并入必测项。
              </div>
            </div>
            <button className="btn small" onClick={() => setDraft({ ...draft, events: [...draft.events, emptyEvent()] })}>
              添加事件
            </button>
          </div>
          <table className="table" style={{ marginTop: 8 }}>
            <thead><tr><th>事件 ID</th><th>标题</th><th>触发方式</th><th>触发内容</th><th>测试方法</th><th>预期</th><th>探针</th><th /></tr></thead>
            <tbody>
              {draft.events.map((event, index) => <tr key={index}>
                <td><input className="mono" style={{ minWidth: 130 }} value={event.id}
                  placeholder="open-settings"
                  onChange={e => updateDraftEvent(index, { id: e.target.value })} /></td>
                <td><input style={{ minWidth: 140 }} value={event.title} placeholder="打开设置页"
                  onChange={e => updateDraftEvent(index, { title: e.target.value })}
                  onBlur={e => {
                    if (!event.id.trim() && e.target.value.trim()) updateDraftEvent(index, { id: slugify(e.target.value) });
                  }} /></td>
                <td><select value={event.trigger_kind}
                  onChange={e => updateDraftEvent(index, { trigger_kind: e.target.value as StoryTriggerKind })}>
                  {TRIGGER_KINDS.map(kind => <option key={kind} value={kind}>{kind}</option>)}
                </select></td>
                <td><input className="mono" style={{ minWidth: 180 }} value={event.trigger}
                  placeholder={event.trigger_kind === "shell" ? "powershell -File ..." : "点击 设置 → 关于"}
                  onChange={e => updateDraftEvent(index, { trigger: e.target.value })} /></td>
                <td><input className="mono" style={{ minWidth: 130 }} value={event.method}
                  placeholder="settings_open"
                  onChange={e => updateDraftEvent(index, { method: e.target.value })} /></td>
                <td><input style={{ minWidth: 170 }} value={event.expected} placeholder="设置页可见且可交互"
                  onChange={e => updateDraftEvent(index, { expected: e.target.value })} /></td>
                <td><input className="mono" style={{ minWidth: 110 }} list="story-probe-ids" value={event.probe_id}
                  placeholder="探针 ID（可选）"
                  onChange={e => updateDraftEvent(index, { probe_id: e.target.value })} /></td>
                <td><button className="btn small danger" onClick={() => removeDraftEvent(index)}>删除</button></td>
              </tr>)}
              {!draft.events.length && <tr>
                <td colSpan={8} className="muted">未定义事件时，触发测试会执行整篇故事。也可以从 Markdown 的 events 段导入。</td>
              </tr>}
            </tbody>
          </table>
        </div>
        <div style={{ marginTop: 16 }}>
          <strong>确定性探针</strong>
          <div className="muted">
            探针由引擎执行并把结果写成检查项，agent 不能替代它的结论。填 JSON 数组（
            <span className="mono">id/kind/run_when/check/expect</span>），
            <span className="mono">before_agent</span> 失败会让任务直接 BLOCKED 且不启动 agent。
            路径可用 <span className="mono">${"{WORKSPACE}"}</span> / <span className="mono">${"{INSTALL_ROOT}"}</span>。
          </div>
          <datalist id="story-probe-ids">
            {(() => { const parsed = parseProbes(draft.probes); return parsed.probes.map(probe => <option key={probe.id} value={probe.id} />); })()}
          </datalist>
          <textarea className="mono" style={{ width: "100%", minHeight: 160, marginTop: 8 }} value={draft.probes}
            placeholder={"[{\n  \"id\": \"local_master\",\n  \"kind\": \"http\",\n  \"run_when\": \"before_agent\",\n  \"check\": \"backend_port\",\n  \"http\": {\"url\": \"http://127.0.0.1:3333/\"},\n  \"expect\": {\"status\": [200]}\n}]"}
            onChange={e => setDraft({ ...draft, probes: e.target.value })} />
          {(() => { const parsed = parseProbes(draft.probes); return parsed.error
            ? <div className="notice" role="alert">{parsed.error}</div>
            : parsed.probes.length ? <div className="muted">已解析 {parsed.probes.length} 条探针</div> : null; })()}
        </div>
        {coverage && <div className="card" style={{ marginTop: 12 }}>
          <div className="card-head">
            <div>
              <div className="card-title">覆盖校验</div>
              <div className="card-sub">{coverage.ok ? "所有必测项都有事件或探针支撑" : "存在没有支撑的必测项"}</div>
            </div>
            <button className="btn small" onClick={() => setCoverage(null)}>关闭</button>
          </div>
          <div className="card-body">
            <table className="table">
              <thead><tr><th>必测项</th><th>事件</th><th>探针</th><th>状态</th></tr></thead>
              <tbody>
                {coverage.checks.map(check => <tr key={check.id}>
                  <td className="mono">{check.id}</td>
                  <td>{check.events.join(", ") || "—"}</td>
                  <td className="mono">{check.probes.join(", ") || "—"}</td>
                  <td><span className={check.covered ? "chip ok" : "chip bad"}>{check.covered ? "有支撑" : "缺失"}</span></td>
                </tr>)}
                {!coverage.checks.length && <tr><td colSpan={4} className="muted">没有必测项。</td></tr>}
              </tbody>
            </table>
            {(() => {
              const matrix = probeMatrix(draft.probes, draft.events);
              if (!matrix.length) return null;
              return <>
                <div className="muted" style={{ marginTop: 12, marginBottom: 6 }}>探针 → 检查项 → 事件</div>
                <table className="table">
                  <thead><tr><th>探针</th><th>运行时机</th><th>产出检查项</th><th>关联事件</th></tr></thead>
                  <tbody>
                    {matrix.map(row => <tr key={row.id}>
                      <td className="mono">{row.id}</td>
                      <td className="mono muted">{row.runWhen}</td>
                      <td className="mono">{row.check || <span className="muted">仅观测</span>}</td>
                      <td className="mono">{row.events.join(", ") || <span className="muted">—</span>}</td>
                    </tr>)}
                  </tbody>
                </table>
              </>;
            })()}
            {coverage.warnings.length > 0 && <div className="notice" style={{ marginTop: 8 }}>
              {coverage.warnings.map((warning, index) => <div key={index}>{warning}</div>)}
            </div>}
            {coverage.unused_probes.length > 0 && <div className="muted" style={{ marginTop: 8 }}>
              未被引用且不产出检查项的探针：{coverage.unused_probes.join(", ")}
            </div>}
          </div>
        </div>}
        <div style={{ marginTop: 12 }}>
          {preview
            ? <div className="markdown-body"><ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]}>{draft.body}</ReactMarkdown></div>
            : <textarea className="mono" style={{ width: "100%", minHeight: 320 }} value={draft.body}
              placeholder={"# 测试故事\n\n1. 打开产品\n2. 执行操作\n3. 验证界面和日志\n"}
              onChange={e => setDraft({ ...draft, body: e.target.value })} />}
        </div>
      </div>
    </div>}
    {isEditor && !draft && <div className="card"><div className="card-body">
      <div className="muted">正在读取故事…若长时间无响应请返回列表重试。</div>
      <div className="row-actions" style={{ marginTop: 12 }}>
        <button className="btn small" onClick={onBack}>返回列表</button>
      </div>
    </div></div>}

    {isList && <div className="card">
      <div className="card-head">
        <div>
          <div className="card-title">最近测试</div>
          <div className="card-sub">点击一行查看检查项、问题列表与输入包</div>
        </div>
        <button className="btn small" disabled={busy} onClick={() => void refresh()}>刷新</button>
      </div>
      <div className="card-body">
        <div className="table-scroll">
        <table className="table">
          <thead><tr><th>会话</th><th>标题</th><th>状态</th><th>判定</th><th>机器</th><th>创建时间</th><th /></tr></thead>
          <tbody>
            {pagedSessions.map(session => <tr key={session.id}>
              <td className="mono">{session.id.slice(0, 18)}…</td>
              <td>{session.spec.title}</td>
              <td><span className={statusClass(session.status)}>{session.status}</span></td>
              <td>{session.verdict ? <span className={statusClass(session.verdict)}>{session.verdict}</span> : <span className="muted">—</span>}</td>
              <td className="mono muted" style={{ maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                title={session.machine_id}>{session.machine_id ? session.machine_id.slice(0, 24) + "…" : "—"}</td>
              <td className="muted">{new Date(session.created_at).toLocaleString()}</td>
              <td><button className="btn small" onClick={() => onOpenSession(session.id)}>详情</button></td>
            </tr>)}
            {!sessions.length && <tr><td colSpan={7} className="muted">还没有测试记录。</td></tr>}
          </tbody>
        </table>
        </div>
        <Pager page={currentSessionPage} pages={sessionPageCount} total={sessionTotal} size={sessionPageSize}
          sizes={[8, 15, 30]} label="会话" onPage={setSessionPage}
          onSize={size => { setSessionPageSize(size); setSessionPage(1); }} />
      </div>
    </div>}

    {sessionId && detail && <div className="card">
      <div className="card-head">
        <div>
          <div className="card-title">{detail.spec.title}</div>
          <div className="card-sub mono">{detail.id}</div>
        </div>
        <div className="row-actions">
          <span className={statusClass(detail.status)}>{detail.status}</span>
          {detail.verdict && <span className={statusClass(detail.verdict)}>{detail.verdict}</span>}
          <button className="btn small" onClick={onBack}>返回列表</button>
        </div>
      </div>
      <div className="card-body">
        {detail.summary && <div className="notice">{detail.summary}</div>}
        <div className="grid two">
          <div><div className="muted">模式</div><div>{detail.spec.mode || detail.spec.kind}</div></div>
          <div><div className="muted">环境 / 平台</div><div>{detail.spec.environment} / {detail.spec.platform}</div></div>
          <div><div className="muted">开始</div><div>{detail.started_at ? new Date(detail.started_at).toLocaleString() : "—"}</div></div>
          <div><div className="muted">截止</div><div>{detail.deadline ? new Date(detail.deadline).toLocaleString() : "—"}</div></div>
        </div>
        {(detail.spec.events ?? []).length > 0 && <>
          <h4 style={{ marginTop: 16 }}>本次触发的事件与测试方法</h4>
          <div className="muted" style={{ marginBottom: 6 }}>
            事件来自触发时的故事快照；方法 ID 与下方检查项按 ID 对应，agent 每执行一个事件就回填一条检查结果。
          </div>
          <table className="table">
            <thead><tr><th>事件</th><th>触发</th><th>测试方法</th><th>结果</th><th>说明</th><th>证据</th></tr></thead>
            <tbody>
              {(detail.spec.events ?? []).map(event => {
                const check = (detail.checks ?? []).find(item => item.id === event.method);
                return <tr key={event.id}>
                  <td><div>{event.title}</div><div className="mono muted">{event.id}</div></td>
                  <td><span className="chip">{event.trigger_kind || "manual"}</span>
                    {event.trigger && <div className="mono muted" style={{ maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                      title={event.trigger}>{event.trigger}</div>}</td>
                  <td className="mono">{event.method}</td>
                  <td>{check ? <span className={statusClass(check.status)}>{check.status}</span> : <span className="muted">未记录</span>}</td>
                  <td>{check?.note
                    ? <div style={{ maxWidth: 360, maxHeight: 120, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{check.note}</div>
                    : "—"}</td>
                  <td>{check?.evidence
                    ? <div className="row-actions">
                        <button className="btn small" onClick={() => void previewEvidence(detail.id, check.evidence)}>预览</button>
                        <button className="btn small" onClick={() => void downloadEvidence(detail.id, check.evidence)}>下载</button>
                      </div>
                    : <span className="muted">无</span>}</td>
                </tr>;
              })}
            </tbody>
          </table>
        </>}
        <h4 style={{ marginTop: 16 }}>执行事件</h4>
        <div className="muted" style={{ marginBottom: 6 }}>
          引擎在测试机上执行的步骤；测试方法（检查项）由 agent 在这些事件中记录并附带证据。
        </div>
        <div className="row-actions" style={{ marginBottom: 8, justifyContent: "space-between" }}>
          <div className="row-actions">
            <select aria-label="事件类型" value={eventKind} onChange={e => setEventKind(e.target.value)}>
              <option value="">全部类型</option>
              {eventKinds.map(kind => <option key={kind} value={kind}>{kind}</option>)}
            </select>
            <input aria-label="过滤事件" placeholder="按内容过滤" value={eventQuery}
              onChange={e => setEventQuery(e.target.value)} />
            <span className="muted">
              共 {filteredEvents.length} 条
              {!eventsExpanded && filteredEvents.length > EVENT_PREVIEW_LIMIT ? " · 显示最近 " + EVENT_PREVIEW_LIMIT + " 条" : ""}
            </span>
          </div>
          <div className="row-actions">
            <button className="btn small" disabled={!filteredEvents.length} onClick={() => void copyEvents()}>复制</button>
            {filteredEvents.length > EVENT_PREVIEW_LIMIT && <button className="btn small"
              onClick={() => setEventsExpanded(value => !value)}>
              {eventsExpanded ? "只看最近 " + EVENT_PREVIEW_LIMIT + " 条" : "展开全部 " + filteredEvents.length + " 条"}
            </button>}
          </div>
        </div>
        <div className="table-scroll">
        <table className="table">
          <thead><tr><th>#</th><th>时间</th><th>类型</th><th>内容</th></tr></thead>
          <tbody>
            {shownEvents.map(event => <tr key={event.seq}>
              <td className="mono muted">{event.seq}</td>
              <td className="muted">{new Date(event.at).toLocaleTimeString()}</td>
              <td><span className="chip">{event.kind}</span></td>
              <td className="mono" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{event.message}</td>
            </tr>)}
            {!filteredEvents.length && <tr><td colSpan={4} className="muted">
              {detailEvents.length ? "没有匹配的事件，检查类型或关键字" : "暂无事件（队列中或引擎未上报）"}
            </td></tr>}
          </tbody>
        </table>
        </div>
        <h4 style={{ marginTop: 16 }}>测试方法（检查项）</h4>
        {(detail.spec.required_checks ?? []).length > 0 && <div className="muted" style={{ marginBottom: 6 }}>
          必测方法：{(detail.spec.required_checks ?? []).map(id => {
            const recorded = (detail.checks ?? []).find(check => check.id === id);
            return <span key={id} className={recorded ? statusClass(recorded.status) : "chip"} style={{ marginRight: 6 }}>{id}</span>;
          })}
        </div>}
        <table className="table">
          <thead><tr><th>ID</th><th>状态</th><th>说明</th><th>证据</th></tr></thead>
          <tbody>
            {(detail.checks ?? []).map(check => <tr key={check.id} id={"check-" + detail.id + "-" + check.id}>
              <td className="mono">{check.id}</td>
              <td><span className={statusClass(check.status)}>{check.status}</span></td>
              <td>{check.note
                ? <div style={{ maxWidth: 520, maxHeight: 180, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{check.note}</div>
                : "—"}</td>
              <td>{check.evidence
                ? <div className="row-actions">
                    <button className="btn small" onClick={() => void previewEvidence(detail.id, check.evidence)}>预览</button>
                    <button className="btn small" onClick={() => void downloadEvidence(detail.id, check.evidence)}>下载</button>
                  </div>
                : <span className="muted">无</span>}</td>
            </tr>)}
            {!(detail.checks ?? []).length && <tr><td colSpan={4} className="muted">暂无检查项</td></tr>}
          </tbody>
        </table>
        <h4 style={{ marginTop: 16 }}>环境指纹与确定性探针</h4>
        {detailReport
          ? <div className="muted" style={{ marginBottom: 6 }}>
              报告 <span className="mono">{detailReport.job}</span>
              ，版本 {detailReport.fingerprint.before?.version ?? "未知"} → {detailReport.fingerprint.after?.version ?? "未知"}
              ，变更文件 {changedFiles(detailReport).length} 个
              {changedFiles(detailReport).slice(0, 6).map(name => <span key={name} className="mono" style={{ marginLeft: 6 }}>{name}</span>)}
            </div>
          : <div className="muted" style={{ marginBottom: 6 }}>未找到 report.json（旧版引擎或任务尚未结束）。</div>}
        <table className="table">
          <thead><tr><th>探针</th><th>类型</th><th>阶段</th><th>检查项</th><th>状态</th><th>耗时</th><th>观测</th></tr></thead>
          <tbody>
            {(detailReport?.probes ?? []).map(probe => <tr key={probe.id}>
              <td><div className="mono">{probe.id}</div>{probe.title && <div className="muted">{probe.title}</div>}</td>
              <td><span className="chip">{probe.kind}</span></td>
              <td className="mono muted">{probe.run_when ?? "on_demand"}</td>
              <td>{probe.check
                ? <button className="btn small" onClick={() => document.getElementById("check-" + detail.id + "-" + probe.check)
                    ?.scrollIntoView({ behavior: "smooth", block: "center" })}>{probe.check}</button>
                : <span className="muted">仅观测</span>}</td>
              <td><span className={probe.status === "ok" ? "chip ok" : probe.status === "skipped" ? "chip" : "chip bad"}>{probe.status}</span></td>
              <td className="muted">{probe.duration_ms} ms</td>
              <td className="mono" style={{ maxWidth: 420, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                {probe.error ?? probe.expect?.detail ?? [
                  probe.exit_code !== undefined ? "exit=" + probe.exit_code : "",
                  probe.http_status !== undefined ? "http=" + probe.http_status : "",
                  probe.output_sha256 ? "sha256:" + probe.output_sha256.slice(0, 12) : "",
                ].filter(Boolean).join(" ")}
              </td>
            </tr>)}
            {!(detailReport?.probes ?? []).length && <tr><td colSpan={7} className="muted">没有探针结果</td></tr>}
          </tbody>
        </table>
        {detailReport && changedFiles(detailReport).length > 0 && <>
          <div className="muted" style={{ marginTop: 12, marginBottom: 6 }}>前后指纹差异（sha256 前 12 位）</div>
          <table className="table">
            <thead><tr><th>文件</th><th>任务前</th><th>任务后</th><th>变化</th></tr></thead>
            <tbody>
              {changedFiles(detailReport).slice(0, 50).map(name => {
                const before = detailReport.fingerprint.before?.files?.[name];
                const after = detailReport.fingerprint.after?.files?.[name];
                const kind = !before ? "新增" : !after ? "删除" : "修改";
                return <tr key={name}>
                  <td className="mono" style={{ wordBreak: "break-all" }}>{name}</td>
                  <td className="mono muted">{before ? before.slice(0, 12) : "—"}</td>
                  <td className="mono">{after ? after.slice(0, 12) : "—"}</td>
                  <td><span className={kind === "修改" ? "chip warn" : "chip"}>{kind}</span></td>
                </tr>;
              })}
            </tbody>
          </table>
        </>}
        {detailGate && <>
          <h4 style={{ marginTop: 16 }}>契约矩阵（gate）</h4>
          <div className="muted" style={{ marginBottom: 6 }}>
            基线 {detailGate.baseline} / 当前 {detailGate.current}；新增 {detailGate.added.length}、移除 {detailGate.removed.length}、签名变化 {detailGate.changed.length}
            <span className="mono" style={{ marginLeft: 8 }}>{detailGate.baseline_source} → {detailGate.current_source}</span>
          </div>
          <div className="grid two">
            <div>
              <div className="muted">移除（blocker）</div>
              {detailGate.removed.length
                ? detailGate.removed.slice(0, 20).map(method => <div key={method} className="mono">{method}</div>)
                : <div className="muted">无</div>}
            </div>
            <div>
              <div className="muted">新增</div>
              {detailGate.added.length
                ? detailGate.added.slice(0, 20).map(method => <div key={method} className="mono">{method}</div>)
                : <div className="muted">无</div>}
            </div>
          </div>
          {detailGate.changed.length > 0 && <table className="table" style={{ marginTop: 8 }}>
            <thead><tr><th>方法</th><th>基线签名</th><th>当前签名</th></tr></thead>
            <tbody>
              {detailGate.changed.slice(0, 20).map(change => <tr key={change.method}>
                <td className="mono">{change.method}</td>
                <td className="mono muted">{change.before || "—"}</td>
                <td className="mono">{change.after || "—"}</td>
              </tr>)}
            </tbody>
          </table>}
          {(detailGate.negative ?? []).length > 0 && <table className="table" style={{ marginTop: 8 }}>
            <thead><tr><th>负向调用</th><th>状态码</th><th>契约</th></tr></thead>
            <tbody>
              {(detailGate.negative ?? []).slice(0, 20).map(item => <tr key={item.method}>
                <td className="mono">{item.method}</td>
                <td>{item.status ?? "—"}</td>
                <td className="muted">{item.error ?? item.detail ?? "—"}</td>
              </tr>)}
            </tbody>
          </table>}
        </>}
        <h4 style={{ marginTop: 16 }}>问题列表</h4>
        {(detail.findings ?? []).map((finding: SessionFinding) => <div key={finding.id} className="card" style={{ marginBottom: 8 }}>
          <div className="card-body">
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <span className={severityClass(finding.severity)}>{finding.severity}</span>
              <strong>{finding.title}</strong>
              <span className="mono muted">{finding.id}</span>
            </div>
            {finding.detail && <p>{finding.detail}</p>}
            {finding.repro && <p><span className="muted">复现：</span>{finding.repro}</p>}
            {finding.expected && <p><span className="muted">预期：</span>{finding.expected}</p>}
            {finding.actual && <p><span className="muted">实际：</span>{finding.actual}</p>}
            {finding.check_ref && <div className="row-actions" style={{ marginTop: 4 }}>
              <button className="btn small"
                onClick={() => document.getElementById("check-" + detail.id + "-" + finding.check_ref)
                  ?.scrollIntoView({ behavior: "smooth", block: "center" })}>
                定位检查项 {finding.check_ref}
              </button>
            </div>}
            {(finding.evidence ?? []).length > 0 && <div className="row-actions">
              {(finding.evidence ?? []).map(ref => <span key={ref} style={{ display: "inline-flex", gap: 4 }}>
                <button className="btn small" onClick={() => void previewEvidence(detail.id, ref)}>预览 {ref.slice(7, 11)}</button>
                <button className="btn small" onClick={() => void downloadEvidence(detail.id, ref)}>下载</button>
              </span>)}
            </div>}
          </div>
        </div>)}
        {!(detail.findings ?? []).length && <div className="muted">暂无问题记录</div>}
        <h4 style={{ marginTop: 16 }}>输入包</h4>
        <table className="table">
          <thead><tr><th>名称</th><th>类型</th><th>SHA-256</th><th>大小</th></tr></thead>
          <tbody>
            {detailInputs.map(input => <tr key={input.name}>
              <td className="mono">{input.name}</td>
              <td>{input.kind}</td>
              <td className="mono">{input.sha256.slice(0, 16)}…</td>
              <td>{input.bytes} B</td>
            </tr>)}
            {!detailInputs.length && <tr><td colSpan={4} className="muted">该会话没有输入包（纯故事模式）</td></tr>}
          </tbody>
        </table>
        <h4 style={{ marginTop: 16 }}>证据包</h4>
        <div className="muted" style={{ marginBottom: 6 }}>
          引擎与 agent 上传到 SmartPipe 的全部证据；图片可直接预览（悬浮窗内可看截图）。
        </div>
        {detailImages.length > 0 && <>
          <div className="muted" style={{ margin: "8px 0 6px" }}>截图（{detailImages.length}）</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", gap: 8, marginBottom: 12 }}>
            {detailImages.map(image => <button key={image.sha} className="btn small"
              style={{ padding: 0, border: "none", background: "none" }} title={image.sha}
              onClick={() => void previewEvidence(detail.id, "sha256:" + image.sha)}>
              <img src={image.url} alt={image.sha.slice(0, 12)}
                style={{ width: "100%", height: 120, objectFit: "cover", borderRadius: 6 }} />
            </button>)}
          </div>
        </>}
        <table className="table">
          <thead><tr><th>SHA-256</th><th>类型</th><th>大小</th><th /></tr></thead>
          <tbody>
            {detailEvidence.map(item => {
              const ref = "sha256:" + item.sha256;
              return <tr key={item.sha256}>
                <td className="mono">{item.sha256.slice(0, 16)}…</td>
                <td>{item.mime_type}</td>
                <td>{item.bytes} B</td>
                <td><div className="row-actions">
                  <button className="btn small" onClick={() => void previewEvidence(detail.id, ref)}>预览</button>
                  <button className="btn small" onClick={() => void downloadEvidence(detail.id, ref)}>下载</button>
                </div></td>
              </tr>;
            })}
            {!detailEvidence.length && <tr><td colSpan={4} className="muted">暂无证据</td></tr>}
          </tbody>
        </table>
      </div>
    </div>}
    {isStory && viewing && <div className="card">
      <div className="card-body">
        <div className="row-actions" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
          <div>
            <div className="card-title">
              {viewing.title}
              <span className={viewingCoverage ? (viewingCoverage.ok ? "chip ok" : "chip warn") : "chip"}
                style={{ marginLeft: 8 }}>
                {viewingCoverage ? (viewingCoverage.ok ? "覆盖完整" : "有缺口") : "校验中…"}
              </span>
            </div>
            <div className="mono muted">{viewing.id} · {viewing.slug}</div>
            {viewingCoverage && !viewingCoverage.ok && <div className="muted">
              缺口：{viewingCoverage.checks.filter(check => !check.covered).map(check => check.id).join(", ") || "见自定义提示"}
            </div>}
          </div>
          <div className="row-actions">
            <button className="btn small" onClick={() => onEditStory(viewing.id)}>编辑</button>
            <button className="btn small primary" onClick={() => openRun(viewing)}>触发测试</button>
            <button className="btn small" onClick={onBack}>返回列表</button>
          </div>
        </div>
        <div className="grid two" style={{ marginTop: 12 }}>
          <div><div className="muted">模式 / 环境</div><div>{viewing.mode} / {viewing.environment}</div></div>
          <div><div className="muted">平台 / 超时</div><div>{viewing.platform} / {viewing.timeout_seconds}s</div></div>
          <div><div className="muted">标签</div><div>{viewing.tags.join(", ") || "—"}</div></div>
          <div><div className="muted">必测方法</div><div className="mono">{viewing.required_checks.join(", ") || "—"}</div></div>
          <div><div className="muted">确定性探针</div><div>{viewing.probes?.length ? viewing.probes.length + " 条" : "无"}</div></div>
        </div>
        <h4 style={{ marginTop: 16 }}>事件与测试方法</h4>
        <table className="table">
          <thead><tr><th>事件 ID</th><th>标题</th><th>触发</th><th>测试方法</th><th>探针</th><th>预期</th></tr></thead>
          <tbody>
            {(viewing.events ?? []).map(event => <tr key={event.id}>
              <td className="mono">{event.id}</td>
              <td>{event.title}</td>
              <td><span className="chip">{event.trigger_kind || "manual"}</span>
                {event.trigger && <div className="mono muted" style={{ maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  title={event.trigger}>{event.trigger}</div>}</td>
              <td className="mono">{event.method}</td>
              <td className="mono muted">{event.probe_id || "—"}</td>
              <td className="muted">{event.expected || "—"}</td>
            </tr>)}
            {!(viewing.events ?? []).length && <tr><td colSpan={6} className="muted">未定义事件</td></tr>}
          </tbody>
        </table>
        <h4 style={{ marginTop: 16 }}>故事正文</h4>
        <div className="markdown-body">
          <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeSanitize]}>{viewing.body}</ReactMarkdown>
        </div>
      </div>
    </div>}
    {isStory && !viewing && <div className="card"><div className="card-body">
      <div className="muted">正在读取故事…若长时间无响应请返回列表重试。</div>
      <div className="row-actions" style={{ marginTop: 12 }}>
        <button className="btn small" onClick={onBack}>返回列表</button>
      </div>
    </div></div>}
    {runTarget && <div role="dialog" aria-modal="true" onClick={() => setRunTarget(null)}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.6)", zIndex: 1000,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div onClick={e => e.stopPropagation()}
        style={{ width: 880, maxWidth: "92vw", maxHeight: "90vh", overflow: "auto", background: "#fff", borderRadius: 8, padding: 16 }}>
        <div className="row-actions" style={{ justifyContent: "space-between" }}>
          <div>
            <div className="card-title">触发测试：{runTarget.title}</div>
            <div className="muted">{runTarget.environment} / {runTarget.platform} / 超时 {runTarget.timeout_seconds}s</div>
          </div>
          <button className="btn small" onClick={() => setRunTarget(null)}>关闭</button>
        </div>
        {(runTarget.events ?? []).length > 0 ? <>
          <div className="muted" style={{ marginTop: 12 }}>
            选择要执行的事件。只选部分事件时，本次会话会把所选事件的方法作为必测项；全选则包含故事的其它必测项。
          </div>
          <div className="row-actions" style={{ marginTop: 8 }}>
            <button className="btn small" onClick={() => setRunSelection((runTarget.events ?? []).map(event => event.id))}>全选</button>
            <button className="btn small" onClick={() => setRunSelection([])}>清空</button>
            <span className="muted">已选 {runSelection.length} / {(runTarget.events ?? []).length}</span>
          </div>
          <table className="table" style={{ marginTop: 8 }}>
            <thead><tr><th /><th>事件</th><th>触发</th><th>方法</th><th>预期</th></tr></thead>
            <tbody>
              {(runTarget.events ?? []).map(event => <tr key={event.id}>
                <td><input type="checkbox" checked={runSelection.includes(event.id)}
                  onChange={e => setRunSelection(current => e.target.checked
                    ? [...current, event.id]
                    : current.filter(id => id !== event.id))} /></td>
                <td><div>{event.title}</div><div className="mono muted">{event.id}</div></td>
                <td><span className="chip">{event.trigger_kind || "manual"}</span>
                  {event.trigger && <div className="mono muted" style={{ maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    title={event.trigger}>{event.trigger}</div>}</td>
                <td className="mono">{event.method}</td>
                <td className="muted" style={{ maxWidth: 200 }}>{event.expected || "—"}</td>
              </tr>)}
            </tbody>
          </table>
        </> : <div className="notice" style={{ marginTop: 12 }}>
          该故事未定义事件，将按正文执行整篇故事，并由 agent 自行记录检查项。
        </div>}
        <div className="row-actions" style={{ justifyContent: "flex-end", marginTop: 16 }}>
          <button className="btn small" onClick={() => setRunTarget(null)}>取消</button>
          <button className="btn small primary" disabled={busy || ((runTarget.events ?? []).length > 0 && runSelection.length === 0)}
            onClick={() => void triggerRun(runTarget, runSelection)}>
            {(runTarget.events ?? []).length === 0 ? "触发整篇故事" : "触发选中事件（" + runSelection.length + "）"}
          </button>
        </div>
      </div>
    </div>}
    {evidencePreview && <div role="dialog" aria-modal="true" onClick={closeEvidencePreview}
      style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,.6)", zIndex: 1000,
        display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
      <div onClick={e => e.stopPropagation()}
        style={{ maxWidth: "92vw", maxHeight: "92vh", overflow: "auto", background: "#fff", borderRadius: 8, padding: 12 }}>
        <div className="row-actions" style={{ justifyContent: "space-between", marginBottom: 8 }}>
          <span className="mono muted">证据 {evidencePreview.label}</span>
          <button className="btn small" onClick={closeEvidencePreview}>关闭</button>
        </div>
        <img src={evidencePreview.url} alt="测试证据截图" style={{ maxWidth: "86vw", maxHeight: "78vh", display: "block" }} />
      </div>
    </div>}
  </>;
}
