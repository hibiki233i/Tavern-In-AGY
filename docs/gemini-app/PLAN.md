# Gemini App（Task 模式）写作后端接入规划

来源：Codex 会话「对比 Tavern-In-AGY 插件行为差异与原版 SillyTavern 功能缺口」第 2–12 轮的调研与实测，以及 2026-12-17 的真实卡验证（见文末「阶段 0 验证记录」）。原型代码与日志归档在 `prototype/`。

## 1. 目标与边界

- 让酒馆书房使用 **Gemini App 原生 Task 模式**生成楼层，消耗 Gemini 网页额度，而不是 AGY 额度。
- 直接运行 `Gemini.app/Contents/Helpers/agy` 走的是 AGY 额度（实测两份 `agy usage` 完全一致），不采用。
- Task 模式在云端运行 Antigravity Harness，本机不出现 `agy` 进程；本地 MCP 由 Gemini App 拉起。

## 2. 已确定的设计决策

| 决策 | 结论 |
|---|---|
| 会话策略 | **每轮新建一个 Task 会话**，与导演下派原生子代理的逻辑一致；不在同一个 Task 里累积上下文 |
| 调度方式 | 由 **Antigravity 导演**下派：导演执行 AX 助手新建 Task；完整材料由 AX 作为用户消息写入，Gemini 通过 MCP 写回 outFile |
| 数据交换 | **材料走用户消息（Markdown），MCP 只负责交稿**。消息末尾附一次性校验码，`submit_turn` 必须带回。不要通过 MCP 工具结果返回材料（见验证记录 R2） |
| 辅助功能 | 由 codexhost 拉起的进程执行 AX（macOS 27.3 在单独的设置项里给 codexhost 授权） |
| bridge 运行时 | 使用系统 node（需要用户安装 Node.js，配置向导检测并提示） |

## 3. 架构

```
酒馆 page ──start──▶ backend.dispatchDirector（gemini 分支）
                      │ composeTurn → handoff/<key>.md（taskFile，已有机制）
                      │ 写 pending（先持久化，再下派）
                      ▼
            Antigravity 导演线程  ←[TAVERN_GEMINI_DISPATCH] turnKey= taskFile= outFile=
                      │ 执行一次：gemini-ax send --request <key> --message-file <消息>
                      │ （新建 Task，切到 Task 模式，用 AXValue 写入完整 Markdown 材料并发送）
                      ▼
            Gemini App 新 Task ──MCP──▶ gemini-bridge.mjs
                      │ submit_turn(request_id, receipt_code, content) → handoff/<key>.out.md（wx）
                      ▼
            导演回执 [TAVERN_SUBAGENT_DONE] turnKey=<key> status=completed
酒馆 page ──sync──▶ syncDirector（subagent 分支，读取 outFile）→ completeTurn（复用）
```

导演只负责执行 AX 命令和等待 outFile 出现，正文完全不经过导演的上下文，所以每轮消耗的 AGY 额度很小。

## 4. 组件与改动

阶段 1 已按下表实现（2026-12-17，分支 `codexhost-gemini-app`，未发布）。

