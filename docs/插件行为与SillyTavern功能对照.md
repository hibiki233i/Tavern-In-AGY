# 酒馆书房、Tavern-In-AGY 与 SillyTavern 功能对照

核对日期为 2026-12-16。结论针对下面的提交，未检查电脑上另行安装的插件或个人存档。

| 对象 | 实际版本 | 范围 |
| --- | --- | --- |
| 当前分支 `hibiki233i/codexhost-tavern` | `fba3b51`，酒馆书房 0.5.0 | [Host 清单](../src/codexhost/manifest.json)、[后端](../src/codexhost/backend.ts)、[阅读器](../src/codexhost/page.mjs) |
| 同一分支保留的 Antigravity 插件 | [0.8.9 分叉点 c55b40e](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/tree/c55b40e) | [原插件清单](../plugin/plugin.json)及 `src/agy`、`src/core`、`src/ui` 与分叉点逐文件相同 |
| [Tavern-In-AGY main](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/tree/c0ae3b2) | 0.9.0，`c0ae3b2` | 远端比共同基点多 14 个提交，含合并提交，[45 个文件有变化](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/compare/c55b40e...c0ae3b2) |
| [SillyTavern release](https://github.com/SillyTavern/SillyTavern/tree/82b64a4) | 1.19.1，`82b64a4` | 正式版核心和随仓库提供的扩展。第三方 TavernHelper、MVU 和 EJS 单独在 AGY 对照中讨论 |

**最影响实际使用的是历史保真、脚本交互和长篇上下文。** 纯文字单角色卡、普通关键词世界书、常用预设和展示正则可以先用。依赖脚本按钮、复杂世界书、旧式变量更新或大型历史的卡，建议先在副本里试跑一轮，逐项确认状态、命中词条和下一轮提示词。

## 1. 本地有两条运行路径

从分叉点到当前分支共 5 个提交，变动涉及 15 个文件。原 AGY 运行代码没有改动。原来的 `npm run build`、`install:plugin` 仍服务于 Antigravity。`npm run build:host` 使用[单独的构建脚本](../scripts/build-host.mjs)生成 `dist/host-extension`。Host 复用了部分解析和渲染函数，但自行管理会话、拼装提示词、收取结果并保存楼层。选择 Host 里的 Antigravity 后端，仍然走 Host 的逻辑。

| 环节 | 原 AGY 路径 | Host 0.5.0 及使用影响 |
| --- | --- | --- |
| 启动与生成 | 默认导演模式由 `/rp` 激活，逐轮交给新的写作子智能体，使用 Hook 注入、MCP 提交 | 每个周目按后端绑定只含指定启动语的专用线程。可在 Claude Code、Antigravity、Codex 间接力。轮询成功后读取最终正文，支持停止、审批等待和草稿处理 |
| 重抽和旧上下文 | 默认导演模式按本地历史重新组装当前轮 | 重抽从本地提示词排除最后一楼，但同一后端仍发送到已绑定线程。旧回复是否被模型看到取决于后端的上下文处理。这里没有实测模型记忆 |
| 编辑、分叉、回滚 | 通过故事日志、活跃周目和分支交接恢复 | 分叉另建周目。编辑、切换候选、回滚会解除各后端绑定。选旧候选会取回该候选快照，后面的楼层不会自动重算 |
| 人设 | 全局活跃人设，楼层可保存当时的玩家名和提交时的人设信息 | 每个故事可选人设。旧楼显示和提示词都取当前玩家名。多人轮流扮演时会改写历史发言归属 |
| 历史和摘要 | 普通历史按约 15 万估算 token、480,000 字节预算向前取，另有摘要模式 | 默认仅拼最近 16 楼全文。开启记忆后，最近 1–50 楼全文，默认 10 楼，再往前最多 40 楼摘要。缺摘要时取正文开头最多约 180 字。整个提示词限 256 KiB，超限先移除较早历史 |
| 世界书 | 尊重各书递归设置，最近的玩家与角色消息分开扫描。持续会话的 PreInvocation 路径可利用冷却记录 | 强制开启各书递归，冷却传 0 且不带历史记录。开场、按楼合并的历史或摘要、当前行动参与扫描。同样的扫描深度可能覆盖不同内容 |
| 提示词和正则 | 有脚本注入、前置校准语料、注音过滤等可选功能。恢复历史时分别处理玩家与角色文本 | 自行拼单段文本。当前行动与历史 AI 正文会过提示词正则，旧玩家输入直接拼入。预设没有尾部块时可回退到卡片后置指令。无上述脚本注入和过滤设置 |
| MVU 状态 | AGY 提交正文调用通用引擎，可处理多块、旧标签与若干 Lodash 风格操作 | 开场初始化复用通用引擎。生成回复另有严格校验，只收零个或一个标准 `<update>` 块，数组操作限 add、replace、remove。旧格式通常进草稿，可纠正或只留正文 |
| 美化与脚本 | 提供部分 TavernHelper 兼容接口、助手按钮、消息与变量写回、脚本提示词、可选外部模型请求 | EJS 默认开，美化默认关。开启后支持静态 HTML 和隔离的内联脚本，面板只能向外报告高度。依赖宿主数据、按钮写回、远程资源的卡可能只剩外观 |
| 数据与外部消息 | AGY 有独立数据目录、聊天日志、IM 桥接和早期楼层加载 | Host 用自身数据目录下的 `stories-v1.json` 与 `library-v1.json`，没有自动读入 AGY 库的流程。阅读器按约 640 KiB 从后向前加载，至少保留最新一楼，没有向前翻页接口。未接 IM 桥 |

本地核对位置包括 [Host 提示词和展示](../src/codexhost/composer.ts#L112-L218)、[线程发送与同步](../src/codexhost/backend.ts#L632-L724)、[楼层编辑及读取](../src/codexhost/backend.ts#L782-L886)、[沙箱通道](../src/codexhost/page.mjs#L824-L845)、[AGY 历史恢复](../src/core/story-log.ts#L358-L550)、[AGY 首轮及后续注入](../src/core/prompt-assembler.ts)和 [AGY 脚本写回](../src/ui/App.tsx#L1982-L2040)。

## 2. 上游 0.9.0 新增了什么

以下是本地两条路径都尚未同步的变化。[上游进度说明](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/blob/c0ae3b2/PROGRESS.md#L3-L18)和[会话启动实现](https://github.com/FACK-ANTHROPEEC/Tavern-In-AGY/blob/c0ae3b2/src/agy/hook-session-start.ts#L247-L358)可交叉核对。

* **TableDB 结构化记忆**支持模板、自动或手动填表、行锁、快照回滚、长期记忆接管和独立的世界书预算。
* **RUBY 周期分析与 QRF 剧情规划**支持定期整理档案、生成前规划和召回。TableDB、周期分析和规划默认关闭，普通新档不会自动使用。
* **导演与界面**新增可选增强写作及分析子智能体、首次选择提示、底部快捷切换，并修正多窗口归属和提交后路由。
* **IM** 增加精简 MVU 状态栏和 Discord 独立状态展示。本地 AGY 0.8.9 已有 IM 桥，Host 尚未接入。

合并 AGY 的更新可以取得相应代码。Host 还要把这些功能接到自己的 `composePrompt`、生成前后处理、数据存储和设置界面。

## 3. 对照 SillyTavern 1.19.1

这里以 Host 界面能直接使用的功能为准。已具备 PNG V2/V3 和 JSON 卡导入、多开场、内外世界书、预设条目、作者注释、人设、三层正则、提示词预览、多周目、分叉、重抽候选、编辑、回滚、手动状态编辑与摘要。

| 能力与原版依据 | 当前差距 |
| --- | --- |
| [角色管理](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/src/endpoints/characters.js#L1569-L1574)、[标签](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/tags.js) | 缺完整建卡、字段编辑、头像与资源管理、标签收藏、批量管理、角色卡再导出及 CHARX、YAML、BYAF 等输入。Host 存卡只挑选剧情字段，原始扩展、作者元数据、头像等不能完整还原 |
| [群聊](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/group-chats.js)、[消息生成](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/script.js) | 单卡加玩家的楼层模型，缺多角色成员及发言调度、原地续写上一条、代玩家发言、逐字流式展示。跨后端重抽保留多稿，但不能代替群聊 |
| [模型连接与生成](https://github.com/SillyTavern/SillyTavern/tree/82b64a4/src/endpoints/backends)、[分词器](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/tokenizers.js) | 依赖三种 Host 后端，没有 ST 式多供应商直连和连接配置管理。能解析采样元数据，但发送命令只传线程和提示文本，未下发 temperature、top_p 等参数。缺模型级 token 计数及上下文分配 |
| [提示词管理](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/openai.js#L810-L875)、[作者注释](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/authors-note.js) | 可读顺序和深度，但正深度块统一放在本次行动前，零深度放在行动后。没有按真实历史消息索引插入独立角色消息。缺完整排序编辑、作者注释频率、角色和深度控制 |
| [世界书](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/world-info.js) | 仅支持角色前、角色后、聊天内三类位置。缺独立作者注释前后、示例前后、Outlet，整词匹配未生效，缺完整概率、分组竞争、黏性、冷却和延迟效果。外部书以导入和开关为主，内嵌书只能整体开关 |
| [正则](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/extensions/regex/engine.js)、[变量](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/variables.js) | 缺规则编辑、调试、重排及完整的命令、世界书、推理等作用位置。普通宏变量每轮重新创建，全局变量回退到同一个临时对象。MVU 快照可持久化，不能替代 ST 的聊天与全局变量分区 |
| [聊天及备份](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/src/endpoints/chats.js#L679-L730) | 可单向导入 ST JSONL，缺标准 JSONL 导出、自有 JSON 恢复、完整备份还原、全历史检索和分页。原生 swipes、系统消息、逐条身份、推理字段和聊天元数据无法完整往返 |
| [扩展框架](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/extensions.js)、[命令系统](https://github.com/SillyTavern/SillyTavern/tree/82b64a4/public/scripts/slash-commands) | 缺可安装 ST 扩展的环境、扩展事件接口、STscript、斜杠命令和 Quick Replies 自动化。AGY 的部分助手兼容也不等于 ST 扩展环境 |
| [随附扩展](https://github.com/SillyTavern/SillyTavern/tree/82b64a4/public/scripts/extensions) | 缺附件资料库、向量检索、自动翻译、TTS、图像生成、图片描述、角色表情和图库等。部分原版扩展需要配置服务才可工作 |
| [服务端](https://github.com/SillyTavern/SillyTavern/tree/82b64a4/src/endpoints)、[客户端](https://github.com/SillyTavern/SillyTavern/tree/82b64a4/public/scripts) | 缺独立 ST 服务器的多用户管理、账户隔离、服务端资源管理，以及完整的背景、主题、统计等界面。Host 自有 Web 阅读器和显示设置仍可用 |

## 4. 用临时数据复现的差异

使用当前源码重建 Host 包，六个文件均与现有 `dist/host-extension` 一致。以下结果来自本地后端调用、模拟线程回执和共享解析器。ST 对照来自正式版源码，未在浏览器或真实模型端做端到端测试。

| 输入或操作 | 观察结果 |
| --- | --- |
| 导入 Alice 说 `walk` 的 JSONL，带两条候选和 `extra.reasoning`，再将玩家改成 Bob | 核心解析器读出 Alice 和推理字段。Host 下轮提示词变成 `Bob：walk`，导出只有一份候选，原始推理字段丢失。没有首选后端时导入楼层标成 Claude Code |
| 将 Host 导出文件内容直接传回聊天导入接口 | 返回无法解析聊天记录。导出文件含楼层、候选和状态，但没有完整卡片、配置或资源库。不要把它当作可恢复的全量备份 |
| 世界书关闭递归，第一项 cat 触发 Feline，第二项只在递归时由 Feline 触发 | 直接使用 AGY 扫描器只命中第一项，Host 命中两项。第一项开启整词后输入 catalog，两条本地路径仍会匹配 cat。ST 的[整词判断](https://github.com/SillyTavern/SillyTavern/blob/82b64a4/public/scripts/world-info.js#L337-L366)排除此例 |
| 依次导入位置 0–7 的八条世界书词条 | 只有 0 为角色前，4 为聊天内，其余都被映射到角色后。这个限制来自[共享解析器](../src/core/lorebook-engine.ts#L26-L30) |
| 模拟回复含 `<UpdateVariable>_.set("hp", 4);</UpdateVariable>` | 通用引擎把 hp 更新为 4。Host [生成校验](../src/codexhost/backend.ts#L207-L228)转入草稿，未写入正式楼层 |
| 导入 60 楼短对话，预览下一轮 | 记忆关闭时从第 45 楼开始。默认开启摘要后从第 11 楼开始，40 条摘要和 10 楼全文。更早楼层仍在存档里 |
| 60 楼各自存 hp 等于楼号，编辑第一楼正文并加入 hp 改为 1000 的补丁 | 第一楼保存的 hp 仍为 1，最后一楼仍为 60。编辑正文不会执行补丁或重放后续状态。如果剧情变动影响数值，可先分叉再手动调整状态 |

**容量按不同环节分别计算。** [前端](../src/codexhost/page.mjs#L25-L40)限制角色卡文件和聊天 JSONL 各 1.4 MiB，预设、世界书、正则 JSON 各 512 KiB。[存储层](../src/codexhost/store.ts#L125-L143)另限规范化后的卡片文本 512 KiB。[聊天导入导出](../src/codexhost/backend.ts#L584-L629)后端单次上限 1.5 MiB，导入展开后另受 2 MiB 限制。图片体积、中文 UTF-8 字节、多候选和重复状态快照均可能让体积超过预期。

## 5. 建议的先后顺序

1. **先保护已有故事。** 给楼层保留玩家身份和来源，支持自有存档恢复与 ST JSONL 往返，保留候选和消息字段，补上早期楼层分页。为编辑旧稿、切换候选明确提示后续状态是否失效。
2. **再提高同卡一致性。** 用固定卡片对照每轮实际提示词和状态，先修递归、整词、位置、历史正则、深度和旧式 MVU。脚本卡另做权限受限的助手接口，保留现有隔离。
3. **按主要用途扩展。** 长篇单人写作优先接入可配置上下文预算和上游分层记忆。希望替代完整 ST 时，再投入直连与采样、群聊、制卡、扩展和多媒体。

本地 `npm run typecheck` 通过，`npm test` 共 39 个测试文件、407 项通过。现有测试验证项目自身的行为，部分用例明确要求强制递归、限制摘要数量等行为，不代表与原版完全一致。
