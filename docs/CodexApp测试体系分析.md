# Codex App 逆向仓库的测试体系分析

日期：2026-11-20

分析对象：`D:\qax\reagent\dev\git\codex_app_rev`（3 个 commit，最新 `28388cb`；无包管理文件、无 CI 配置）

目的：搞清这套资料"怎么证明一个行为成立"。它既是 Codex app 的协议事实来源，也沉淀出一套可复用的**取证式测试方法论**。本文件只提炼与 SmartPipe 测试引擎相关的部分，逐条区分"已验证"与"推断"。

> 前置定性：这不是 Codex app 的源码仓库，而是**逆向取证 + 协议重建**仓库。`code/` 是从 `app.asar` 抽取并格式化的 JS/CSS 快照（生产包无 sourcemap，标识符已被压缩丢失）。因此它不可能提供单元测试，只能提供**静态证据 + 运行时探针**。

## 1. 一页结论

一句话：**它用"自带 fixture 的探针 + 分等级的证据 + 落盘的 JSON 报告"取代断言库和 CI 门禁。**

| 层 | 资产 | 规模 | 触发方式 | 产物 |
|---|---|---|---|---|
| E0 证据分级 | `README.md`、`evidence.md` §1 | 覆盖全部文档结论 | 人工遵守 | 每条结论带 A/B/C 等级 + 采集边界表 |
| E1 静态抽取流水线 | `code/tools/*.mjs` | 6 个版本快照（26.903 / 26.928 / 26.1013 / 26.1016 / 26.1103 / 26.1106） | 手动重跑 | `inventory.json`、`_INDEX.json`、`_CATALOG.json`、各注册表 JSON |
| E2 运行时探针 | `probe/*.mjs` | 9 个脚本，9 条结论 | 手动 + 真机 `codex.exe` | `probe-report.json` + 控制台 `N/M 调用成功` |
| E3 二进制协议矩阵 | `codex_compute_use/tools/*.py` | 4 个脚本、29 个用例 | 手动 + 真机 CUA helper | `method_validation_matrix.json` |
| E4 一致性自检 | `.work/selfcheck.mjs`、`.work/verify-numbers.mjs` | 4 类检查 | 手动 | 控制台输出（缺链接 / 坏 JSON / 对账差异） |

三条要害，也是它最值得借鉴的地方：

1. **判定产物是 JSON 报告，不是退出码**。探针只负责"调用 + 记录"，是否通过由人（或 agent）对报告与文档判定。与 CI 相反，但对"Agent 在真机上探索未知行为"非常合适。
2. **每个探针自带 fixture、只写临时目录、不碰用户 `~/.codex`**。这是它能反复跑、能并发跑、敢在开发机上跑的前提（`probe/README.md` 明确写了这条只读性说明）。
3. **负向用例占绝大多数**。`probe_matrix.py` 的 29 个用例里 27 个是"缺参 / 假窗口 / 未知方法"，断言的是**错误契约**（报什么错、是否带 `approvalRequest`、helper 是否退出），不是业务正确性。

它**没有**的东西：没有 CI、没有测试运行器、没有覆盖率、没有前置/后置钩子、没有并行调度。所有脚本都是"人手动跑一条命令、读一段输出"。这是取证型仓库的合理形态，但说明它只能当**方法论参考**，不能直接当引擎骨架。

## 2. 分层全景

```text
┌──────────────────────────────────────────────────────────────────┐
│ E4 一致性自检   链接可达 · JSON 可解析 · 引用存在 · 文档数字对账   │
└───────────────────────────────▲──────────────────────────────────┘
                                │ 校验下面所有层的产物
┌───────────────────────────────┴──────────────────────────────────┐
│ E0 证据分级 A/B/C     （贯穿全部结论的标注纪律 + 采集边界声明）    │
└───────────────────────────────▲──────────────────────────────────┘
             ┌──────────────────┴───────────────────┐
             │                                      │
   ┌─────────┴──────────────┐          ┌────────────┴─────────────┐
   │ E2 运行时探针           │          │ E3 二进制协议矩阵         │
   │ probe/*.mjs   (9)      │          │ probe_*.py   (4)         │
   │ 真 codex app-server    │          │ 真 CUA helper JSONL      │
   │ fixture + 临时 CODEX_HOME│         │ 假窗口 / 缺参 / 未知方法  │
   └─────────▲──────────────┘          └────────────▲─────────────┘
             │   证明"方法存在、行为与文档一致"       │
   ┌─────────┴──────────────────────────────────────┴─────────────┐
   │ E1 静态抽取流水线   app.asar → 清单 / 注册表 / 文案 / 模块快照  │
   └──────────────────────────────────────────────────────────────┘
```