| 位置 | 实际改动 |
|---|---|
| `src/codexhost/gemini-bridge.mjs` | stdio MCP，只用 Node 内置模块。服务名 `tavern-studio`，工具 `submit_turn(request_id, receipt_code, content)`、`report_error(request_id, receipt_code, reason)`，结构 v1 固定不改。只认 handoff 里有 `<id>.gemini.json` 的请求；用 `<id>.submitted`（`O_EXCL`）保证每个请求只有一个结果；正文先写临时文件再改名成 `<id>.out.md`；写完发现请求已被取消就收回。整段包在一个代码块里的回答会去掉围栏 |
| `src/codexhost/gemini-ax.swift` | `status`、`probe`（走完唤醒路径但不发送）、`send --request --handoff`。新对话按钮靠帮助文字里的 `⇧⌘O` 找；Task 模式看 `chat-input-mode-assign` 的 `AXSelected`；窗口被关掉时用不激活的 reopen 事件找回；隐藏时先取消隐藏、结束后再隐藏。`<id>.lock` 保证只发一次，结果写进 `<id>.ax.json`，最后一行输出 `[TAVERN_GEMINI_SENT]` 回执 |
| `src/codexhost/gemini.ts` | 消息格式（第一行是标题，校验码在最后）、请求登记、结果读取、失败原因文案；`GeminiApp` 负责找系统 Node（18+，不用 app 自带的）、写 bridge 和启动脚本 `tavern-studio-mcp`、在后台编译助手（swiftc 要几秒，超过 RPC 预算）、状态和测试唤醒 |
| `gemini-assets.ts`、`build-host.mjs` | 构建时把 bridge 和 Swift 源码作为字符串嵌进 `backend.mjs`，**包仍是 6 个文件**；`gemini.setup` 再写到 `<data>/gemini/` |
| `store.ts` | `harnesses` 增加 `gemini-app`；导演、绑定、写手和后台模型默认值改用 `THREAD_HARNESSES`；旧库里导演为 `gemini-app` 时丢弃 |
| `backend.ts` | `dispatchGemini`（导演模式专用，复用 handoff 目录）、`syncGemini`（看文件不看导演回复）、`removeHandoff` 先删请求记录；`catalog` 加 `gemini-app`；新 RPC `gemini.status`、`gemini.setup`、`gemini.probe` |
| `roles.ts` | 导演增加 `[TAVERN_GEMINI_DISPATCH]` 一节。指令本身也写出了完整命令，旧导演不更新角色也能照做（已实测） |
| `page.mjs`、`reader.css` | 写手里多一个「Gemini App」（只在导演模式出现，标「后台任务」或「未安装」）；等待和锁定提示的 Gemini 文案；「通用设定 → Gemini App」安装、检测、测试唤醒、复制命令或 JSON；紫水晶色 |

Gemini 关联 MCP 时只填一行命令 `<data>/gemini/tavern-studio-mcp`，不要参数。Node 路径和 bridge 参数都写在这个脚本里，换 Node 只要重新安装，不用在 Gemini 里重新关联。最早让 Gemini 直接执行 node 时漏了参数，node 把 stdin 当脚本读，导致握手超时，所以改成了这个做法。

## 5. 风险与对策

| 风险 | 对策 |
|---|---|
| MCP 工具结果被策略拦截（`POLICY_DECISION_DENY`、`sybill_policy`），模型拿不到材料或只拿到一部分 | 材料改走用户消息，不放在工具结果里；校验码放在最末尾，`submit_turn` 必须带回，否则拒收、不写入楼层 |
| **工具结果、工具说明或 `initialize` 里出现指挥模型的话**（「请只回复……然后结束」之类），也会被同一道检查当成注入拦下。拦截发生在调用执行**之后**，正文已经保存，但 Gemini 报 `permission_denied`，再把整篇正文贴进回复（见下方「策略拦截复查」） | bridge 只返回 `RECEIVED-xxxx`、`RECORDED-xxxx` 或 `REJECTED <代码>：<事实>`；`initialize` 不带 `instructions`；「下一步怎么做」全部写在用户消息里。`tests/codexhost-gemini.test.ts` 有一条守卫测试，逐条检查 bridge 对模型说的每一句话 |
| Gemini 在关联 MCP 时就固定了工具结构，之后 bridge 改参数不生效 | 正式版的工具结构一开始就定稳并带版本号；结构有变时由配置向导提示重新关联；bridge 兼容旧字段 |
| 消息第一行会成为侧边栏标题 | 第一行写成「酒馆 · 角色名 · 第 N 层」 |
| Gemini 会自己取消隐藏或回到前台（两天都观察到） | 每次发送前重新检查状态；Gemini 在前台时拒绝发送，交给 sync 重试或提示用户 |
| AX 操作返回错误但实际已成功（`-25205`） | 单次发送锁（`wx`），结果不明时停下来，不重发 |
| 应用隐藏时，新进程看不到 AX 窗口 | 助手先 `unhide()`（不激活），结束后再 `hide()` |
| 打断用户正在使用的 Gemini | Gemini 在前台、有草稿、有运行中的任务时一律拒绝发送 |
| Gemini 界面文案随语言变化 | 优先使用 identifier（`send_button`、`stop_button`、`chat-input-mode-assign`）；文案只作兜底，后续支持多语言 |
| 角色卡注入 | 材料标明是数据；交付说明限制只能使用两个酒馆工具；对 Gemini 的其他关联应用权限给出配置建议 |
| 工具名变化导致重新授权 | 正式版首次使用时 Gemini 会弹一次授权，配置向导里说明 |

