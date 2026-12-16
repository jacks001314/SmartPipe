# Syntropy 现有测试体系分析

日期：2026-11-20

分析对象：`D:\qax\reagent\dev\git\Syntropy`（commit `78a8dfa4`）

目的：搞清楚 Syntropy 现在到底有哪些测试设施、各自怎么触发、怎么判定、留下什么证据，再决定测试引擎应该复用哪些、补哪些，避免另起一套平行系统。

## 1. 一页结论

Syntropy 的测试体系不是一个框架，而是**六层、三种节奏**：

| 层 | 资产 | 规模（本仓库） | 是否默认门禁 | 主要产物 |
|---|---|---|---|---|
| L0 静态/质量门禁 | `pnpm verify`、lint、typecheck、依赖边界、license、codex 版本门 | 16 个步骤 | 是（本地/CI） | 退出码 + 日志 |
| L1 单元/组件/契约/安全 | Go `_test.go`；Vitest `tests/{component,contract,security}` | Go 1126 个测试文件；TS 589 个测试文件 | 是（CI 只跑部分） | 测试报告 |
| L2 打包/分发验证 | `package:e2e`、fuses 断言、SBOM、安装包校验、打包冒烟 | 多个 tools 脚本 | 是（发布流水线） | 安装包 + 校验结果 |
| L3 UI E2E | Playwright + Electron，73 个 `.spec.ts` | 73 specs | 否（显式运行） | `artifacts/playwright-results`（失败截图/trace） |
| L4 稳定性/故障注入 | `tools/stability`，56 个场景 JSON + 374KB runner + 80+ lib | 56 场景 | 否（按需体检） | `report.json`/`summary.md`/`samples.csv`/`checks.*` |
| L5 真实场景/分布式 | `integration/scenarios`（真 Master/gRPC/磁盘）；双机/多 Agent 矩阵 | 28 个 E2E 场景 + 分布式 6 阶段 + 5×2 矩阵 | 否（里程碑验收） | `report.json` + run 目录 |
| L6 人工/Agent 现场验收 | `AGENTS.md` issue 流程、`docs/qa/*`、`.agents/skills/*`、CUA 验收手册 | 按 issue | 流程约束 | Markdown + 截图 + 日志 |

三种节奏：

- **每次改动的门禁**：L0 + L1（`pnpm verify`；CI 还会在三个平台构建安装包）。
- **按需体检**：L3/L4，显式命令运行，结果进 artifacts，不进 CI。
- **里程碑/发版前验收**：L5 + L6，真实机器、真实模型、真实安装包，产出可审阅证据。

对测试引擎最重要的三条事实：

1. **Syntropy 已经有可编程控制面**：App Server（`web_backend`，Iris）暴露 `/api/*` 与 WebSocket，稳定性工具就是靠它造数据、跑 turn、读事件；不需要靠点界面。
2. **UI 已经有稳定的自动化口径**：打包产物 + `--remote-debugging-port` + Playwright `connectOverCDP`；生产构建关闭了 Node inspector fuse，所以 `_electron.launch` 不能用于发布包。
3. **`app.asar` 不可热替换**：`forge.config.ts` 无论是否 `SYNTROPY_E2E_BUILD` 都启用 `EnableEmbeddedAsarIntegrityValidation` 与 `OnlyLoadAppFromAsar`；UI 代码改动必须重新打包，而不是覆盖 asar。可热替换的是 App Server/Master/Node/Codex/插件等 `resources` 下的独立组件。

## 2. 分层全景

