# Qwen Code 的 IDE 测试体系分析

日期：2026-11-20

对象：`QwenLM/qwen-code`，浅克隆 HEAD `58a8dcdf`（2026-11-20 10:20 +0800）

关注面：`packages/vscode-ide-companion`（VS Code 扩展）、`packages/core/src/ide`（CLI 侧 IDE 客户端）、`packages/acp-bridge`（IDE ↔ Agent 协议）、`packages/web-shell`（浏览器版 IDE 外壳）。

## 1. 一页结论

**他们不启动 VS Code 来测 IDE。**

测试边界画在"扩展自己起的那个本地服务"上：扩展在真实 VS Code 里只做三件事——读 `workspaceFolders`、调 `vscode.diff`/`vscode.commands`、起一个 `localhost` 的 MCP/HTTP 服务。测试里前两件被 `vi.mock('vscode')` 替掉，第三件**真跑**（真端口、真 `fetch`）。

| 层 | 手段 | 规模 |
|---|---|---|
| L1 扩展单测 | Vitest + 手写 `vi.mock('vscode')` stub | 46 个测试文件 / 18,306 行；其中 19 个 webview 用例走 jsdom |
| L2 IDE 服务契约 | 真 `IDEServer` + 真端口 + 真 `fetch` | `ide-server.test.ts` 18.6 KB |
| L3 客户端与协议 | mock transport / fake channel harness | `ide-client.test.ts` 38.6 KB；`bridge.test.ts` 1.6 MB |
| L4 Web 外壳 E2E | Playwright + 假 daemon（`page.route`） | 135 个 spec / 55,712 行；`mockDaemon.ts` 103 KB |
| L5 生成物门禁 | schema 漂移、NOTICES 漂移、bundle 守卫、manifest 断言 | `ci.yml` 若干 step |

最重要的一个否证：**仓库里没有任何 `@vscode/test-electron` / `vscode-test`**（全仓检索只命中一个同名 CSS 变量 `--vscode-testing-iconPassed`）。发布流程 `release-vscode-companion.yml` 只做 `npm run test:ci` → `vsce package` → `vsce publish`，**没有 `code --install-extension` 冒烟**。

所以：他们测的是"IDE 背后的协议与状态机"，不是 IDE 本体。逻辑覆盖极厚，最后一公里（真激活、真渲染、真 diff）完全靠人工。

## 2. L1：扩展单测——手写 vscode stub

- 每个测试文件各自 `vi.mock('vscode', () => ({...}))`，没有共享 mock 包、没有 `__mocks__/vscode`。
- 最大的两个：`src/webview/providers/WebViewProvider.test.ts`（121 KB，84 个 `it`）、`src/webview/EmbeddedApp.test.tsx`（107 KB）。
- webview 用例在文件头写 `/** @vitest-environment jsdom */`，用 `createRoot` + `act` 手搓渲染，并设 `IS_REACT_ACT_ENVIRONMENT`——不引 `@testing-library/react`。
- 覆盖：命令注册、消息路由（`MessageRouter` + 各 `*MessageHandler`）、会话状态、设置写入（`settingsWriter.test.ts` 28 KB）、diff 编排（`diff-manager.test.ts` 20 KB）、打开文件跟踪、路径与 URL 资源处理。
- 不覆盖：扩展 activation 顺序、view 生命周期、webview 真实渲染、diff editor 的真实交互。

值得注意的副作用：46 份互不相同的 stub 已经出现形状漂移（同一个 `window.createWebviewPanel` 在不同文件里字段不同）。这是"零依赖"换来的维护成本。

## 3. L2：IDE Server 当作服务测（最值得学的一层）

`src/ide-server.ts` 在扩展进程内起 Express，暴露 `POST /mcp` 与 `GET /mcp`（streamable HTTP MCP，供 CLI 连接）。

`ide-server.test.ts` 的做法：

1. `new IDEServer(mockLog, mockDiffManager)` 起**真实服务器**；
2. `vi.mock('node:fs/promises')` 捕获 port/lock 文件写入，断言 `~/.qwen/ide/<port>.lock` 的结构（`pid`、`workspaceFolders`、`port`、`authToken`）；
3. `fetch('http://localhost:<port>/mcp')` 发真实请求，断言 401（无 token）/ 406 / 200；
4. 把 `node:crypto.randomUUID` mock 成固定值，断言 token 一致。