## 3. 各层细节

### 3.1 E0：证据分级

`evidence.md` §1 定义三档：

| 等级 | 定义 | 在本文语境下的含义 |
|---|---|---|
| A | 安装包直接证据：`AppxManifest.xml`、ASAR 目录结构、bundle 中的资源名、字符串字面量、i18n `description`、静态逻辑 | 只证明"客户端里有这段实现/文案"，**不证明当前账号可用** |
| B | 本仓库直接证据：`desktop_app`、`api/proto`、`syntropy_master`、`syntropy_node` 源码 | 已于 2026-09-09 之后漂移，未重新核验 |
| C | 结构推断：由 bundle 命名、组件边界、状态组合、调用形态推断 | 正文逐处标注 |

方法论的支点（`README.md`、`.agents/skills/revert/SKILL.md` 都强调）：**minified 代码丢掉了标识符，但保留了每一个字符串字面量**；React-Intl 描述符 `{id, defaultMessage, description}` 中的 `description` 是开发者写给翻译者的意图说明，信息量最大。典型反例：`settings.general.followUpQueueMode.interrupt` 的 `defaultMessage` 是 `Steer`，只看 id 会误判成"打断"。

配套的 `evidence.md` §8 还有一张**采集边界声明表**（静态分析 ✅ / 运行时插桩 ❌ / 读凭据 ❌ / 改安装目录 ❌）。每份 `code/app-*/README.md` 结尾都有"边界"小节重复声明。

结论：这套分级解决的是**文档可信度**，不是代码正确性。它能防止"把推断写成事实"，但给不出通过/失败判定。

### 3.2 E1：静态抽取流水线

链路（26.1106，脚本已按版本冻结为 `*-261106.mjs`，见 `code/app-261106/README.md` §5）：

```text
inventory.mjs                  → inventories/inventory-261106.json（全量条目基线）
chunkmap-261106.mjs            → chunk id → 文件名/hash 映射
scan-messages-261106.mjs       → 每个 chunk 的 i18n 消息与字面量
cluster-261106.mjs             → 按 i18n 命名空间聚类成模块
plan-261106.mjs                → 抽取计划
extract-plan-261106.mjs        → code/app-261106/<module>/*.js
settings-map-261106.mjs        → settings/_SETTINGS_MAP.json + _SETTINGS_CHUNKS.json
commands-261106.mjs            → main-process/_COMMAND_TABLE.json
ipc-channels-261106.mjs        → main-process/_IPC_CHANNELS.json
routes-261106.mjs              → app-shell/_ROUTES.json
```

每个版本目录的产物形态固定，可被别的脚本消费：

- `_INDEX.json`：`archive_path`、原始大小、sha256、格式化器、**选中原因**、消息数；
- `_CATALOG.json` / `_MODULE_INDEX.json`：模块级 i18n、props、import、字面量统计；
- `_APP_SERVER_METHODS.json`、`_IPC_CHANNELS.json`、`_ROUTES.json`、`_SETTINGS_MAP.json`：**机读注册表**，带 `generated_at` / `app_version` / `source`。

两条工程经验：

- **数字 chunk id 每周重排**，不能拿 id 做跨版本 diff；模块归属只能靠 i18n 命名空间得分聚类（因此标 C 级）。
- 只入库代表性 chunk（26.1106：195 个 webview + 29 个 main-process），大共享 bundle 只落在 gitignore 的 `.work/big-*`，用时再生成。

### 3.3 E2：运行时探针（最值得借鉴的一层）

9 个脚本，对应 `probe/README.md` 的 9 条结论：

| 脚本 | 验证的问题 |
|---|---|
| `plugin-rpc-probe.mjs` | app-server 是否实现 plugin/marketplace/skills RPC，以及被什么 gate 拦住 |
| `plugin-config-probe.mjs` | 声明式配置只在 `local` 来源生效 |
| `plugin-git-config-probe.mjs` | Git 来源在 `config.toml` 里的键名 |
| `plugin-git-declarative-probe.mjs` | Git 来源的声明式安装链路 |
| `plugin-mirror-usability-probe.mjs` | 节点产出的插件镜像能否被真实 codex 使用 |
| `hooks-config-probe.mjs` | `hooks` 段在 `config.toml` 的形状 + 信任门控 |
| `turn-ended-probe.mjs` | 打断回合时是否调用 `cua_repl.turn_ended` |
| `mcp-reload-probe.mjs` | `config/mcpServer/reload` 到底重读什么（Q1–Q5） |
| `mcp-oauth-probe.mjs` | MCP OAuth 登录链路与凭据复用边界（Q1–Q6） |