```text
                         ┌──────────────────────────────┐
                         │ L6 人工/Agent 现场验收        │
                         │ issue + docs/qa + 截图/日志   │
                         └──────────────▲───────────────┘
                                        │
              ┌─────────────────────────┴─────────────────────────┐
              │ L5 真实场景 / 分布式验收                           │
              │ integration/scenarios（真 Master/gRPC/磁盘）       │
              │ distributed-scenario / multiagent-matrix          │
              └─────────────────────────▲─────────────────────────┘
                                        │
      ┌─────────────────────────────────┴─────────────────────────────────┐
      │ L4 稳定性 / 故障注入（tools/stability，56 场景）                    │
      │ soak · turn · kill · ui · event-stream · network · disk · update   │
      └─────────────────────────────────▲─────────────────────────────────┘
                                        │
   ┌────────────────────────────────────┴────────────────────────────────────┐
   │ L3 UI E2E（Playwright + Electron，73 specs）                             │
   │ 隔离启动 · CDP · 截图/trace · 真实 App Server/Master/Node                │
   └────────────────────────────────────▲────────────────────────────────────┘
                                        │
 ┌──────────────────────────────────────┴──────────────────────────────────────┐
 │ L2 打包/分发验证  ·  L1 单元/组件/契约/安全  ·  L0 静态与质量门禁            │
 └─────────────────────────────────────────────────────────────────────────────┘
```

## 3. 各层细节

### 3.1 L0：静态与质量门禁

入口：`desktop_app/package.json` 的 `verify`。

组成（顺序即执行顺序）：

`check:lockfile` → `format:check` → `lint` → `typecheck` → `typecheck:e2e` → `check:exports` → `check:codex-version` → `test:codex-gate` → `test:boundaries` → `test:quality-gates` → `audit:licenses` → `test:unit` → `test:plugins` → `test:contract` → `test:component` → `test:security`。

特点：

- 纯退出码判定，适合引擎作为“源码工作区快速检查”直接调用。
- 包含依赖边界（dependency-cruiser）、渲染根/模块/Tailwind 内容检查、Codex 版本一致性门。
- 不包含 E2E、稳定性、真实场景——这三类都不进默认门禁。

CI（`.github/workflows/desktop-release.yml`）实际只跑：

- Go：`common`、`evolverse`、`syntropy_master`、`syntropy_node`、`web_backend` 五个模块的 `go test ./...`；
- 桌面：`pnpm typecheck`、`test:plugins`、`test:plugin-contracts`、`vitest run tests/component`；
- 然后三平台构建安装包并校验。

### 3.2 L1：单元/组件/契约/安全

| 类型 | 位置 | 规模 | 说明 |
|---|---|---|---|
| Go 单测 | 各 Go 模块 | 1126 个 `_test.go` | `syntropy_node` 389、`syntropy_master` 330、`common` 124、`web_backend` 89、`node_repl` 89、`computer_use_helper` 41、`evolverse` 36、`browser_host` 19、`projectfs` 7、`api` 2 |
| 组件测试 | `desktop_app/tests/component` | 297 个 | React 渲染/交互，Vitest |
| 契约测试 | `desktop_app/tests/contract` | 240 个 | 主进程/预加载/渲染层、App Server、更新器、插件宿主之间的契约 |
| 安全测试 | `desktop_app/tests/security` | 52 个 | 路径逃逸、sender policy、更新鉴权、安装/升级、卸载演练等 |
| 包内单测 | `desktop_app/packages/**` | 5 个 | `test:unit` 扫描目录 |

判定：标准测试框架退出码。失败信息自带输入/期望，Go 侧要求表驱动。

### 3.3 L2：打包与分发验证

入口与工具：

- `apps/desktop/package.json`：`package:e2e`（`SYNTROPY_E2E_BUILD=1`）、`package`、`make:windows`、`make:mac`。
- `forge.config.ts`：asar、extraResource、`FusesPlugin`。
- `scripts/assert-electron-fuses.mjs`：逐项断言 fuse 状态。
- `tools/smoke-packaged.mjs`：启动打包产物，校验 NOTICE/SBOM、fuses、首屏与截图。
- `tools/verify-installers.mjs`、`tools/smoke-windows-distribution.mjs`：安装包/分发形态校验。
- 发布流水线：Windows x64、macOS x64/arm64，Linux 走独立 retry 工作流。

关键约束（对测试引擎最重要）：

```ts
[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
[FuseV1Options.OnlyLoadAppFromAsar]: true,
```

这两项**不随 `SYNTROPY_E2E_BUILD` 改变**。因此：

- 改 Electron 主进程/渲染层代码 → 必须 `pnpm --filter @syntropy/desktop package:e2e`（或正式打包）后测；
- 不能像替换 `.exe` 那样替换 `resources/app.asar`；
- 可热替换的是 `resources/bin/*`、`resources/node/artifacts/*`、`resources/node/conf/*`、插件目录等独立组件。