这一层把"扩展能力"压缩成一条本地 HTTP 契约：**不需要 IDE，也能验证 90% 的 IDE 集成行为**（端口协商、鉴权、workspace 上报、MCP 会话）。

## 4. L3：CLI 侧与 IDE ↔ Agent 协议

- `core/src/ide/detect-ide.ts` 完全靠环境变量识别宿主：`TERM_PROGRAM=vscode`、`CURSOR_TRACE_ID`、`REPLIT_USER`、`CODESPACES`、`__COG_BASHRC_SOURCED`、`TERM_PRODUCT=Trae`、`MONOSPACE_ENV`。**测试里设 env 就等于"运行在 Cursor / Codespaces 里"**，不需要装这些 IDE。
- `core/src/ide/ide-client.test.ts`（38.6 KB）：mock `StreamableHTTPClientTransport` / `StdioClientTransport`，断言 port 优先于 stdio、容器内回退 `host.docker.internal`、auth 头、workspace 路径校验、ENOENT 兜底。
- `core/src/core/core-tool-scheduler-execution-ide.test.ts`：spy `IdeClient.getInstance`，断言"容器内执行时不得打开宿主 IDE 的 diff"。
- `packages/acp-bridge`：`bridge.test.ts` 1.6 MB、`bridgeClient.test.ts` 193 KB、`transcript-replay.test.ts` 118 KB、`eventBus.test.ts` 90 KB、`sessionArtifacts.test.ts` 304 KB。整条 IDE ↔ Agent 协议用 in-memory channel 与 `channel-harness.ts`（16 KB）跑，覆盖握手、超时、权限中介、回放、压缩、进程注册表。
- `packages/cli/src/ui/commands/ideCommand.test.ts`：`/ide` 命令的连接/重连/断开，全 mock。

这一层的判定口径是"协议正确"，不是"IDE 正确"。

## 5. L4：Web 外壳——Playwright + 假 daemon

`packages/web-shell` 是浏览器里的 IDE 外壳（不是 VS Code 扩展），它的 E2E 是独立一套：

- 135 个 spec / 55,712 行，含 `web-shell.smoke.spec.ts`（88 KB）、`web-shell.trajectory.spec.ts`（86 KB）、`web-shell.files.spec.ts`（97 KB）。
- `client/e2e/utils/mockDaemon.ts`（103 KB）：用 `page.route` 拦截后端请求，构造完整的 daemon 会话模型（session / group / artifact / hooks / mcp / voice / git / PR），并能在测试中推送 SSE 事件（`assistantTextEvent`、`permissionRequestEvent`、`turnCompleteEvent`）。
- `playwright.config.ts`：CI 下 `retries: 2`、`trace: on-first-retry`、`screenshot: only-on-failure`、`video: retain-on-failure`、`expect.timeout: 20s`、`webServer` 自起 Vite。
- 视觉基线单独一套 `playwright.visuals.config.ts`，与功能 E2E 隔离。

思路很清晰：**真实浏览器 + 假后端**，把 UI 回归从"要不要起整套服务"里解耦出来。

## 6. L5：生成物与元数据门禁

| 门禁 | 位置 | 做法 |
|---|---|---|
| manifest 断言 | `src/package.test.ts` | 断言命令标题、Activity Bar view 的 `when` 未被加条件（防止入口被隐藏） |
| settings schema 漂移 | `ci.yml` | `generate:settings-schema` 后 `git status --porcelain` 检查 `schemas/settings.schema.json`，脏了就失败 |
| NOTICES 漂移 | `ci.yml` | 重新生成 `NOTICES.txt` 后比对，脏了就提示重跑 |
| 浏览器 bundle 守卫 | `imageSupport.bundle.test.ts` | 用 esbuild 真打包，断言产物不含 `@qwen-code/qwen-code-core` |
| 配置自检 | `scripts/tests/unit-vitest-configs.test.ts` | 对 vitest 配置本身写断言（超时/覆盖率开关的一致性） |
| 测试量监控 | `.github/scripts/check-test-growth.mjs` | 统计 PR 新增测试行，阈值 2000 行，只警告不阻塞；注释记录 2026-09 的 core/cli/web-shell 测试行/生产行 ≈ 1.84 |

这一组和 Codex app 逆向仓库的 `selfcheck.mjs`、`verify-numbers.mjs` 是同一类东西：**检查"生成物与源码是否一致"，而不是检查业务逻辑**。

## 7. 成本治理

