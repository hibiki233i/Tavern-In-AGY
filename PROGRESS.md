# Project Progress & Context Snapshot

## 1. 当前状态与里程碑
- **项目基底**：`TavernInAGY` — 基于 Antigravity 原生插件体系（MCP Apps + Local MCP Server + Lifecycle Hooks + Skill + Custom Agents）打造的本地互动小说与角色扮演创作引擎（Apache-2.0，零反代、零凭据抽取）。
- **当前阶段**：**v0.9.0 (`dev` / `main` / tag `v0.9.0`)** — 合入社区 PR #18（结构化表格记忆库 TableDB + 周期后台分析引擎 RUBY + QRF 剧情规划 + IM MVU 状态嵌入），上线纯净/加强破甲双子智能体套件与底部快捷切换栏，并完成多轮审计加固。
- **最近完成**：
  - **PR #18 合入与安全加固（`table-db-*` / `analyzer-*` / `TableDatabaseSettings.tsx` / `PeriodicAnalyzerSettings.tsx`）**：
    - 集成结构化表格记忆数据库（TableDB，支持模板导入/导出、自动/手动填表、接管长程记忆、行锁与回滚快照）、周期后台档案分析器（RUBY，默认关闭 `enabled: false`）、QRF 生成前剧情规划（支持子体与外部 OpenAI-compatible API 双执行器）及 IM 桥接 MVU 状态嵌入；
    - 加固 TableDB 模板导入/恢复默认 8 表：增加“同时应用并重置当前存档”勾选（当前存档有数据时默认取消）及二次确认弹窗展示将被清除的行数/行锁/快照数；
    - 补齐默认 Agent + `/rp` 模式下落笔后 `[PENDING_ANALYSIS:...]` 路由指令、`hook-session-start.ts` 跨窗口 `rootConversationId` 防劫持、及 `pendingSend` 期间锁定手动填表/分析触发。
  - **纯净默认 + 可选加强破甲双子智能体套件（`plugin/agents/*.md` / `types.ts` / `hook-pre-invocation.ts` / `mcp-server.ts` / `App.tsx`）**：
    - 默认保持纯净无破甲 `story-director` / `story-writer` / `story-analyzer`；新增可选 `story-writer-enhanced` + `story-analyzer-enhanced`（同步联动），首次选取弹出「风险提示 / 我已知晓」确认弹窗（`enhancedSubagentAcknowledged` 持久化）；移除可绕过弹窗的 `story-director-enhanced.md`。
  - **侧边栏前端打磨（`App.tsx` / `styles.css`）**：
    - 统一底部操作栏全排控件高度（26px 像素级对齐）；在 `正则：开/关` 左侧新增子智能体快捷下拉（`纯净子体` / `加强破甲` / `内置 self`），与设置页共用防并发切换函数；简化输入框提示为「请在本框内直接输入发送」并刷新过时文案。
  - **v0.8.9 及前期核心底座**：
    - 敏感词台湾注音过滤（`bopomofo-filter.ts`，默认关闭）与前置校准语料注入（`prompt-padding.ts`，默认关闭）；
    - 双向 IM 桥接（PR #17，默认关闭零写盘）；玩家人设管理（`user-personas.ts`）；每轮 `turnId` 交接与 `PreToolUse` 精确匹配；QuickJS WASM EJS 沙箱（零宿主 RCE）；7 工具统一 MCP 网关 `story_app_call`（严守 ≤ 64 字符上限）；JS-Slash-Runner / MVU / 作用域变量热同步 / 全局+预设+角色三层正则全兼容。
- **验证状态**：`npm run typecheck`、严格 UI `tsc`、`npm test`（**39 套件 / 341 用例全绿**）、`npm run build`、`npm run install:plugin` 均通过。

## 2. 架构约束与关键契约
- **目录与分层红线**：`src/core/` 零 AGY 宿主依赖；`src/agy/` 薄适配层；`src/ui/` 单文件打包（`vite-plugin-singlefile`），暖墨衬线书卷主题固定不随宿主覆盖。
- **核心契约**：
  - `mcp-server.ts`：对外仅暴露 **7 个** MCP 工具（6 个公开工具 + 1 个 `APP_ONLY_META` 网关 `story_app_call`），所有工具名加前缀后严守 ≤ 64 字符；`connectDomains` 收敛为静态 `TRUSTED_CONNECT_DOMAINS`，`resourceDomains` 动态扫描图床；
  - `hook-pre-invocation.ts` / `hook-session-start.ts` / `hook-pre-tool-use.ts`：所有可选后台引擎（`periodicAnalyzer` / `tableDatabase` / `imBridge` / `bopomofo` / `promptPadding`）均严格默认关闭、关闭时零写盘零注入；空队列手动触发占位符保持静默（`injectSteps: undefined`）；
  - `sandbox-shim.ts` + `MvuZodRuntimeHost.tsx`：前端沙箱使用真实 `zod4`、`lodash-es` 与 `js-yaml`；每楼 `statData` 走前端内存缓存，严禁塞回 MCP `storyTurns` 载荷；
  - 严禁提交工作区未跟踪目录 `台账内容/` 及私人角色卡/预设文件；严禁提及不存在的 `/agents` 命令。
- **环境约束**：Windows PowerShell 5.1 不支持 `&&`（使用 `; if ($LASTEXITCODE -ne 0) { ... }`）；网络/GitHub 命令配置 `HTTP_PROXY`/`HTTPS_PROXY=http://127.0.0.1:7897`。

## 3. 下一步计划（按优先级）
1. 评估并按需实现「混合上下文注入模式」（指令留 Agent/System，剧情与世界书走分页 MCP 工具 `story_load_context` 拉取，作为可切换实验开关）。
2. 跟进 GitHub PR #18 状态回复/收尾与社区反馈。
3. 按需实测导演与写手异构模型配对及长程 TableDB 500 楼稳定性。

## 4. 核心文件索引
- `src/core/prompt-assembler.ts` / `memory-engine.ts` / `table-db-engine.ts` / `analyzer-engine.ts` / `mvu-engine.ts` / `ejs-engine.ts`：提示词组装、分层记忆、TableDB、周期分析、MVU 与 QuickJS EJS 沙箱
- `src/agy/mcp-server.ts` & `src/agy/hook-*.ts` & `src/agy/table-db-runner.ts` / `analyzer-runner.ts`：7 工具 MCP 网关、三钩子生命周期与后台分析/填表调度
- `src/ui/App.tsx` / `styles.css` / `TableDatabaseSettings.tsx` / `PeriodicAnalyzerSettings.tsx` / `sandbox-shim.ts` / `MvuZodRuntimeHost.tsx`：暖墨直聊阅读器、快捷子体栏、记忆/分析设置面板与 MVU 沙箱宿主
- `plugin/agents/story-director.md` / `story-writer*.md` / `story-analyzer*.md`：纯净与可选加强破甲双套子智能体清单