### 3.4 L3：UI E2E（Playwright + Electron）

入口：

```powershell
cd desktop_app
pnpm test:e2e        # 先 package:e2e，再 playwright test
```

配置：`playwright.config.mjs`

- `testDir: tests/e2e`、`workers: 1`、`timeout: 60s`；
- 失败才留截图与 trace（`artifacts/playwright-results`）；
- `fullyParallel: false`。

启动与隔离：`tests/e2e/support/desktop-cluster.ts`

- `buildDesktopLaunchPlan()` 为每轮生成私有运行根与 `--user-data-dir`；
- 重写 `HOME/USERPROFILE/SYNTROPY_HOME/EVOLVERSE_HOME/CODEX_HOME/TEMP/TMP/TMPDIR`、`APPDATA/LOCALAPPDATA/XDG_*`；
- `SYNTROPY_APP_SERVER_URL` + `SYNTROPY_E2E_APP_SERVER_OVERRIDE=1` 指向本轮独立 App Server；
- 拒绝把真实用户目录、文件系统根、共享临时目录当运行根；清理按所有权校验。

覆盖主题（73 specs，按名称归纳）：

- 导航/侧栏/活动栏/主题/布局：`sidebar-*`、`activity-rail-*`、`settings-appearance`、`home-appearance`、`native-sidebar-material`；
- 会话与消息：`conversation-*`、`history-paging`、`session-fork`、`session-search`、`session-worktree-ui`、`retry-edit-lifecycle`、`turn-metadata`；
- 任务/Agent/团队：`task-lifecycle`（304KB）、`agent-team-settings`、`team-reasoning`、`capability-mentions`；
- 项目/文件/传输：`project-access`、`project-transfer`、`project-resource-stream`、`space-*`、`file-browser-toolbar`；
- 插件：`plugin-*`（manager/install/account/capability/directory/view）；
- 外部导入：`external-import-*`；
- 终端/SSH/端口转发：`ssh-*`、`terminal-*`、`port-forward-*`、`tmux-directory`；
- 浏览器/工具：`browser-*`、`drawio-tool`、`geometry-tool`；
- 桌面宠物/窗口：`desktop-pet*`、`node-tab-*`、`modal-focus`、`inspector-*`；
- Windows 专项：`windows-qa-all-issues`、`windows-qa-final-issues`。

显式/计费/长时用例单独放 `tests/e2e-manual`（4 specs）与 `tests/e2e-manual-runtime-kill`（1 spec），不被默认 config 发现。它们要求：

- 独立 `SYNTROPY_QA_RUN_ROOT`、`SYNTROPY_QA_EVIDENCE_ROOT`；
- 真实模型配置、真实 App Server/Master/Node/Codex；
- 证据落盘，失败即整轮 FAIL。

限制：

- 发布包关闭 Node inspector fuse，Playwright `_electron.launch` 不可用；稳定性工具改用 `--remote-debugging-port=0` + `connectOverCDP`（见 `lib/ui-app-probe.mjs`、`lib/child-process-crash.mjs`）。
- 这套 E2E 依赖仓库内 pnpm 工作区与 `package:e2e` 产物；测试机上要么有源码工作区，要么由调度下发已打包产物。

### 3.5 L4：稳定性与故障注入

入口：

```powershell
cd desktop_app
pnpm test:stability                 # soak-smoke
pnpm test:stability:all             # 全矩阵，默认跳过长跑
pnpm test:stability:all:full        # 含 soak/ui-soak
node tools/stability/run.mjs --scenario turn-smoke
node tools/stability/run-all.mjs
```

规模：

- 56 个场景 JSON（`tools/stability/scenarios/`）；
- `run.mjs` 约 374KB，按 `kind` 分派到 30+ 个 runner；
- `lib/` 80+ 个模块：App Server 启动/握手、进程树、采样、趋势拟合、网络代理、ACL 只读、bbolt 截断、CDP、模型配置、报告等。

场景家族：