- `vitest.config.ts`（扩展包）：`testTimeout` 默认 15s，ECS 共享 runner 上 60s；`maxWorkers` 在 ECS 上压到 25%；`reporters: ['default','junit']`；coverage 只在 `QWEN_CI_COVERAGE=1`（= main 合并后）开启。
- `e2e.yml` 顶部注释直言："E2E is slow and currently flaky, so it is NOT in the merge queue"，只在 main push、夜间、手动跑。
- 独立的 `qwen-ci-flaky-rerun.yml` 负责重跑。

## 8. 缺口（对我们最有价值的部分）

1. **没有真 IDE**：扩展激活失败、命令未注册、webview 白屏、diff editor 打不开这类问题，单测可以全绿。
2. **没有 vsix 安装冒烟**：发出去的包能不能装、装上能不能激活，不进 CI。
3. **没有 IDE 版本矩阵**：`engines.vscode` 声明 `^1.96.0`，但没有跨版本验证，也没有 Cursor / Windsurf 验证。
4. **没有 IDE 内截图基线**：浏览器版有 visuals，VS Code 内没有。

## 9. 与 Syntropy、Codex app 逆向仓库的定位对比

| 维度 | Qwen Code | Syntropy | Codex app 逆向仓库 |
|---|---|---|---|
| 测什么 | IDE 背后的协议与状态机 | 产品本体（六层回归） | 未知客户端的行为事实 |
| 主要手段 | Vitest + mock 宿主 + 真本地服务 | Playwright/CDP + 稳定性工具 + 真 Master | 静态抽取 + 运行时探针 + 协议矩阵 |
| 是否起真实宿主 | **否**（无 `@vscode/test-electron`） | 是（真 Electron + 真安装包） | 是（真 `codex.exe` app-server） |
| 判定 | 断言 + junit | 退出码 + report.json | JSON 报告 + 人工比对 |
| 缺口 | 真 IDE 最后一公里 | 探索式取证能力弱 | 无回归、无调度 |

三者正好互补：Qwen 证明了"协议层可以测得很便宜"，Syntropy 证明了"真机回归必须存在"，Codex rev 证明了"未知行为要先用探针取证"。

## 10. 对 SmartPipe 测试引擎的启示

可以直接搬：

1. **IDE Server as service**：把"Syntropy 桌面 + App Server"也切成"服务契约"与"UI 呈现"两段。服务契约（`/api/*`、`/ws/*`、端口协商、鉴权）不需要桌面就能测，放进 `gate` 故事；只有 UI 段才需要独占桌面 lease。这能把大量 job 从"必须排队等真机"变成"可并发"。
2. **mockDaemon 式的假后端**：SmartPipe 控制台前端（`web/`）如果要做 UI 回归，照搬 `page.route` 假后端 + Playwright，比每次连真后端稳定得多。
3. **生成物漂移门禁**：把 `settings schema`、故事索引、报告字段这类"生成物 vs 源码"的对账做成 `gate` 故事，正好对应之前建议的 P2-4 自检。
4. **环境变量伪装宿主**：`TERM_PROGRAM` / `CURSOR_TRACE_ID` 这种设计，我们的"热替换后伪装成某环境"故事可以直接用；比改注册表轻。

不该照搬：

- **手写 `vi.mock('vscode')`**：我们测的是 Electron 应用，走 CDP/真进程，没有"宿主模块"需要 stub。
- **用单测替代真机**：他们的 46 个测试文件证明了逻辑层可以锁死，但也正是他们缺真机验证的原因。

我们的差异化：**Qwen Code 的缺口（真 IDE 的最后一公里）恰好是我们已经具备的能力**——CDP 截图、CUA 操作、热替换、真安装包。所以引擎的定位不是"再做一个 Vitest"，而是补上他们刻意放弃的那一层。

## 11. 结论

Qwen Code 的 IDE 测试体系可以概括为三句话：

1. **测协议，不测 IDE**——扩展能力被切成一个本地 HTTP 服务，测试直接在服务边界上做。
2. **测状态机，不测渲染**——webview 用 jsdom + 手写 stub，覆盖消息路由与状态迁移，不覆盖像素。
3. **测生成物，不测直觉**——schema、NOTICES、bundle、manifest 都有漂移检查。

代价是最后一公里没有自动化。对 SmartPipe 而言，这套东西的正确用法是：**把"协议层与状态机"留在便宜的一侧（gate 故事、服务契约测试），把"真窗口、真截图、真热替换"留给我们引擎独占桌面 lease 的那一侧**。