统一骨架（`plugin-rpc-probe.mjs` 为典型）：

1. `buildFixture()` 在临时目录生成完整 fixture（`marketplace.json`、`plugin.json`、skills 目录、`.mcp.json`）；
2. 独立 `CODEX_HOME = <tmp>/codex-home`，**不读不写用户真实的 `~/.codex`**；
3. `spawn` 真实 `codex.exe` app-server，按行 JSONL 收发，按 request id 关联响应；
4. 每条调用累积进 `report[]`：`{name, request, status: OK|ERR, error, <renderer 摘要>}`；
5. **单条失败不中断**，以便区分"能力不存在"和"能力存在但被 gate 拦住"；
6. 结束时 kill 子进程，写 `probe-report.json`（含 `exe`、`work`、`report`、`notifications`、`stderr`）；
7. 控制台最后一行 `N/M 调用成功；完整结果: <path>`。

这条骨架的价值不在断言，而在**可复现地采集"未知系统"的行为**：任何一个新组件，先写一个这样的探针，比读文档快得多。

### 3.4 E3：二进制协议矩阵

对象是 `codex-computer-use.exe`：`--parent-pid <pid>` 启动，stdin/stdout 行式 JSON，`meta` 里带 `x-oai-cua-request-budget-ms`、`x-oai-cua-approved-app`、`session_id`、`turn_id`。

| 脚本 | 职责 |
|---|---|
| `probe_protocol.py` | 单请求探针：保持 stdin 打开、按 id 关联、非 JSON stdout 收进 `events[]`、超时杀进程 |
| `probe_session.py` | 同一 helper 进程内多步会话（验证跨请求状态） |
| `probe_matrix.py` | 29 个用例矩阵，落 `evidence/method_validation_matrix.json` |
| `probe_fields.py` | 用 serde 解析错误反推每个方法的必填字段与类型 |

矩阵每项的结构：`{case, method, params, probe_exit, probe_stderr, ok, error, approval_request, result_type, helper_exit_code}`。用例设计是先"未知方法 / 全缺参"，再"假窗口 id（`id: 4294967295`）+ 有效参数"，逐步逼近校验层，**全程不碰真实窗口**。

`probe_fields.py` 的思路尤其值得记：不依赖文档，靠**故意传错触发的解析错误信息**反推 schema —— 这正是"无文档系统"的 schema 发现手段。

### 3.5 E4：一致性自检

`selfcheck.mjs`（`code/app-261106` 版）做四件事：

1. 遍历全仓库 Markdown，检查所有相对链接目标是否存在；
2. 快照目录内 `.js/.css` **文件名不重复**；
3. `code/`、`inventories/`、根目录所有 JSON **可解析**；
4. 注册表引用的 chunk 在本地存在（`_SETTINGS_MAP.json`、`_SETTINGS_CHUNKS.json`、`_ROUTES.json`）。

`verify-numbers.mjs` 做交叉对账：把文档里的数字（i18n 条数、模块数、设置 slug 数、app-server 方法总数）与 JSON 里的实际值比一遍，不一致就打出来。

定位：它断言的不是"代码对"，而是**"文档没撒谎、索引没断链"**。对任何"文档 + 机读索引"双产物的系统，这几条检查都直接可用。

### 3.6 版本基线（E1 的副产物，但独立成纪律）

`inventories/` 存 6 份全量 `app.asar` 条目清单：26.903（9,035 条）、26.928（20,982）、26.1013（21,396）、26.1016（21,559）、26.1103（20,127）、26.1106。缺 26.901 / 26.908 / 26.1007，`inventories/README.md` 明确写了这三段缺口"导致中间态无法回填"。

硬约束：**MSIX 升级会替换整个版本目录，旧 `app.asar` 事后不可恢复**，所以升级前必须先跑一次 `inventory.mjs` 存档。这条纪律同样适用于我们的热替换：**替换前先备份 + 记录 hash，换完再对账**。

## 4. 它验证出来的可测试接口（引擎视角）

以下都是 A 级（安装包内可见的代码与注册表），已在 26.1106 快照核对。

### 4.1 app-server JSON-RPC（主接口）

`code/app-261106/main-process/_APP_SERVER_METHODS.json`：17 组、共 **189 个方法**。