| 家族 | 例子 | 注入/验证 |
|---|---|---|
| soak | `soak-smoke`、`soak-24h` | 长时间只读轮询，RSS/goroutine/磁盘/日志趋势 |
| turn | `turn-smoke`、`kill-runtime`、`memory-storm` | 真实模型 turn，全链路与恢复 |
| kill | `kill-matrix`、`kill-startup` | 强杀 Master/App Server/runtime，验证收敛与恢复 |
| ui | `ui-latency`、`ui-long-session`、`ui-soak` | CDP 附加打包产物，首屏/面板 p95/heap/longtask |
| event-stream | `event-stream-503/empty/missing/auth/...` | 断流、503、404/410、401、关窗、崩溃、双窗 |
| window/process | `window-session`、`window-churn`、`multi-window-crash`、`child-process-crash` | 窗口生命周期、子进程补回、无孤儿 |
| 故障注入 | `network-fault`、`disk-fault`、`db-corruption`、`update-fault` | loopback 代理、ACL、bbolt 截断、更新器故障 |
| 协议/资源 | `fuzz-api`、`ipc-fuzz`、`body-limit`、`conn-flood`、`large-*`、`resource` | 畸形输入、上限、句柄/内存 |
| 静态 | `invariants.mjs` | 无界缓存、整份读再截断、漏清理定时器 |

产物（`artifacts/stability/<scenario>-<timestamp>/`）：

- `report.json`：结论、环境指纹、阈值、指标、事件、逐项 checks；
- `summary.md`：人读摘要；
- `samples.csv`：逐采样时间序列；
- `turns.csv`：真实 turn 明细；
- `checks.csv` / `checks.json`：逐项判定。

判定原则（`docs/stability-test-plan.md` §6）：

- 硬失败看绝对值：崩溃、丢消息、健康度不达标、进程收敛失败、turn 失败；
- 趋势看尾部窗口：丢前一半样本再拟合；
- 短跑不下结论：`minTrendDurationMs`（默认 30 分钟）内趋势项返回 `inconclusive`；
- 延迟用相对基线：默认首轮建基线，后续劣化 15% 才算回归；
- 采样自身有开销上限：`maxSampleGapFactor` 检出 harness 被拖慢。

### 3.6 L5：真实场景与分布式

#### integration/scenarios

入口：

```powershell
node ./integration/scenarios/run.mjs -Scenario all -FixtureFiles 5000 -FixtureBigMB 512 -LargeMB 1024
node ./integration/scenarios/run.mjs -Scenario E2E-04 -LargeMB 64
```

特征：

- 启动**真实 Master 进程**（`mbot run`，独立进程 + 真实磁盘 + 真实 bbolt）；
- 用真实 gRPC 客户端（`common/mgrpc`，64MB 消息上限、2MB/8MB 流控窗口）；
- 断言磁盘结果，而不是只打接口；
- 28 个注册场景（E2E-01 在 prelude），覆盖项目登记/按需取用/大文件/冲突/续传/路径穿越/变更可见性/权限/写入日志/节点镜像/转移进度/桌面全链路/Codex turn/非源码项目/配额/保留/流式/跨机/审查撤销/附件库/附件树。

报告（`integration/scenarios/runner/report.go`）：

```json
{
  "started_at": "...",
  "master_addr": "...",
  "project_id": "...",
  "scenarios": [
    {"name":"E2E-04","gate":"P0","status":"pass","duration_ms":1234,
     "metrics":{"...":"..."},"notes":"...","error":""}
  ],
  "summary": {"pass":1,"fail":0,"pending":0},
  "run_dir": "...",
  "master_log": "...",
  "impairment": {"relay_addr":"...","rtt_ms":20},
  "perf_gates": []
}
```

运行目录 `.work/e2e/<timestamp>/` 留 `mbot.json`、`data/`、`fixture/`、`mbot.log`、`report.json`；机器可读副本进 `integration/scenarios/reports/`。

#### 分布式/多 Agent