## 6. 实施阶段

1. ✅ bridge、AX 助手、导演下派、同步、安装与诊断、页面入口，vitest 覆盖（见下方「阶段 1 联调记录」）。原计划的 1、2 两步合并完成。
2. ✅ 停止时顺带停下 Gemini 里的任务；任务结束却没交稿时约一分钟内报错；上一轮酒馆任务还在跑时照常新建对话；清理孤立的交接文件（见「阶段 2、3 记录」）。多语言界面仍未实测。
3. ✅ 用量统计（按天计任务数）；写作超过 3 分钟时提示去 Gemini 查看。
4. ✅ 随 Host v0.11.0 发布（先合并 main 上的 v0.10.3–v0.10.5）。正式安装后需在 Gemini 里把 `tavern-studio` 的命令改为正式数据目录下的 `gemini/tavern-studio-mcp`。

v1 不做：后台任务（TableDB、分析）改走 Gemini、图片、流式输出。

## 阶段 0 验证记录（2026-12-17）

测试台：`prototype/harness.ts` 在真实数据目录的**临时副本**上调用生产构建 `dist/host-extension/backend.mjs` 的 `Studio`，用假的 CLI runner 代替导演线程，走原生子代理下派（`dispatchDirector` 写 taskFile → outFile → `sync` → `completeTurn`）。卡片：一张真实卡（无预设和世界书，taskFile 24–31 KB）。正式存档和真实线程都没有改动。

| 轮次 | Gemini 状态 | 材料投递 | 结果 | 用时 |
|---|---|---|---|---|
| R1 | 可见、不在前台 | MCP `wait_turn` 返回 Markdown（10,821 字） | ✅ 落楼；状态更新、摘要正常；好感度 21→22 | 约 50 秒 |
| R2a | 最小化 | MCP `wait_turn`（11,859 字） | ❌ `POLICY_DECISION_DENY`，模型没拿到材料，没有交稿 | — |
| R2b | 最小化 | 用户消息内联（11,666 字） | ❌ 交稿缺 `receipt_code`：Gemini 仍使用关联时的旧工具结构（`turn`/`answer`） | — |
| R2c | 最小化 | 用户消息内联，`answer` = 校验码 + 正文 | ✅ 落楼；好感度 22→24 | 约 38 秒 |
| R3 | 隐藏（⌘H） | 用户消息内联（12,741 字） | ✅ 落楼；好感度 24→26；结束后仍保持隐藏 | 约 43 秒 |

其他验证：

- **辅助功能**：codexhost 拉起的进程默认没有权限。macOS 27.3 把第三方辅助功能授权移到了单独的设置项，给 codexhost 授权后，当前会话和 Antigravity 线程都显示 `trusted`。Antigravity 线程执行 `gemini-ax status` 正常，命令沙箱没有拦截 AX。
- **隐藏应用**：新启动的进程看不到隐藏应用的 AX 窗口（数量为 0）。助手改为先 `unhide()`（不激活），结束后再 `hide()`。
- **长消息**：10 万字一次写入新 Task 的输入框，读回逐字一致，随后清空，没有发送，约 3 秒。256 KiB 上限约合 8.7 万汉字，内联方案能覆盖。
- **焦点与剪贴板**：每次发送前后，前台应用和剪贴板都没有变化。
- 共使用 5 次 Gemini Task（R1、R2a、R2b、R2c、R3）和 1 次 Antigravity 只读调用。