| 组 | 数量 | 组 | 数量 |
|---|---:|---|---:|
| `thread` | 83 | `item` | 22 |
| `account` | 21 | `fs` | 11 |
| `turn` | 10 | `mcpServer` | 7 |
| `process` | 6 | `plugin` | 5 |
| `app` / `command` / `config` / `model` | 各 4 | `hook` / `skills` / `feedback` | 各 2 |
| `browser` / `experimental` | 各 1 | | |

对引擎的意义：`thread/*`、`turn/*`、`item/*` 足以驱动一次完整会话；`plugin/*`、`skills/*`、`config/mcpServer/*` 足以热装配；`fs/*` 可直接读写工作区。

### 4.2 主进程 IPC

`_IPC_CHANNELS.json`：26 个 `codex_desktop:*` 频道，含 `get-build-flavor`、`get-initial-sidebar-bootstrap`、`take-initial-switch-status`、`trigger-sentry-test`、`connect-app-host`、`network-online` 等，且带 `added_vs_26_1103` / `removed_vs_26_1103` 差分。只在进程内可用，引擎不能直接打；但 `trigger-sentry-test` 这类频道说明**产品本身预留了自检入口**。

### 4.3 CDP

`--remote-debugging-port=0` + 独立 `--user-data-dir` → 读 `DevToolsActivePort` → `/json/version` → `Target.createTarget` / `Page.enable` / `Runtime.enable` / `Accessibility.getFullAXTree` / `DOM.getBoxModel` / `Input.dispatchMouseEvent` / `Page.captureScreenshot`。已在 Syntropy 侧跑通，是截图与 AX 断言的底层。

### 4.4 Computer Use helper

`codex-computer-use.exe --parent-pid <pid>`，20 个方法：`diagnostic_state`、`list_apps`、`list_windows`、`get_window`、`launch_app`、`get_window_state`、`activate_window`、`perform_secondary_action`、`set_value`、`click_element`、`scroll_element`、`click`、`drag`、`scroll`、`type_text`、`press_key`、`start_audio_recording`、`stop_audio_recording`、`close`、`end_turn`。这是"没有 CDP 也要能点界面"的兜底通道。

### 4.5 产品内置的 Playwright 风格接口

`@oai/browser-desktop` 暴露 `locator_*` 一族（click / fill / press / wait_for / count / all / text_content / inner_text / get_attribute / is_enabled / select_option / set_checked / download_media / evaluate / evaluate_all / dblclick / press_sequentially / and / or / frame_locator），并有 `getByTestId` → `internal:testid=[data-testid=...]` 的专门映射。

生产包里确有真实 `data-testid`（`popcorn-annotation-editor`、`popcorn-find-bar`、`popcorn-viewport-host`、`popcorn-edit-toolbar`、`popcorn-editor-surface`、`popcorn-formula-bar`、`popcorn-presentation-insert-button`、`popcorn-document-page-frame`、`window-zoom-banner` 等）。结论：**Codex app 的 UI 选择器是稳定契约，不是猜测**。

### 4.6 测试钩子与 feature gate

主进程有 `recordAndReplay` 特性位（经 `electron-desktop-features-changed` 事件下发）；`experimentalFeature/list` 暴露 140 项 feature gate；`allowDevtools` 只对 internal build 开放；`NODE_ENV=test` 有独立分支。命令行还支持 `--user-data-dir=`、`--open-project`、`--pinned-chatgpt-webview-url=`、`--chatgpt-shell=`、`--codex-update-attempt=`。

对我们最有用的是 `--user-data-dir=`（隔离）与 `experimentalFeature/list`（可枚举、可按开关构造故事前置条件）。

## 5. 与 Syntropy 的对照

| 维度 | Codex app（逆向仓库视角） | Syntropy（见 `docs/Syntropy现有测试体系分析.md`） |
|---|---|---|
| 体系性质 | 取证：证明"存在什么、契约是什么" | 回归：证明"改完没坏" |
| 分层 | E0 证据分级 / E1 静态抽取 / E2 运行时探针 / E3 协议矩阵 / E4 自检 | L0 门禁 / L1 单测 / L2 打包 / L3 UI E2E / L4 稳定性 / L5 真实场景 / L6 验收 |
| 判定方式 | JSON 报告 + 人工比对 | 退出码 + `report.json` + 阈值 |
| 自动化程度 | 无 CI，全手动 | `pnpm verify` + CI + 显式按需 |
| 故事载体 | 逆向文档 + 探针脚本 | issue / Playwright spec / stability JSON / integration Go 场景 |
| 隔离手段 | 临时 `CODEX_HOME` + fixture | 私有 run root + `--user-data-dir` + `--node-dir` |
| 可编程接口 | app-server 189 方法 / IPC 26 频道 / CDP / CUA JSONL | App Server REST + WS / CDP / CUA |
| 多版本 | 强（6 份 inventory + 版本 diff） | 弱（无跨版本基线） |
| 失败恢复 | 无（探针不重试） | 有（热替换回滚、health check） |