- `tools/stability/distributed-scenario.mjs`：本机 App Server/Master/Node + SSH 远端 Linux Node，6 阶段（baseline、A2A/黑板/项目、Worker 网络分区、副作用后崩溃、双 Worker 断链、Master 重启）；用 manifest 固定 commit/制品 SHA/Codex pin/Go 版本。
- `tools/stability/multiagent-matrix.mjs`：s1–s5 × t1–t2，判定 `complete` / `noErrors` / `collaborating`，并记录相对单 Agent 的模型开销。

### 3.7 L6：人工/Agent 现场验收

`AGENTS.md` 规定：

1. 先建 issue（`[feature]/[opti]/[bug]`），写预期行为与验收场景；
2. 一个改动一个 commit，关联 issue；
3. 在实机 Syntropy 客户端走通受影响流程，把版本/提交、平台、步骤、实际结果、截图/日志评论到 issue；
4. 验收后再合并、确认远端主分支、关闭 issue。

`docs/qa/issue-383/verification.md` 是典型证据格式：

- 现象 + 修复前截图；
- 现场数据（接口返回、相位、时间戳）；
- 修复与验证步骤；
- 修复后截图；
- 回归命令与结果。

`.agents/skills/` 把流程固化成 Agent 可读技能：`project`（模块地图/数据流）、`code`（Go 规范/验证）、`stability`（体检命令/判定/坑）、`release`（发版）。`data/skills/webapp-testing` 则提供 Playwright 的通用 Web 测试方法。

## 4. 现有“测试故事”的四种载体

Syntropy 没有叫“story”的统一模型，但有四种事实上的故事载体：

| 载体 | 位置 | 结构 | 触发 | 判定 | 证据 |
|---|---|---|---|---|---|
| Issue + 验收记录 | GitHub issue、`docs/qa/<issue>/verification.md` | 现象、预期、步骤、结果 | 人工/Agent 按步骤操作 | 人审 + 截图/日志 | 截图、接口返回、日志 |
| Playwright 规格 | `desktop_app/tests/e2e/*.spec.ts` | `test/describe`，步骤与断言 | `pnpm test:e2e` / 单 spec | Playwright 断言 | 失败截图、trace |
| 稳定性场景 | `desktop_app/tools/stability/scenarios/*.json` | `name/kind/version/thresholds/...` | `run.mjs --scenario` | 逐项 check | `report.json`/CSV |
| 真实场景 | `integration/scenarios/runner/scenarios_*.go` | Go 函数 + 注册表 | `run.mjs -Scenario` | `status` + `metrics` | `report.json` + run 目录 |

还有一类“验收计划文档”（如 `docs/plugin-comprehensive-acceptance-plan.md`、`docs/windows-cua-acceptance.md`），本质是人工 story 的清单化，包含逐项验收动作与期望。

这四类正好对应我们故事模型的四个字段：

- `title` ← issue/场景名/spec 名；
- `events[].trigger` ← 命令、UI 步骤或 API 调用；
- `events[].method` ← check id / 测试标题 / 场景 id；
- `events[].expected` ← 断言/阈值；
- `body` ← 背景、前置条件、证据要求。

## 5. 可复用的执行接口（引擎视角）

### 5.1 App Server REST（首选主接口）

`web_backend`（Iris）就是桌面 App Server，默认 `127.0.0.1:8765`，也可 `--server-addr 127.0.0.1:0` 随机端口。它把 Master gRPC 包装成 HTTP，稳定性工具与桌面渲染层共用。

关键端点（按服务分组）：

| 组 | 端点示例 | 用途 |
|---|---|---|
| 健康/指标 | `GET /api/health`、`GET /api/metrics`、`GET /api/system/info` | 前置检查、采样 |
| Master | `/api/master/status`、`/detail`、`/deploy`、`/registry` | 部署/替换本地 Master |
| Node | `/api/node/*`（create/list/terminal） | 创建本地/远程 Node |
| 项目 | `/api/projects*` | 登记项目、工作区、协作者、快照 |
| 任务 | `/api/projects/{id}/tasks`、`/api/tasks/*` | 创建/启动/停止/重试/归档、事件流 |
| Agent | `/api/agents*`、`/threads`、`/messages`、`/events` | 部署 Agent、发消息、读会话与事件 |
| 工作区文件 | `/api/projects/{id}/fs/*`、`review/*`、`access:*` | 读写、审查、权限 |
| 附件/资源 | `/api/attachments:*`、`/api/resources:*` | 上传/读取证据与大文件 |
| 终端 | `/ws/terminal`、`/ws/node/terminal`、`/ws/master/terminal` | WebSocket PTY |
| 设置/技能/插件 | `/api/settings`、`/api/skills`、`/api/plugins` | 环境准备 |
| 用量/自动化/通知 | `/api/usage/*`、`/api/automations`、`/api/notifications` | 断言与证据 |

