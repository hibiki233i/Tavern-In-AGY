# Tavern-In-AGY 移植到本机 CodexHost 的可行性

2026-12-15 · macOS arm64 · CodexHost 0.47.1 · Tavern-In-AGY 0.8.9

**建议立项做 Host 扩展，先验证 Claude Code 和 Antigravity 在同一存档内轮换写作。** 不需要常驻的第三个模型充当导演。由本地程序确定要读哪份存档、拼接上下文、选用哪个后端、校验并提交结果。第一版只允许用户手动触发，每次只请求一个后端。Codex 共用相同接口，安排在两条主要路径稳定后验收。

## 证据和范围

- 对照 [Tavern 代码快照](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/tree/c55b40e59257c23e1047f7709234004f6577222c) 与 [Host 发布源码](https://github.com/BytePioneer-AI/codex-host/tree/v0.47.1)，并核对本机安装包内的权限映射。原项目 README 明确强调手动交互和不充当第三方代理中继。这里评估的目标是独立的本地写作界面，直接使用各后端的 Host 会话，不调用原 AGY 插件转发请求。
- 本机默认桌面为 `codex-desktop`。对运行中的 Host 执行只读的 `harness list` 和 `harness inspect`，三个目标均为 `ready`。Claude Code 列出 Sonnet / Opus 5.5 等，Antigravity 列出 Gemini 4 Neon / Carbon / Hydrogen 等，Codex 列出 GPT-6.3 Astra 等。前端应动态读目录，分别保存后端 ID 和模型 ID。即使同名 Claude 模型出现在两个目录里，两条调用路径也应分开显示。
- 没有用个人卡片或会话做测试，没有向模型发送请求，没有安装扩展。未验证生成质量、实际额度、工具权限交互、运行时 CSP 或全套上游测试。以下架构和工期属于工程判断。

## 推荐结构

| 层 | 可沿用部分 | 必须调整的部分 |
| --- | --- | --- |
| Host 界面 | 阅读器、楼层、人设、角色、预设、世界书和变量编辑器 | 用 `manifestVersion: 2` 组织 `page`、`backend`，再加 `desktop` 抽屉。Desktop 的独立页位于设置内，日常阅读用抽屉更合适。Web 和独立 Shell 可增加 `web` 原生右栏。 |
| UI 通信 | [app-rpc.ts](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/blob/c55b40e/src/ui/app-rpc.ts) 已集中大部分应用动作 | 将 `story_app_call` 的动作分发抽成服务，接入 `api.backend.invoke` 和 `ctx.handle`。另行替换 App 的连接、面板尺寸、工具回调和发送消息逻辑。 |
| 本地引擎 | [core](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/tree/c55b40e/src/core) 中的 PNG/JSON 角色卡、预设、宏、世界书、正则、MVU、记忆、JSONL 存档与导入 | 将 [提示词尾部](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/blob/c55b40e/src/core/prompt-assembler.ts#L380-L400) 写死的 AGY 工具名替换为可选输出约定。明确传入扩展数据目录，避免读写原插件配置。 |
| 生成与回写 | [提交逻辑](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/blob/c55b40e/src/agy/mcp-server.ts#L745-L899) 的状态处理、选项与快照 | 从 MCP 处理器抽出纯本地提交服务。先收最终正文及约定的状态、摘要标签，再由服务验证并写盘。原生 MCP 单行回执作为增强项，避免同时走两条提交路径。 |

Host 扩展后端的 [上下文类型](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/shared-contracts/src/desktop-extensions.ts#L356-L365) 只提供有限的宿主服务，不能把 `ctx.harnesses.describe` 当生成接口。通过 [本机客户端接口](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/docs/architecture/external-clients.md) 从后端调用 CLI，或使用经认证的本机 HTTP。凭据只留在后端。页面只能操作它已绑定的写作线程，不暴露任意命令、路径、模型工具或通用 Host 请求转发。

### 一次写作回合

1. 用户选择存档及后端，点击发送。锁定角色、周目、人设、存档版本、目标线程和本次请求 ID。对同一存档串行写入。
2. 首轮和切换时根据存档重建上下文。连续写作可只补充变化的世界书、状态和输入，避免在旧线程里每轮追加整份历史。限制输入预算，CLI 文件或标准输入通道的上限为 256 KiB，超出时先缩减可裁剪历史并提示。
3. 用 `thread send` 发送到绑定的空闲会话，记录 Host 返回的线程与回合 ID。通过 `thread wait/read` 获取终态，支持 `thread cancel`。等待审批、超时、失败、中断或空结果均不提交。发送结果不明时先核查已有回合，避免重复发起。
4. 仅接受与本次请求匹配的最终回复。检查存档版本和状态更新格式，按请求 ID 防重。无效结果保留为草稿，确认前不改变正式楼层或变量。状态更新、正文及快照需能在中途退出后恢复一致。
5. 切后端、编辑旧楼、重抽或回滚时，令旧线程绑定失效。即使切回原后端也要检查历史版本。需要严格排除旧剧情时换用干净的受控线程，重新拼接存档。仅重发修正过的记录无法清除旧线程记忆。

## 为什么先绑定受控线程

[0.47.1 的外部后端委派逻辑](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/host-runtime/src/harness-delegation-coordinator.ts#L489-L524) 创建持久线程，采用无人值守策略。[已有线程发送](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/host-runtime/src/harness-delegation-coordinator.ts#L635-L685) 走另一条路径。使用专用线程时仍要验证实际权限，独立工作目录只能减少无关上下文，无法限制工具权限。

| 后端 | 新建委派的源码行为 | 第一版接入重点 |
| --- | --- | --- |
| Claude Code | [默认映射到 auto](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/adapters/claude-code/src/claude-code-adapter.ts#L4167-L4175)，[SDK 保留原生提示词并加载用户与项目设置](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/adapters/claude-code/src/sdk-transport.ts#L616-L625) | 在无工程指令的专用目录验证纯正文、长文本与标签完整性。确认工具约束后再考虑自动开新线程。 |
| Antigravity | [无人值守时跳过权限确认](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/adapters/antigravity/src/antigravity-adapter.ts#L2922-L2952)。[ACP 新建与恢复](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/adapters/antigravity/src/acp-transport.ts#L379-L396) 未随请求注入额外 MCP 服务器 | 使用已有受控的 AGY 线程，先走文本结果。空服务器列表不能证明原生全局配置无效，也不能保证原侧栏、钩子和自定义智能体可用。 |
| Codex | [官方委派创建路径](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/host-runtime/src/app-server-host.ts#L6395-L6406) 使用完全访问并关闭审批 | 复用受控线程模式，验证恢复后的权限及输出格式。 |

原项目依赖 [生命周期钩子](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/blob/c55b40e/plugin/hooks.json) 与每轮全新的写作子智能体。通过 Host 发送的是用户消息，不能等同于原生系统上下文注入。采用文本回收时，写作线程内会留下提示词与正文。若必须同时做到每轮全新、无额外持久线程、仅一行主聊天回执、严格禁止工具执行，应先验证 Host 能否提供受限的临时生成接口，当前公开委派流程无法同时保证这四项。

## 离线验证及兼容性

- 使用原版 `TavernStorage`、`beginTurnHandoff` 和 `readTurnPersona` 在临时目录模拟 A、B 两个周目。共用 `default` 时 B 覆盖 A 的待提交标识，旧 A 失效。改用独立会话键后两者都能保留，重抽 A 只使旧 A 失效。测试只覆盖待提交状态。正式实现还需拆出全局的活动角色和周目选择，并对同档多窗口做版本校验。
- [Host 扩展规范](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/docs/architecture/desktop-ui-extensions.md) 将 Web 与独立 Shell 的右栏 API 和官方 Desktop 的挂载能力分开。第一版可做阅读抽屉和独立页，不依赖劫持原输入框的 `/rp`。
- [包校验](https://github.com/BytePioneer-AI/codex-host/blob/v0.47.1/packages/harness-plugin-files/src/host-extension-package.ts#L23-L43) 不接收独立 HTML、WASM 文件，单个 JS 模块限 2 MiB。原版单 HTML 构建需要改成静态模块。QuickJS、EJS、lodash 的资源加载需单独打包验证，不能退回直接在 Node 中执行卡片代码。
- [部分卡片 iframe](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/blob/c55b40e/src/ui/FloorRenderer.tsx#L290-L295) 同时允许脚本和同源访问。[MDN 的 iframe 沙箱说明](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox) 提示同源文档存在隔离风险。首版默认禁用卡片脚本、远程资源和外部代理。后续使用独立来源和受限消息接口，并验证卡片不能直接触发写作、读取凭据或调用宿主工具。

## 建议排期和验收

以一名熟悉 TypeScript 的开发者、本机自用、复用原版界面为前提，粗估验证原型 2–4 人日，可日用双后端版累计 2–3 周。复杂脚本卡、跨端适配、IM 桥、完整原生钩子与 Host 核心改造单独评估。

1. 用虚构卡做 Claude → AGY → Claude 三次接力，校验上一楼新增的事实、变量、角色称呼和世界书命中。每次只生成一楼。
2. 修改第二楼并回滚，换干净线程续写。检查提示词不含废弃分支，旧结果迟到不落盘，重复回执不重复加变量。
3. 验证取消、断线、忙碌、重启恢复、格式损坏，以及两个周目同时打开。验证普通编程线程不收到剧情内容，角色卡不能直接执行命令。
4. 两条主路径通过后加入 Codex 同套测试。若严格工具限制无法落实，只开放可信自有素材的受控测试，暂缓对第三方卡开放自动生成。
