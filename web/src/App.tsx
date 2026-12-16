import { useCallback, useEffect, useState } from "react";
import { api, ApiError, getToken, setToken, setUnauthorizedHandler } from "./api";
import type { AuthSession, Health } from "./types";
import { LoginPage } from "./pages/LoginPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { ResourcesPage } from "./pages/ResourcesPage";
import { GitHubPage } from "./pages/GitHubPage";
import { ModelsPage } from "./pages/ModelsPage";
import { LanxinPage } from "./pages/LanxinPage";
import { AuditPage } from "./pages/AuditPage";
import { TestLabPage } from "./pages/TestLabPage";
import { TestStoriesPage } from "./pages/TestStoriesPage";
import { VerificationPage } from "./pages/VerificationPage";
import { ReleaseCenterPage } from "./pages/ReleaseCenterPage";
import { CrashPage } from "./pages/CrashPage";
import { SchedulerPage } from "./pages/SchedulerPage";

type PageKey = "stories" | "testlab" | "projects" | "resources" | "credentials" | "models" | "lanxin" | "scheduler" | "verify" | "releaseCenter" | "releaseRun" | "release" | "releaseV2" | "releaseSettings" | "crash" | "audit";

type NavItem = { key: PageKey; label: string; icon: string };

const CONFIG_NAV: NavItem[] = [
  { key: "projects", label: "项目", icon: "▤" },
  { key: "resources", label: "资源管理", icon: "⌁" },
  { key: "credentials", label: "GitHub 配置", icon: "⌥" },
  { key: "models", label: "模型配置", icon: "◎" },
  { key: "lanxin", label: "蓝信机器人", icon: "✆" },
];

const OPS_NAV: NavItem[] = [
  { key: "stories", label: "测试故事", icon: "✎" },
  { key: "testlab", label: "在线测试", icon: "▣" },
  { key: "scheduler", label: "调度器", icon: "⇄" },
  { key: "verify", label: "补丁验证", icon: "✓" },
  { key: "releaseCenter", label: "发版", icon: "⬆" },
  { key: "crash", label: "崩溃上报", icon: "⚠" },
  { key: "audit", label: "审计日志", icon: "☰" },
];

const NAV = [...CONFIG_NAV, ...OPS_NAV];

const META: Record<PageKey, { crumb: string; title: string; sub: string }> = {
  stories: { crumb: "运行中心 / 测试故事", title: "测试故事", sub: "导入、编辑和查看 Markdown 测试故事；维护事件与测试方法，按事件触发并查看结果、问题列表与证据。" },
  testlab: { crumb: "运行中心 / 在线测试", title: "在线测试", sub: "查看测试机、创建桌面观察任务并核对报告与证据。" },
  projects: { crumb: "配置中心 / 项目", title: "项目", sub: "管理项目、GitHub 仓库、蓝信群和 Codex 模型绑定。" },
  resources: { crumb: "配置中心 / 资源管理", title: "资源管理", sub: "登记可复用的 SSH 硬件平台，测试连接、采集系统画像并供发版等模块选择。" },
  credentials: { crumb: "配置中心 / GitHub 配置", title: "GitHub 配置", sub: "GitHub 账户授权与仓库列表；仓库绑定在项目中完成。" },
  models: { crumb: "配置中心 / 模型配置", title: "模型配置", sub: "管理模型供应商、模型目录与推理强度，支持从本机 Codex 配置导入。" },
  lanxin: { crumb: "配置中心 / 蓝信机器人", title: "蓝信机器人", sub: "管理多个机器人、自动同步所在群，并查看每个机器人的聊天消息与连接状态。" },
  scheduler: { crumb: "运行中心 / 调度器", title: "调度器", sub: "查看 worker 当前阶段、心跳和事件时间线，并暂停、恢复、重试或停止单个任务。" },
  verify: { crumb: "配置中心 / 补丁验证", title: "补丁验证", sub: "手动验证：在干净副本上应用补丁并执行 smartpipe.yaml 声明的验证命令，可查看历史验证记录；不再作为 Issue 修复的合并门禁。" },
  releaseCenter: { crumb: "运行中心 / 发版", title: "发版", sub: "计划、运行、构建机与发布设置集中在一个入口。" },
  releaseRun: { crumb: "运行中心 / 发版 / 运行详情", title: "运行详情", sub: "单个发版运行的目标、制品、事件与 Agent 会话。" },
  release: { crumb: "运行中心 / 发版", title: "发版", sub: "旧链接 #release 已并入发版运行。" },
  releaseSettings: { crumb: "配置中心 / 发版全局设置", title: "发版全局设置", sub: "升级服务地址与令牌、GitHub 与对象存储；保存后立即生效。项目级的构建与制品规则在「项目发版配置」里。" },
  releaseV2: { crumb: "运行中心 / 发版 v2", title: "发版运行 v2", sub: "计划、构建机、目标进度、制品摘要、升级渠道与 GitHub 发布状态。" },
  crash: { crumb: "配置中心 / 崩溃上报", title: "崩溃上报", sub: "客户端 crash_bundle 脱敏、指纹去重、限流与自动建单。" },
  audit: { crumb: "配置中心 / 审计日志", title: "审计日志", sub: "记录项目、凭据与流水线的管理操作，不保存明文秘密。" },
};