鉴权：

- 非 GET：Cookie `syntropy_desktop_session=<desktop-token>`；
- GET：可用 `?desktop_token=<token>`；
- 仅监听 loopback，token 由启动方生成。

这条接口足以支撑“API 触发 + API 断言”的故事事件，不需要 UI 点击，也不需要 Agent 自己解析界面。

### 5.2 隔离启动

App Server 支持（实测与 `lib/app-server.mjs` 一致）：

| 参数 | 作用 |
|---|---|
| `--server-addr 127.0.0.1:0` | 随机端口 |
| `--node-dir <dir>` | 组件目录（模板 + artifacts） |
| `--node-artifacts-dir <dir>` | 额外制品目录，优先于 `node-dir/artifacts` |
| `--master-data-dir <dir>` | Master 数据种子 |
| `--master-run-root <dir>` | Master 运行根 |
| `--credential-dir` / `--log-dir` | 凭据/日志隔离 |
| `--desktop-token` | 会话令牌 |
| `--desktop-handshake` | stdout 输出 `{"type":"ready","url":...}` |
| `--desktop-watch-stdin` | 父进程退出即回收 |

桌面端指向外置 App Server：

```text
SYNTROPY_APP_SERVER_URL=http://127.0.0.1:<port>
SYNTROPY_E2E_APP_SERVER_OVERRIDE=1
```

再配合 `--user-data-dir`、`HOME/USERPROFILE/SYNTROPY_HOME/CODEX_HOME/TEMP` 重写，就能做到“不碰真实安装数据”的 UI 测试。

### 5.3 CDP

打包产物启动参数：

```text
--remote-debugging-port=0
--user-data-dir=<private>
--no-first-run
```

从 `DevToolsActivePort` 取端口，`chromium.connectOverCDP(endpoint)` 附加。可做：

- `Runtime.evaluate` 注入探针/读状态；
- `Page.captureScreenshot` 截图（断 RDP 也可用）；
- `Page.crash` 模拟渲染进程崩溃；
- `Page.reload`；
- 读取 console/网络/性能指标。

### 5.4 故障注入与进程控制

- `lib/net-proxy.mjs`：loopback TCP 代理，延迟/抖动/限速/半开/断链/拒连；
- `lib/disk-fault.mjs`：Windows ACL deny / POSIX chmod 只读窗口；
- `lib/process-tree.mjs`、`killPid`/`killTree`：按 PID/进程树收敛；
- `lib/runtime-process.mjs`、`runtime-kill-command.mjs`：定位并强杀 codex runtime；
- `lib/db-corruption.mjs`/`profile-corrupt.mjs`：截断 bbolt、破坏 profile。

### 5.5 产品内 CUA 与截图

- `computer_use_helper`：Windows 原生 UIA/WGC/SendInput，提供 `list_apps`、`launch_app`、`get_window_state`、点击/输入/截图等；有签名/完整性/授权校验。
- `apps/desktop/src/main/appshots/*`：产品内双击 Alt 截图，落附件；可作为“用户视角证据”的补充。
- `node_repl`：MCP JS REPL，Agent 可用 `nodeRepl.emitImage` 产出图片内容块。

## 6. 与测试引擎的映射