未验证：Gemini 完全退出后的冷启动、停止或取消当前 Task、多语言界面、正式工具名首次使用时的授权弹窗、带大型预设和世界书的卡片。

## 阶段 1 联调记录（2026-12-17）

用构建后的 `dist/host-extension/backend.mjs`，在真实数据目录的临时副本上测（一张真实卡，已有 4 层）。Gemini 里的 `tavern-studio` 指向这份副本的启动脚本。

| 轮次 | 导演 | 经过 | 结果 |
|---|---|---|---|
| 探针 | — | 从 Gemini 设置页起步，后台新建对话、切到 Task、写入后清空，没有发送 | ✅ 约 3 秒；Gemini 在前台时正确拒绝 |
| E1 | 替身导演（直接执行指令最后一行命令） | 2.5 秒唤醒成功，4 秒进入 writing，42 秒交稿落楼 | ✅ 好感度 26→29，有摘要，handoff 清空 |
| E2 | 临时的真实 Antigravity 导演（gemini-4-neon，low） | 导演约 11 秒执行命令并原样回报回执；47 秒落楼 | ✅ 好感度 29→32；这个导演用的是旧版角色，靠指令里写明的命令完成 |

其他发现：Gemini 在需要交稿时才启动 MCP 进程，启动后 15 毫秒内收到提交；`setup` 本身 30–400 毫秒返回，编译在后台进行。

未验证：在正式数据目录安装并从阅读器界面走完整流程（包括新面板的实际显示）、停止时 Gemini 那边的任务、Gemini 完全退出后的冷启动、英文界面、带大型预设和世界书的卡片。

## 策略拦截复查（2026-12-17）

现象：E1、E2 两轮都落了楼，但 Gemini 在对话里报「submit_turn 被权限策略拒绝（permission_denied: Policy check failed）」，接着把整篇正文贴进回复。bridge 日志显示两轮各只有一次调用，并且都提交成功。

判断：拦的是**工具结果回到模型**这一步，调用本身不受影响。当时 bridge 的成功回执是「已提交（RECEIVED-…）。请只回复这条回执，然后结束。」把历次记录放在一起看：纯回执（`RECEIVED-…`、`DONE: 1/1 accepted`）全部通过；带材料或带「请……」的结果都被拒。Gemini 的系统日志里没有对应记录，这个结论是根据行为推断的。

改动：去掉 bridge 返回内容里的所有祈使句（见风险表），协议版本 1.1.0，工具参数不变，不用重新关联。用户消息里补一段：回执各代表什么、被拒怎么办，以及被拦截时不要在回复里重复正文。

复测（替身导演，测试副本，1 次 Task）：38 秒落楼，好感度 32→34；Gemini 只回复 `RECEIVED-06a050a5` 就结束了，没有报拒，也没有重复正文。

残余风险（两条都已在阶段 2 处理）：
- 如果拦截发生在调用**之前**（比如检查交出去的正文本身），楼层就落不下来。现在写作 45 秒后，同步会在后台让助手看一眼这一轮的对话；连续两次（间隔至少 20 秒）看到任务已停、却没有正文也没有失败报告，就报「任务已经结束，但没有交稿」，不再等 20 分钟。前提是这一轮的对话正显示在 Gemini 窗口里；用户切到别的对话时仍退回 20 分钟超时。
- 上一轮的 Gemini 任务还没结束时，唤醒助手原先会以 `gemini-busy` 拒绝发下一轮。现在它从窗口标题认出正在跑的是酒馆自己的旧任务，照常新建对话（已实测）。别人的任务在跑时仍然拒绝。

## 阶段 2、3 记录（2026-12-17）

### 怎样认出酒馆自己的对话