export type Notify = (message: string, kind?: "ok" | "error") => void;

// 子页面都走 hash，刷新和分享都能落回原位置：
//   #releaseRun/rrun_xxx
//   #stories/<storyId>           故事详情
//   #stories/<storyId>/edit      故事编辑
//   #stories/session/<sessionId> 测试会话详情
type Route = { page: PageKey; runId?: string; storyId?: string; storyEdit?: boolean; sessionId?: string };

function parseRoute(): Route {
  const raw = decodeURIComponent(window.location.hash.replace("#", ""));
  if (raw.startsWith("releaseRun/")) {
    const runId = raw.slice("releaseRun/".length).trim();
    if (runId) return { page: "releaseRun", runId };
  }
  if (raw.startsWith("stories/")) {
    const rest = raw.slice("stories/".length);
    if (rest.startsWith("session/")) {
      const sessionId = rest.slice("session/".length).trim();
      if (sessionId) return { page: "stories", sessionId };
    }
    const [storyId, action] = rest.split("/");
    if (storyId?.trim()) return { page: "stories", storyId: storyId.trim(), storyEdit: action === "edit" };
  }
  const legacyRelease = ["release", "releaseV2", "releaseSettings"].includes(raw);
  return { page: (NAV.some((n) => n.key === raw) || legacyRelease ? raw : "projects") as PageKey };
}