| 引擎概念 | Syntropy 现有资产 | 建议适配方式 | 当前引擎状态 |
|---|---|---|---|
| 故事 `body` | issue/验收文档/scenario 描述 | Markdown 直接导入；front matter 带 `events` | 已支持 |
| `trigger_kind=shell` | `pnpm`/`node`/`go test` 命令 | 原样执行，采集 stdout/退出码 | 已支持 |
| 测试方法 `method` | 稳定性 check id、Playwright 标题、E2E 场景 id | 统一命名 `<harness>.<case>[.<check>]` | 需约定 + 解析 |
| `trigger_kind=http` | App Server `/api/*` | 引擎或 Agent 发请求，断言 JSON/状态码 | 已有 kind，缺结构化断言 |
| `trigger_kind=ui` | Playwright spec / CDP / CUA | 优先 Playwright spec；无 spec 时 CDP；最后 CUA | 仅 Agent 自由操作 |
| 证据 | `report.json`、`samples.csv`、playwright-results、截图 | 适配器读取并上传 SmartPipe evidence | 仅截图/通用文件 |
| 热替换 | `resources/bin/*`、`node/artifacts/*`、插件 | 停进程→备份→替换→健康检查→恢复 | 已支持（app.asar 除外） |
| 隔离环境 | App Server flags + desktop env | 每个会话独立 run root/端口/token | 未系统验证 |
| 批量触发 | 多个 story/spec/scenario | 逐条建 session，返回逐条结果 | 已支持 |

### 6.1 建议的方法 ID 约定

```text
stability.<scenario>.<check>      例：stability.turn-smoke.turn-completed
playwright.<spec>.<test-title>    例：playwright.settings-appearance.panel-switch
integration.<E2E-id>.<metric>     例：integration.E2E-04.throughput
smoke.<script>                    例：smoke.packaged
api.<service>.<assertion>         例：api.tasks.phase-running
ui.<flow>.<assertion>             例：ui.sidebar.no-spinner
```

这样做的好处：

- 同一方法在故事、会话快照、控制台、历史对比里稳定可 join；
- 适配器能把 harness 的 `checks[].id` 直接映射成方法，不需要 Agent 二次解释；
- 失败时能定位到具体 harness 的具体检查项。

### 6.2 建议的执行器契约

为了让“复用现有 harness”不依赖 Agent 读自然语言，建议每个适配器都遵守统一契约：

```json
{
  "schema": 1,
  "harness": "stability",
  "case": "turn-smoke",
  "status": "pass|fail|blocked|inconclusive",
  "duration_ms": 12345,
  "checks": [
    {"id":"stability.turn-smoke.turn-completed","ok":true,"value":3,"limit":">=3","detail":null}
  ],
  "artifacts": [
    {"name":"report.json","path":"artifacts/stability/turn-smoke-.../report.json","sha256":"..."},
    {"name":"summary.md","path":"...","sha256":"..."}
  ],
  "error": null
}
```

适配器职责：

- `stability`：调用 `run.mjs --scenario X --out <dir>`，读 `report.json`/`checks.json`，把每个 check 转成方法；
- `playwright`：调用 `playwright test <spec> --reporter=json`，把每个 test 的 title 转成方法，收集失败截图/trace；
- `integration`：调用 `run.mjs -Scenario <id>`，读 `report.json` 的 `scenarios[]` 与 `metrics`；
- `shell`：执行命令，按退出码 + 可选 `result.json` 判定；
- `http`：发请求，按状态码 + JSONPath 断言；
- `ui`：优先调用对应 Playwright spec；没有 spec 时走 CDP 脚本；最后才交给 CUA。

## 7. 差距与改造建议

### P0（让现有资产真正可被故事调用）

1. **执行器适配层**：在 `test-runner/src/engine` 增加 `executors/`，至少 `stability`、`playwright`、`integration`、`shell`、`http` 五个；统一输出上面的 executor 契约。
2. **隔离启动**：把 `lib/app-server.mjs` 的启动/握手逻辑移植为引擎的 `syntropy-app-server` 启动器，支持随机端口、独立 run root、token、handshake；桌面启动注入 `SYNTROPY_APP_SERVER_URL` + `SYNTROPY_E2E_APP_SERVER_OVERRIDE=1`。
3. **方法映射**：故事导入时允许 `method` 直接写 `stability.*`/`playwright.*`/`integration.*`；执行后由适配器回填 check，Agent 不再手工编造。
4. **故事导入器**：
   - 从 `.spec.ts` 生成事件（一个 `test(...)` 一个事件）；
   - 从 `scenarios/*.json` 生成事件（一个 scenario 一个事件，方法用 `stability.<name>`）；
   - 从 `docs/qa/*/verification.md` 生成事件（按“验证步骤/期望”段落）；
   - 从 issue Markdown 生成草稿，人工确认后保存。