Gemini 的窗口标题是「Gemini - <当前对话的第一条消息>」，侧边栏按钮的描述也是第一条消息，按钮带固定编号 `sidebar.conversation.c_<16 位十六进制>`。酒馆消息的第三行是 `# 酒馆写作请求 <请求编号>`，所以助手（v2）用这串文字认对话，与界面语言无关。发送后助手把侧边栏编号记进 `<key>.ax.json`，停止时用它找回对话。

### 改动

| 位置 | 改动 |
|---|---|
| `gemini-ax.swift`（helperVersion 2） | 新命令 `check`（只读：本轮对话是否在显示、任务是否在跑，写 `<key>.check.json`，连续空闲时保留第一次的时间）和 `stop`（必要时在后台从侧边栏打开本轮对话，按停止）。`send` 遇到运行中的酒馆旧任务时照常新建对话。停止后 Gemini 会把整条原消息放回输入框，助手只清掉**带完整校验码结尾**的酒馆消息，用户自己写的草稿一律不碰。只在看不到窗口时才取消隐藏，隐藏回去之前先等取消隐藏生效 |
| `gemini.ts` | `geminiOutcome` 读 `check` 和侧边栏编号；`geminiEnded` 判断「任务已结束但没交稿」；`GeminiApp.check/stop` 后台启动助手（输出进 `helper.log`），同一请求 15 秒内只看一次；`refresh()` 在读者更新后自动重写旧 bridge、后台重编旧助手，旧助手编译期间照常可用；`usage.json` 按本地日期计数，保留 62 天；`sweep()` 清掉没有存档在等、且 10 分钟没动过的 Gemini 请求文件 |
| `backend.ts` | `syncGemini` 计数（同一请求同一事件只计一次）、45 秒后开始后台查看、结束未交稿时报错；停止 Gemini 轮次时若助手可能已发出（有 `.ax.json` 成功记录或 `.lock`）就后台停止 Gemini 任务；`catalog` 调 `refresh`，`gemini.status` 与派发前清理孤立文件 |
| `page.mjs` | Gemini 设置里显示今天和近 7 天的任务数；写作超过 3 分钟时在等待区提示去 Gemini 查看（可能在等工具授权）；说明停止会一并停下 Gemini 任务 |

### 联调（存档副本、替身导演，共 3 次 Gemini Task）

| 场景 | 结果 |
|---|---|
| A 发出后直接放弃（不停止），A 仍在跑时立刻发 B | ✅ 助手记下 `busyTavern = A`，新建对话发出 B（4.7 秒） |
| B 写作 8 秒后在书房停止 | ✅ 助手按到停止键（`stopped`，没有确认弹窗），B 没有交稿 |
| A 晚到的交稿 | ✅ bridge 记录 `reject not_found`，楼层数不变 |
| 停止后 Gemini 把 B 的原消息（17,655 字）放回输入框 | 发现后修复：`stop` 清掉它；`probe`/`send` 遇到这种遗留消息先清掉（实测 `clearedLeftover: true`） |
| 用侧边栏编号停止已结束的 A | ✅ 后台打开 A 的对话，报 `not-running`；不存在的请求报 `not-found` |
| 隐藏状态下连续三次快速 `stop` | 修复前 Gemini 被留在取消隐藏状态；修复后保持隐藏 |
| 一轮正常写作（v2 助手，Gemini 隐藏） | ✅ 36 秒落楼，好感度 34→36；Gemini 只回 `RECEIVED-…`；结束后仍隐藏 |
| `check` | 约 0.6 秒；隐藏时只要窗口对 AX 可见就照常读取，不取消隐藏 |
| 用量 | 当天发出 3、交稿 1，与实际一致；交接目录清空 |

未验证：「任务结束但没交稿」的真实触发（需要 Gemini 在调用前拦截，难以构造，只有单元测试覆盖）；多语言界面；Gemini 冷启动；正式数据目录安装与阅读器内的完整流程。

## 底部栏高度（2026-12-17）

全屏阅读器里，写手选择和输入框所在的底部栏原先按内容撑开，四个执笔者还会折成两行，在 760 像素高的窗口里占到一半，而且不能调整。原因之一是帮手面板隐藏时底部栏被排进了第 3 行（`auto`），只有面板展开时才有高度上限。