一句话：**Codex app 那套教我们"怎么把未知行为变成可复现的证据"，Syntropy 那套教我们"怎么把已知行为变成可回归的门禁"。引擎必须两者都会：故事的前半段是探索（探针形态），后半段是回归（断言形态）。**

## 6. 对 SmartPipe 测试引擎的启示

### 6.1 可以直接搬的四个机制

| 机制 | 出处 | 在引擎里的落点 |
|---|---|---|
| **探针骨架**：fixture + 临时目录 + JSONL RPC + `report[]` + `N/M` 汇总 + 报告落盘 | `probe/*.mjs` | `test-runner/src/engine/agent.ts` 的探针式故事：让 Agent 先"探测"再"断言"，探测结果进证据包 |
| **方法 × 参数矩阵**：未知方法 / 缺参 / 假 id / 参数组合，断言错误契约 | `probe_matrix.py` | 组件升级后的自检故事（如 App Server 换版本后跑一遍方法矩阵），产物进 `reports/` |
| **schema 反推**：用故意传错触发的解析错误发现必填字段 | `probe_fields.py` | 新组件接入时自动生成方法说明，而不是等文档 |
| **产物自检**：链接可达 / JSON 可解析 / 引用存在 / 文档数字对账 | `selfcheck.mjs`、`verify-numbers.mjs` | 故事索引与控制台：故事 YAML 引用的执行器是否存在、报告字段是否齐全、文档里的数量与索引是否一致 |

### 6.2 不该照搬的

- **A/B/C 证据分级**：那是对"文档可信度"的分级，引擎要的是"用例通过/失败"。若要保留，最多在故事里加一个 `evidence: static|runtime|manual` 字段，表示该故事的证据强度，而不是给每条断言打分。
- **静态抽取流水线**：`asar` 反编译属于逆向工具链，和测试引擎职责无关；引擎只消费它产出的注册表 JSON（如方法清单），不负责生成。
- **手动触发**：引擎必须能被调度器（SmartPipe 的测试调度）拉起，不能要求人敲命令。

### 6.3 需要改造才能用的

1. **探针只记录不判定**。引擎要在 `probe-report.json` 之上加一层 `verdict`（`pass`/`fail`/`error`），否则调度器无法自动收敛。
2. **探针无并发、无超时预算**。矩阵 29 个用例是串行 `subprocess.run`；引擎里要按 job 超时和并发上限约束，并且每个子进程都要能被 job 取消。
3. **探针会启动真实进程但不管残留**。`probe_protocol.py` 靠 `finally` kill；引擎里要接管进程树（Syntropy 侧 `stability/lib` 已有实现），否则热替换场景会留下孤儿进程。
4. **报告没有统一 schema**。9 个 mjs 脚本的 `report[]` 字段各写各的；引擎应定义统一的 `probe` 报告 schema（`case`、`target`、`request`、`status`、`error`、`evidence`、`duration_ms`），让控制台能统一渲染。

### 6.4 与现有设计的衔接

- 已写入 `docs/Syntropy测试引擎设计.md` §2.3 的"可复用资产"表描述的是**回归侧**；本文件的 §3.3/§3.4 补的是**探索侧**，两者在"故事"这一层合并：同一个故事可以既有探针步骤（发现现状）也有断言步骤（判定是否符合预期）。
- `test-runner/scenarios/syntropy/` 下新增的故事，建议沿用探针的命名与产物约定（`report.json` 落 job 目录、末尾打印汇总行），这样控制台与证据包不用为两种故事写两套渲染。

## 7. 结论

Codex app 逆向仓库的"测试体系"本质是一套**取证纪律**，而不是测试框架：分等级的证据、可重跑的探针、落盘的 JSON、对账式自检。它最有价值的三个可迁移点，按优先级排序是：

1. **fixture 隔离的探针骨架** —— 让 Agent 能安全地在真机上把未知行为变成报告；
2. **方法 × 参数矩阵 + schema 反推** —— 组件换版本后，用它证明"契约没变"或"变了在哪"；
3. **产物自检** —— 保证故事索引、报告字段、文档数字三者不漂移。

它的短板同样明确：没有判定、没有调度、没有并发、没有清理。这四项恰好是 SmartPipe 测试引擎已经在做的事，因此**正确的做法不是复制它，而是把它的"探索能力"嵌进我们已有的"回归 + 调度"骨架里**。