5. **证据归集**：适配器把 `report.json`、`checks.csv`、playwright `trace.zip`/失败截图自动上传；控制台按方法展开。

### P1（真机稳定性与可复现）

6. **环境指纹**：记录 OS build、CPU/内存、电源计划、应用版本、commit、制品 SHA、Codex pin、模型 provider/model；跨机器不比较绝对数字。
7. **前置检查**：进程残留、端口占用、App Server 健康、Master 可达、打包产物新鲜度、磁盘空间；不满足直接 `blocked`，不产生假失败。
8. **失败分类**：产品缺陷 / 环境问题 / 用例不稳定 / harness 故障 / 证据不足；控制台分别展示。
9. **超时与清理**：每个会话独立 run root；结束按进程树收敛；Windows 文件句柄释放后再还原（我们已修过）。

### P2（分布式与长稳）

10. **双机编排**：109 Ubuntu 作为 Master/第二 Node，108 Windows 作为被测客户端；复用 `distributed-scenario.mjs` 的 SSH/隔离/证据思路。
11. **长稳租约**：soak/24h 场景必须独占机器，引擎需要“机器级独占租约”，不能与普通故事并发。
12. **基线管理**：稳定性/性能阈值按环境指纹分组，人工确认后才更新；引擎只读基线，不自动放宽。

## 8. 对当前引擎实现的具体影响

已经具备：

- 会话/租约/输入包/校验/解包；
- 故事库（Markdown front matter + events）；
- 单事件/部分事件/批量触发；
- 热替换（备份、停止、等待退出、恢复、`restore_steps`）；
- CDP 截图；
- 检查项/findings/证据上传；
- 控制台导入/编辑/查看/触发/结果页。

需要补的关键缺口：

| 缺口 | 影响 | 建议落点 |
|---|---|---|
| 没有 harness 适配器 | 只能靠 Agent 自由执行命令，方法不可复现 | `test-runner/src/engine/executors/*` |
| 没有 App Server 隔离启动器 | 只能测真实安装，容易污染/互相干扰 | `test-runner/src/engine/syntropy/app-server.ts` |
| 故事不能直接引用 spec/scenario | 导入靠手写 | `backend/internal/testlab/story.go` 增加 `source`/`harness` 元数据 |
| 证据只收截图/通用文件 | 稳定性/Playwright 的结构化产物丢失 | `job-state.ts` + `mcp.ts` 扩展 artifact 类型 |
| 无环境指纹 | 结果不可比 | session spec + engine report |
| 无前置检查 | 环境问题被当产品失败 | `host.ts` preflight |

最小可行增量（不建议一次全做）：

1. `shell` 执行器 + 结果文件契约（先让 `run.mjs`/`go test`/`playwright` 都能被调用）；
2. `stability`/`playwright` 两个解析器（把 `report.json`/JSON reporter 转 checks）；
3. App Server 隔离启动器（先支持 `--server-addr/--node-dir/--master-*` + handshake）；
4. 故事导入器（先支持 `scenarios/*.json` 与 `*.spec.ts`）；
5. 证据上传扩展（`report.json`/`checks.csv`/`trace.zip`）。

## 9. 结论

Syntropy 现在的测试系统是**成熟的、分层的、以真实进程和真实安装为荣**的体系，但它的“故事”分散在 issue、Playwright spec、稳定性 JSON、Go 场景四种载体里，缺少统一的：

- 故事模型（事件 → 方法 → 期望）；
- 执行器契约（结构化 checks + artifacts）；
- 跨载体的证据归集；
- 按需隔离环境（不碰真实安装）。

我们的测试引擎不应该重写 Playwright/稳定性 runner/真实场景 runner，而应该做**编排层 + 适配层 + 证据层**：把 Syntropy 已有资产变成可被故事调用、可被控制台审阅、可被历史对比的测试单元。