现在底部栏固定在第 4 行：默认最多占页面一半，放不下时在栏内滚动，并优先显示输入框和发送按钮；顶边有拖动柄，拖动、方向键（Shift 加速）、Home/End 调整，双击或 Esc 恢复自动，高度存在本机，最多占页面四分之三。手动设定高度后，输入框随栏变高，变矮时先缩输入框（最少两行）。执笔者宽度够时排成一行。Chrome 测试见 `tests/host-browser.mjs` 最后一条。

## 手机与全屏（v0.11.0）

CodexHost 的网页端只把扩展放在右侧栏的标签页里，手机上的外框由 Host 决定。阅读器这边做了三件事：

- 页头新增「全屏」。浏览器支持元素全屏（Android Chrome、桌面）时用原生全屏；不支持时（iPhone Safari），阅读器变成覆盖整个可视区域的固定层，并请 Host 展开侧栏。覆盖层跟随 `visualViewport`，软键盘弹出时输入框仍在键盘上方；若外层抽屉带 transform，会量出偏移并抵消。全屏时页头、正文和底部栏让开刘海与底部横条（`env(safe-area-inset-*)`）。
- 触屏设备上文本框、下拉框统一 16px，避免 Safari 聚焦时放大页面；主要按钮至少 36px 高；底部栏拖动柄加高到 28px。
- 阅读器宽度不足 480px 时，四个执笔者排成一行，只显示名字。

Chrome 测试：模拟 iPhone 尺寸、去掉元素全屏后，阅读器覆盖整个可视区域，退出后回到原位；文本框为 16px。未在真机 iPhone 与 Android 上验证，也未验证 Host 网页端自身在手机上的外框表现。

## 写手选择（v0.11.1）

v0.11.0 里 Gemini App 装好后仍然选不了：故事处在「原生子代理」模式时，选择器把导演引擎以外的写手都锁成「此模式不可切换」，Gemini 也被一起锁上；发请求时还会把执笔者换回导演的引擎。直连模式的故事则根本不列出 Gemini。Gemini 的派发只需要共享导演，与故事的执行模式无关，所以现在两种派发模式、两种执行模式下都能选它，直连模式没有导演时显示「需要导演」。

外部 API 原来只接在后台执行器上。现在它也是写手 `external-api`：后端按导演写手的预算组好整轮材料（历史填满 256 KiB 减去角色指令），角色指令作为 system 消息，用全局外部 API 的默认模型请求，结果和其他写手一样落楼或进草稿。请求在内存里跑（`ExternalRuns`，代理超时 180 秒），停止就中止请求；后端重启后这一轮报中断，只能放弃，不会重发。模型名不符合存档格式（比如带 `/`）时照常调用，只是不记在楼层上。

## 关掉窗口后的唤醒（v0.11.2，助手 v3）

实际使用中唤醒连续以 `gemini-foreground` 失败。复现结果：Gemini 关掉最后一个窗口后会把自己标成隐藏，窗口数为 0；`unhide` 找不回关掉的窗口；助手于是发送重新打开事件，虽然指定 `activates = false`，Gemini 收到后仍然激活自己到前台，前台检查就此放弃。收尾的重新隐藏又依赖 `hide()` 的返回值，而它在当前系统上即使成功也返回 false，所以 Gemini 留在前台，下一轮一开始就失败。

助手 v3：重新打开后若 Gemini 抢了前台，而且原来的前台不是 Gemini，就激活原来的应用，等焦点回来再继续；收尾一律按 `isHidden` 判断并最多重试两次隐藏。只隐藏（⌘H）而窗口还在时，助手直接在后台操作，不取消隐藏。两种情况都已用编译后的助手 probe 在本机验证：前台不变，剪贴板不变，Gemini 结束时仍是隐藏的。重新打开的那一下 Gemini 会在屏幕上闪现不到一秒。