export function App() {
  const [page, setPage] = useState<PageKey>(() => {
    return parseRoute().page;
  });
  const [runId, setRunId] = useState<string | undefined>(() => parseRoute().runId);
  const [storyId, setStoryId] = useState<string | undefined>(() => parseRoute().storyId);
  const [storyEdit, setStoryEdit] = useState(() => parseRoute().storyEdit ?? false);
  const [sessionId, setSessionId] = useState<string | undefined>(() => parseRoute().sessionId);
  const [releaseTab, setReleaseTab] = useState<"create" | "runs" | "executors" | "settings">(() =>
    typeof window !== "undefined" && window.location.hash.startsWith("#releaseRun/") ? "runs" : "create");
  const [health, setHealth] = useState<Health | null>(null);
  const [healthError, setHealthError] = useState("");
  const [toast, setToast] = useState<{ message: string; kind: "ok" | "error" } | null>(null);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenDraft, setTokenDraft] = useState(getToken());
  const [auth, setAuth] = useState<"checking" | "login" | "ready" | "token">("checking");
  const [user, setUser] = useState<AuthSession | null>(null);

  const notify = useCallback<Notify>((message, kind = "ok") => {
    setToast({ message, kind });
    window.setTimeout(() => setToast(null), 3200);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser(null);
      setAuth((prev) => (prev === "ready" ? "login" : prev));
    });
    void (async () => {
      try {
        const cfg = await api.authConfig();
        if (cfg.dev_open) {
          setAuth("ready");
          return;
        }
        if (!cfg.login_enabled) {
          setAuth("token");
          setTokenOpen(true);
          return;
        }
        try {
          const session = await api.session();
          setUser(session);
          setAuth("ready");
        } catch {
          setAuth("login");
        }
      } catch {
        setAuth("login");
      }
    })();
    return () => setUnauthorizedHandler(null);
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // 会话已失效时直接回到登录页。
    }
    setUser(null);
    setAuth("login");
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      const h = await api.health();
      setHealth(h);
      setHealthError("");
    } catch (err) {
      setHealth(null);
      setHealthError(err instanceof ApiError && err.status === 401 ? "需要管理员令牌" : "后端未连接");
    }
  }, []);

  useEffect(() => {
    void refreshHealth();
    const timer = window.setInterval(() => void refreshHealth(), 15000);
    return () => window.clearInterval(timer);
  }, [refreshHealth]);

  useEffect(() => {
    let hash = page;
    if (page === "releaseRun" && runId) hash = "releaseRun/" + encodeURIComponent(runId);
    else if (page === "stories" && sessionId) hash = "stories/session/" + encodeURIComponent(sessionId);
    else if (page === "stories" && storyId) hash = "stories/" + encodeURIComponent(storyId) + (storyEdit ? "/edit" : "");
    if (window.location.hash !== "#" + hash) window.location.hash = hash;
  }, [page, runId, storyId, storyEdit, sessionId]);

  // 浏览器前进/后退直接改 hash，需要把状态同步回来。
  useEffect(() => {
    const sync = () => {
      const next = parseRoute();
      setPage(next.page);
      setRunId(next.runId);
      setStoryId(next.storyId);
      setStoryEdit(next.storyEdit ?? false);
      setSessionId(next.sessionId);
    };
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const meta = META[page];
  const isPageActive = (key: PageKey) =>
    page === key || (key === "releaseCenter" && ["release", "releaseV2", "releaseSettings", "releaseRun"].includes(page));


  useEffect(() => {
    window.scrollTo(0, 0);
  }, [page, runId, storyId, sessionId]);

  // 点侧栏回到模块首页，清掉子页面参数，避免 hash 残留。
  const go = (next: PageKey) => {
    setStoryId(undefined);
    setStoryEdit(false);
    setSessionId(undefined);
    if (next !== "releaseRun") setRunId(undefined);
    setPage(next);
  };

  if (auth === "checking") {
    return <div className="login-shell"><div className="login-checking">正在检查登录状态…</div></div>;
  }
  if (auth === "login") {
    return (
      <LoginPage
        onSuccess={(session) => {
          setToken("");
          setUser(session);
          setAuth("ready");
          void refreshHealth();
        }}
      />
    );
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">SP</div>
          <div>
            <div className="brand-title">SmartPipe</div>
            <div className="brand-sub">CONFIG CONSOLE</div>
          </div>
        </div>

        <div>
          <div className="nav-label">配置中心</div>
          <nav className="nav">
            {CONFIG_NAV.map((item) => (
              <button
                key={item.key}
                className={"nav-item" + (isPageActive(item.key) ? " active" : "")}
                onClick={() => go(item.key)}
                aria-current={isPageActive(item.key) ? "page" : undefined}
                title={item.label}
              >
                <span className="nav-icon">{item.icon}</span>
                {item.label}
              </button>
            ))}
          </nav>
          <div className="nav-label" style={{ marginTop: 18 }}>运行中心</div>
          <nav className="nav">
            {OPS_NAV.map((item) => (
              <button
                key={item.key}
                className={"nav-item" + (isPageActive(item.key) ? " active" : "")}
                onClick={() => go(item.key)}
                aria-current={isPageActive(item.key) ? "page" : undefined}
                title={item.label}
              >
                <span className="nav-icon">{item.icon}</span>
                {item.label}
              </button>
            ))}
          </nav>
        </div>

        <div className="sidebar-foot">
          <div className="env-card">
            <div><b>版本</b> {health?.version ?? "-"}</div>
            <div><b>数据库</b> {health?.database ? "已连接" : "未连接"}</div>
            <div><b>鉴权</b> {health ? (health.auth === "dev-open" ? "dev-open" : "令牌") : "-"}</div>
          </div>
          {user ? (
            <>
              <div className="tiny" style={{ padding: "0 8px 4px" }}>{user.display_name || user.username}</div>
              <button className="nav-item" onClick={() => void logout()}>
                <span className="nav-icon">⏻</span>退出登录
              </button>
            </>
          ) : (
            <button className="nav-item" onClick={() => { setTokenDraft(getToken()); setTokenOpen(true); }}>
              <span className="nav-icon">⚙</span>管理员令牌
            </button>
          )}
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <div>
            <div className="crumb">{meta.crumb}</div>
            <div className="page-title">{meta.title}</div>
            <div className="page-sub">{meta.sub}</div>
          </div>
          <div className="top-actions">
            <span className={"chip " + (health ? (health.database ? "ok" : "bad") : "warn")}>
              <span className="dot" />
              {health ? (health.database ? "后端已连接 · " + health.version : "数据库不可用") : healthError || "连接中"}
            </span>
            <button className="btn" onClick={() => void refreshHealth()}>刷新连接</button>
          </div>
        </header>

        <div className="content">
          {page === "projects" && <ProjectsPage notify={notify} />}
          {page === "resources" && <ResourcesPage notify={notify} />}
          {page === "credentials" && <GitHubPage notify={notify} />}
          {page === "models" && <ModelsPage notify={notify} />}
          {page === "lanxin" && <LanxinPage notify={notify} />}
          {page === "scheduler" && <SchedulerPage notify={notify} />}
          {page === "testlab" && <TestLabPage notify={notify} />}
          {page === "stories" && (
            <TestStoriesPage
              notify={notify}
              storyId={storyId}
              storyEdit={storyEdit}
              sessionId={sessionId}
              onOpenStory={(id) => { setSessionId(undefined); setStoryId(id); setStoryEdit(false); }}
              onEditStory={(id) => { setSessionId(undefined); setStoryId(id); setStoryEdit(true); }}
              onNewStory={(kind) => { setSessionId(undefined); setStoryId(kind === "bug" ? "new-bug" : "new"); setStoryEdit(true); }}
              onOpenSession={(id) => { setStoryId(undefined); setStoryEdit(false); setSessionId(id); }}
              onBack={() => { setStoryId(undefined); setStoryEdit(false); setSessionId(undefined); }}
            />
          )}
          {page === "verify" && <VerificationPage notify={notify} />}
          {(page === "releaseCenter" || page === "releaseRun" || page === "release" || page === "releaseV2" || page === "releaseSettings") && (
            <ReleaseCenterPage
              notify={notify}
              runId={page === "releaseRun" ? runId : undefined}
              initialTab={page === "releaseSettings" ? "settings" : page === "releaseRun" ? "runs" : releaseTab}
              onNavigate={(next) => { setRunId(undefined); setReleaseTab("runs"); setPage(next); }}
              onOpenRun={(id) => { setReleaseTab("runs"); setRunId(id); setPage("releaseRun"); }}
            />
          )}
          {page === "crash" && <CrashPage notify={notify} />}
          {page === "audit" && <AuditPage notify={notify} />}
        </div>
      </main>

      {tokenOpen && (<div className="modal-backdrop open">
        <form
          className="modal"
          style={{ width: "min(520px, 100%)" }}
          onSubmit={(e) => {
            e.preventDefault();
            setToken(tokenDraft);
            setTokenOpen(false);
            notify("令牌已保存（仅本机）");
            void refreshHealth();
          }}
        >
          <div className="modal-head">
            <div>
              <div className="modal-title">管理员令牌</div>
              <div className="modal-sub">对应服务端 SMARTPIPE_ADMIN_TOKEN；仅保存在本机浏览器。</div>
            </div>
            <button type="button" className="icon-btn" aria-label="关闭管理员令牌" onClick={() => setTokenOpen(false)}>✕</button>
          </div>
          <div className="modal-body">
            <div className="field full">
              <label>Bearer Token</label>
              <input
                type="password"
                value={tokenDraft}
                placeholder="留空表示使用 dev-open 模式"
                onChange={(e) => setTokenDraft(e.target.value)}
              />
            </div>
          </div>
          <div className="modal-foot">
            <div className="tiny">令牌只保存在本机浏览器，不会写入日志。</div>
            <div>
              <button type="button" className="btn" onClick={() => setTokenOpen(false)}>取消</button>{" "}
              <button className="btn primary" type="submit">保存</button>
            </div>
          </div>
        </form>
      </div>)}

      <div className={"toast" + (toast ? " show" : "") + (toast?.kind === "error" ? " error" : "")}>
        {toast?.message}
      </div>
    </div>
  );
}

