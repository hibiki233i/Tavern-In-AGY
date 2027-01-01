# Tavern-In-AGY 与 CodexHost 同步指南

本仓库维护 CodexHost 酒馆书房。每次同步都要核实提交历史、可运行的功能和安装产物。Git 自动合并只解决源码合并问题。

## 确认范围

1. 检查 `git status -sb`、`git remote -v`、`git branch -vv` 和 `git worktree list`，记下当前开发分支及其提交、本地 main、origin/main 和 upstream/main。保留已有改动、存档和分支。
2. 分别执行 `git fetch upstream` 和 `git fetch origin`。本仓库的 upstream 是 FACK-ANTHROPEEC/Tavern-In-AGY，origin 是维护 CodexHost 的分叉仓库。不要向 upstream 推送。
3. **在合并前**保存共同祖先及上游目标 SHA。用以下命令检查新增提交，逐项记录功能、修复、依赖、配置、迁移、安装和测试变化。同步已有合并提交时，用上次记录的上游 SHA 对比，避免遗漏已经合入但尚未适配的变更。

```sh
feature=$(git rev-parse HEAD)
target=$(git rev-parse upstream/main)
base=$(git merge-base "$feature" "$target")
git log --oneline "$base..$target"
git diff --stat "$base" "$target"
git diff --name-only "$base" "$feature"
git log --left-right --oneline main...origin/main
```

## 合并和适配

- 核对 origin/main 独有提交，避免遗失分叉仓库的更新。在用户指定的目标分支整合上游和开发分支，能快进时使用 `git merge --ff-only`。历史分叉时保留双方提交并审查合并结果，避免硬重置或强推。通过 `git merge-base --is-ancestor "$feature" HEAD` 和 `git merge-base --is-ancestor "$target" HEAD` 核实祖先关系。
- 逐项记录上游变更在 Host 的入口、验收用例和结论。区分共享实现已生效、Host 已移植、宿主专属、未完成。即使没有冲突，也要检查下面四条调用路径。

| 上游入口 | CodexHost 核对位置 | 重点 |
| --- | --- | --- |
| src/core | src/codexhost/composer.ts、backend.ts、store.ts | 确认实际调用共享函数，检查默认值、序列化和重载 |
| src/agy、plugin/agents、hooks | backend.ts、roles.ts、memory-addons.ts | RPC 注册、生成与取消、异步写回、线程与周目隔离 |
| src/ui | page.mjs、web.mjs、reader.css | 主页面和右侧栏、窄屏、中文输入、并发请求和旧后端降级 |
| scripts、package.json、plugin/plugin.json | scripts/build-host.mjs、scripts/install-host.mjs、src/codexhost/manifest.json | 分别验证构建、版本提示、安装与更新，保留用户数据 |

- 优先复用共享引擎。Host 的角色卡按 cardId 聚合，周目按故事 id 操作。收藏和头像由同卡周目共享。不得为同步功能覆盖旧存档、清空配置或重建用户数据。卡片内容按不可信输入处理，保留沙箱、IPC 体积限制及分片传输。
- 新的 RPC 同步更新注册清单测试。修改数据结构时覆盖旧文件缺字段、重启后读取和删除清理。版本变更要核对 Host 清单、HOST_VERSION、READER_VERSION，以及 AGY 的包版本、锁文件、插件清单、后端和 UI 版本。两个宿主可以独立发布，分别核对。

## 验证和交付

1. 在干净环境用 `npm ci` 安装锁定依赖。使用临时数据目录和合成样本，避免读取或提交真实角色卡、会话、凭据与本地构建产物。
2. 运行 `npm test`、`npm run build`、`npm run build:host`、`npm run install:host -- --check` 和 `git diff --check`。Host 构建包含类型检查。检查六个扩展文件，单个 JS 模块不超过 2 MiB，包内不含独立 HTML 或 WASM。
3. 使用构建后的 page.mjs 与 backend.mjs 联调。卡库至少覆盖 13 张卡、同卡多周目、全角和中文搜索、收藏切换与重启、末页回退、当前卡置顶和跨页缩略图。核对快速切换及旧存档。涉及生成或真实宿主的行为单独报告验证范围。
4. 仅在任务包含安装时使用 `npm run install:host`。通过本机 CodexHost 控制台安装或更新，保留启用状态和数据。不要直接编辑正在使用的扩展目录。AGY 的 `npm run update` 和 `npm run install:plugin` 只操作 AGY。
5. `npm run update:host` 用于获取 origin/main 上已经适配的代码并安装，只允许快进。开发同步仍需按本文检查 upstream/main。交付时报告两个提交范围、功能清单、测试结果、未验证项及本地提交、推送和安装状态。更新下方记录，便于下一次复查。

## 同步记录

2027-01-01 已复核开发分支 `476755b` 与上游 `9182bdc`。原 10 项进度、版本交付位置及后续批次见[移植计划与进度](docs/codexhost-porting-plan.md)。

- Host v0.17.0（基于 9851dea，功能提交 03da4a7，对照 #63 的 ba09d67、d034d91 和 #52 的 51ed224，均为 Host 独立实现，上游自 9182bdc 起无新提交）。资源库的 cardPersonas 记录每张卡的默认人设，新 RPC 为 persona.bind，共 127 个。绑定只用于空白周目和导入，已有周目视为手选，分叉、重演和复制沿用来源。删除人设或该卡最后一个周目时清理绑定。称呼变化时由 store.ts 的 keepSignatures 在同一次保存里给无署名的旧楼写入旧称呼，不做启动迁移。送模、正则、填表和档案分析按各楼署名处理，共享引擎的 turnUserNames 默认关闭，AGY 行为不变。story.branch 增加 copy: true，完整复制周目，不带走直连绑定、进行中的任务、待用提纲和图片域名授权，由 storyCopy 能力字段控制界面显示，避免旧后端误建空白周目。新增 Story 字段时须同步 tests/codexhost-persona-copy.test.ts 的字段清单。通过 990 项测试和 56 项 Chrome 用例。使用合成样本，未调用真实写手，未在真实宿主验证。AGY 保持 v0.10.0，未合并上游。未推送或安装。

- Host v0.16.0（基于 a626595，功能提交 9078c4d，对照 #61 的 bd2a3da、#64 的 b020cad、#65 的 1bc699b，均为 Host 独立实现，上游自 9182bdc 起无新提交）。子会话正文入档前用 thread list --cwd 查写手会话的实际模型，记为 model 与 modelVerified，与请求不同时另存 requestedModel、requestedThinking。查询失败、超时或字段无效时按请求值入档，不影响正文。三处 [TAVERN_DISPATCH] 都写全命令并以 turnKey 作 --request-id，旧导演不用重建。停止时选定写手仍须确认取消，同名的重复子会话尽力清理。全局设置 skipWriterNotice 默认关闭，开启后派发用 --watch false，省去完稿后再唤醒导演。修复换模型时沿用旧思考档位。原生子代理以 self 派发，实际模型无法核实，只改文案，不加按名称选模型。写手会话复用经评估不做：直连模式本就复用，导演模式每轮送全量上下文，复用会重复占用并残留已编辑或隐藏的内容。RPC 仍为 126 个。验证入口为 tests/codexhost-dispatch.test.ts 和 tests/host-browser.mjs，通过 969 项测试和 53 项 Chrome 用例。会话列表字段、命令参数和本机 22 个模型名称的格式已对照 CodexHost 0.71.0 核实，未做真实派发，未调用真实写手。AGY 保持 v0.10.0，未合并上游。已将 9851dea 推至 origin 开发分支，并经本机控制台（CodexHost 0.71.0）从 v0.15.0 更新到本版，确认扩展已启用、后端运行中，安装文件与构建产物一致，原有存档未变。

- Host v0.15.0（基于 f3f1c8e，对照 33ec2e6..9182bdc 中 #50 的 43263ef、510342a 等，均为 Host 独立实现，上游自 9182bdc 起无新提交）。隐藏楼层的标记 hidden 按候选保存，新 RPC 为 floors.setHidden，共 126 个。composer.ts 的 prepareTurn 分开返回可见楼 floors、原楼号 numbers 和真实楼数 total：窗口、摘要、扫描和深度按可见楼，表格边界、作者注释间隔和楼号按真实楼。TableDB 与 RUBY 仍读全文。JSONL 用上游的 extra.tavern_hidden_turn 双向互通，含隐藏楼的章节总结暂不使用。脚本改 is_hidden 现在报错，原先静默成功。上下文明细见 breakdown.ts，previewDetail 以 explain 打开收集器，与实际发送共用同一次组装，返回历史区间、世界书去向、token 估算和预设槽位。同时修复未知位置和 0 到 1 之间深度的世界书静默丢失（改放角色定义后）、outlet 名为 constructor 等时整个故事无法组装、只有角色注释含 EJS 时不加载沙箱、角色文件未安装时预览少算角色指令。无名 outlet 与 SillyTavern 一致不送出，并在明细中提示。没有隐藏楼时提示词逐字不变。验证入口为 tests/codexhost-hidden-floors.test.ts、tests/codexhost-context-breakdown.test.ts 和 tests/host-browser.mjs，通过 919 项测试和 51 项 Chrome 用例。使用合成样本，未调用真实写手，未在真实宿主验证。AGY 保持 v0.10.0，未合并上游。已将 a626595 推至 origin 开发分支，并经本机控制台（CodexHost 0.71.0）从 v0.14.0 更新到本版，确认扩展已启用、后端运行中，安装文件与构建产物一致，原有存档未变。

- Host v0.14.0（基于 9a03789，从 33ec2e6..9182bdc 选取 027dd40、07a8d19 的分层摘要，并对照 d394a8c、37680f7、c4f1469，均为 Host 独立实现）。presetSummary 按周目让预设单独提供摘要，来源只由 composer.ts 的 summarySource 判定，直连、导演两种模式、Gemini 和外部 API 共用，同时修复 Gemini 在表格接管时仍被要求写摘要。layeredSummary 复用导入聊天里的章节总结，见 paired-history.ts，按内容指纹核对楼层，切稿、编辑或回滚后自动失效或恢复，与上游 v0.16.1 的 tavern_paired_history 双向互通，记录上限 1 MB（上游导入端为 256 KB）。带 bbs_hidden 的楼不论开关都会恢复正文。plotGoalsConfig 为 QRF 增加跨轮目标，见 plot-goals.ts，账本绑定前文指纹，到期才自动规划，失败、停止或放弃后可直接续写。新 RPC 为 goals.save、goals.clear，共 125 个。三项默认关闭，关闭时提示词逐字不变。验证入口为 tests/codexhost.test.ts、tests/codexhost-paired-history.test.ts、tests/codexhost-plot-goals.test.ts 和 tests/host-browser.mjs，通过 859 项测试和 46 项 Chrome 用例。使用合成样本，没有真实柏宝书文件，未调用真实写手，未在真实宿主验证。AGY 保持 v0.10.0，未合并上游。已将 32af9f9 推至 origin 开发分支，并经本机控制台（CodexHost 0.71.0）从 v0.13.0 直接更新到本版，确认扩展已启用、后端运行中，安装文件与构建产物一致，原有存档未变。

- Host v0.13.1（基于 edf9438，核对 e35629e..9182bdc，含 33ec2e6 之后的 37 个新提交）。移植阅读器首行定位、旧楼面板按需加载、方向键切换开场与末楼候选、卡库上下跳页和桌面字号适配。阅读位置按周目、版本和阅读区域保存在标签页，跨页恢复复用 floors.page。独立审核后补测高面板、隐藏侧栏、头像延迟、回看时重抽、中文组词和卡库请求乱序。合成 24 楼故事首次创建的美化 iframe 从 24 个降至 5 个，选择首行定位后长回复正文距阅读区顶部 16 像素。干净环境通过 727 项测试和 39 项 Chrome 用例、AGY 与 Host 构建、安装包检查，另用构建模块复测 5 项卡库用例。详见[移植与待办清单](docs/codexhost-upstream-9182bdc.md)。AGY 保持 v0.10.0，未合并上游。未调用真实写手，未在真实宿主验证本版，未推送或安装。

- Host v0.13.0（基于 1b2193f，从 e35629e..33ec2e6 选取 2024ac1、573c172、426d33f、e00971c、23a5489 的相关功能）。TableDB 按周目、楼层、候选和前文隔离行、锁与进度，重抽只对请求副本回退。每周目最多保存 120 份非当前候选快照，旧档缺快照时使用共同前文。卡库通过 card.replacePreview 和 card.replace 分片上传 JSON 或 PNG，按周目和字段预览后一次写入，单独确认助手脚本和同卡共享头像，保留原档和开场状态。更新内容会关闭美化、助手、EJS 及网络授权。历史行动重演复用 story.branch，从上一楼新建周目，保留原档和本页草稿。独立审核后补测停用切稿、历史锁、同毫秒同文候选、分表进度、取消和迟到回调、开场偏移、权限撤销、预览失效与保存失败。验证入口为 tests/codexhost.test.ts、tests/codexhost-library.test.ts 和 tests/host-browser.mjs。干净环境通过 727 项测试、27 项 Chrome 用例、AGY 与 Host 构建及安装包检查。构建后的模块另通过 5 项卡库和 13 项移植相关用例。使用合成样本，未调用真实写手，未在真实宿主验证。AGY 仍为 v0.10.0，未合并 upstream/main。后续已将 edf9438 推至 origin 开发分支并经本机控制台安装，确认扩展已启用并运行。

- Host v0.12.1（基于 f401cca，从 e35629e..33ec2e6 选取 224a119、6d93574 的 JSONL 互通改动）导入时按新周目校验并恢复聊天变量，导出时保留 JSON 类型，当前稿与每条候选均兼容两种摘要字段、推理和 MVU。独立玩家消息与空回复分开保存，阅读器、助手、EJS 和写手按实际消息处理。独立玩家状态默认跟随上一楼候选，显式修改后独立保存。开场标记同时核对卡内模板和渲染结果，防止重复导入或吞掉手改内容。独立审核后补测候选不明、切稿状态继承、开场去重和变量隔离。干净环境通过 716 项测试、23 项 Chrome 用例、AGY 与 Host 构建及安装包检查。用构建后的模块复测 5 项卡库与 20 项移植用例，并用上游 33ec2e6 的 JSONL 导出器、导入器双向核验。使用合成样本，未调用真实写手。AGY 版本保持 v0.10.0，未合并 upstream/main。

- Host v0.12.0（基于 694d269，从 e35629e..33ec2e6 选取 dcf95ea、d2d8767、ba4f7aa 等的相关改动）在请求副本里按当前开场或上一楼激活的候选解析编号，清理菜单和重复摘要，保留原始楼层。写手与 QRF 在 composer.ts 共用近期六轮与当前行动的扫描路径。普通命中不再受导入的 token_budget 截断，保留 TableDB 独立预算、写手和规划任务 256 KiB 限制。QRF 收到完整普通命中项及最多 150 条、8000 字符的索引，可用 `<lore>` 临时补入最多 6 条未命中设定。后台任务与待用提纲只保存索引摘要和编号，索引变化时跳过旧点名，重抽不借用下一轮规划。复审 v0.11.9 后补齐旧卡变量读取、面板连续写入和独立按钮渲染。验证见 tests/story-input.test.ts、tests/lorebook-engine.test.ts、tests/codexhost.test.ts 和 tests/host-browser.mjs。干净环境通过 709 项单测与集成测试、22 项 Chrome 用例、AGY 与 Host 构建、安装包检查。用构建后的模块复测 5 项卡库及 10 项移植用例。未在真实宿主或联网模型上生成。AGY 版本保持 v0.10.0，未合并 upstream/main 或安装。

- Host v0.11.9（基于 79b39cf，从 e35629e..33ec2e6 选取 be916ca、1b3dd94、11f708a、f873a3a 等的相关改动）兼容卡片和预设的助手脚本别名与嵌套开关，按 cardId 共享角色变量覆盖，显式清空后重启仍为空。EJS 和获得助手授权的面板可读卡片默认变量。阅读器保留美化块内缩进、拆分后续正文、解码标题，已保存楼层的玩家输入支持 placement=1 展示正则。玩家面板限静态沙箱，超出通信预算时回退原文。验证见 tests/frontend-beautifier-compat.test.ts、tests/preset-parser.test.ts、tests/codexhost.test.ts 和 tests/host-browser.mjs，覆盖无常驻脚本的变量读写和窄屏玩家面板。AGY 保持 v0.10.0，未合并上游或安装。

- Host v0.11.8（基于 7bc5241）在保持模型输入/输出（`PROMPT_LIMIT`/`REPLY_LIMIT` 256 KiB、卡片核心文本与预设 `prompts` 512 KiB）与宿主 `IPC_LIMIT`（2 MiB）不变的前提下，放宽非提示词体积上限：单段美化 HTML/widget（`boundedSegments`）`128 KiB → 1 MiB`（修复大型美化表单/状态栏被降级为源码文本）、初始视图快照 `VIEW_LIMIT` `1 → 1.5 MiB`、卡片助手脚本 `256 KiB → 2 MiB`、全局助手脚本单条 `128 → 512 KiB` / 累计 `512 KiB → 1 MiB`、正则 `replaceString` `32 → 512 KiB` / 单次导入与累计 `512 KiB → 1 MiB`、预设总记录与上传 `2 → 8 MiB`、`card_png` `12 → 32 MiB`、头像/`IMAGE_LIMIT` `8 → 16 MiB`、聊天/存档导入 `CHAT_LIMIT` `6 → 16 MiB`、EJS 沙箱内存 `16 → 32 MiB`、`helper.ejs` 模板 `256 KiB → 1 MiB`、消息变量与助手变量总量 `1 → 4 MiB`。验证入口为 `tests/codexhost.test.ts`。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.11.7（基于 72f9e74）仿照预设的双层体积校验，将 `Card`（整卡 `8 MiB`，核心文本字段仍为 `512 KiB`）与 `Lorebook`（`8 MiB`）的存储上限从 `512 KiB` 放宽，同步将 `card_json` 与 `lorebook` 分片上传上限调至 `8 MiB`；`lorebook.get`、`card.lorebook.get` 及 `lorebook.saveEntry/deleteEntry/toggleEntry` 在响应达到 `2 MiB` IPC 上限时复用 `Downloads`（`export.chunk` / `export.abort`）分片下发，未新增 RPC。验证入口为 `tests/codexhost.test.ts`。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.11.6（codexhost-helper-layout 分支，基于 6f6b433）常驻助手不再随内容自动长高：外壳以固定模式载入，卡片文档铺满外壳并在里面滚动，脚本的 fixed 弹窗和悬浮按钮按助手页面排版。助手页面默认高度跟内容走（外壳报的内容高度写进 --ts-helper-auto，clamp(120px, 内容, 32vh)），下边缘可拖动（tavern-studio:helper）。「弹出窗口」把页面变成阅读器内的浮动窗口，顶栏拖动、右下角调大小，位置大小存在 tavern-studio:helper-float；「铺满阅读器」覆盖整个阅读器，待确认修改出现时自动退出。三种模式都只改 CSS，iframe 不移动，所以脚本状态、授权和通道不受影响；没有做成独立浏览器窗口，因为移动 iframe 会重新加载。正文美化面板加了下边缘和右下角拖动手柄，手动尺寸按卡片、面板类型和标题存在 tavern-studio:plates，固定后经 ts-sandbox-fit 消息让外壳切换模式。验证入口为 tests/codexhost-build.test.ts（尺寸记忆、浮动窗口位置与切换）和 tests/codexhost-helper-page.test.ts（外壳固定模式）。没有在真实浏览器里跑 host-browser。AGY 保持 v0.10.0。
- Host v0.11.4（codexhost-slash-history 分支，基于 2295062）triggerSlash 改为斜杠命令解释器 src/codexhost/slash.mjs，支持管道、变量、计算、消息、注入和生成命令；不支持主线续写、条件循环与代码块。新增只读的 getChatHistoryBrief / Detail（只限当前角色卡、需读取授权，后端 RPC 为 helper.chatHistory）和固定返回 null 的 getScriptWorldbookName。验证入口为 tests/codexhost-slash.test.ts、tests/codexhost-helper-runtime.test.ts 和 tests/codexhost.test.ts。AGY 保持 v0.10.0。
- Host v0.11.3（基于 3aa0fee）为所有已开启助手的新旧周目默认放行 HTTPS 脚本和资源，保留原域名列表供切回。新增按周目启用的酒馆插件兼容模式，补充预设脚本挂载点、酒馆模块、Vue 模板编译、HTTPS 加载及提示词模板语法。使用范围见 docs/codexhost-helper.md。验证入口为 tests/codexhost.test.ts、tests/codexhost-helper-runtime.test.ts 和 tests/host-browser.mjs。AGY 保持 v0.10.0，本次未合并 upstream/main。

- Host v0.11.2（基于 e49f27b）修复 Gemini 窗口被关掉后唤醒必然失败：Gemini 关掉最后一个窗口时会把自己标成隐藏，助手用重新打开事件找回窗口，但 Gemini 收到后总会激活自己，助手随即以 gemini-foreground 放弃，而且没能把它重新隐藏，下一轮一开始也在前台。助手 v3 在重新打开后把焦点交还原来的应用再继续，收尾时按实际隐藏状态（hide/unhide 的返回值在新系统上总是 false）重新隐藏。已在本机用编译后的助手 probe 验证关窗和隐藏两种情况。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.11.1（基于 bea93e0）让 Gemini App 和外部 API 都能在底栏选为写手。Gemini 不再受「原生子代理」模式锁定，直连模式的故事也能选它（仍由共享导演唤醒）。外部 API 是新的第五个写手 `external-api`：书房后端用「规划与分析」里的全局外部 API 设置和默认模型直接请求，角色指令作为 system 消息，不需要导演或绑定会话；调用只在内存里，停止即中止请求，后端重启后这一轮报中断、不会重发。手机宽度下写手用短名排成一行。验证入口见 tests/codexhost.test.ts（外部 API 写手）、tests/codexhost-gemini.test.ts（直连模式唤醒 Gemini）和 tests/host-browser.mjs（写手选择）。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.11.0（基于 03eca73，合并了 v0.10.3–v0.10.5）新增 Gemini App 写手：导演运行本地 AX 助手，在 Gemini 里后台新建一个 Task 对话，把整轮材料作为消息发出；Gemini 通过本地 MCP `tavern-studio` 交回正文，bridge 只返回状态码以免被 Gemini 当成注入拦下（permission_denied）。助手 v2 能停止本轮的 Gemini 任务、约一分钟内发现结束未交稿、在上一轮酒馆任务未结束时照常新建对话；另有按天任务计数和孤立交接文件清理。新 RPC 为 gemini.status、gemini.setup、gemini.probe，bridge 和 Swift 源码嵌在 backend.mjs 里，包仍为 6 个文件。阅读器底部栏可拖动调整高度；手机上执笔者排成一行、输入框 16px、新增「全屏」（无元素全屏时用覆盖层并跟随软键盘）。设计与联调记录见 docs/gemini-app/PLAN.md，验证入口见 tests/codexhost-gemini.test.ts 和 tests/host-browser.mjs。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.10.5（基于 582b5b2）修复助手写入请求携带未定义的可选字段导致 MVU 全局变量初始化失败。tests/host-browser.mjs 检查传输前的未定义字段，并验证全局变量重启后仍可读取。AGY 保持 v0.10.0，本次未合并 upstream/main 或 Gemini 分支。
- Host v0.10.4（基于 918926e）在助手沙箱加载外部模块前提供 Vue 3 运行时与 YAML，通过现有写入队列支持 SillyTavern.saveChat，修复 MVU 启动报错。浏览器回归见 tests/host-browser.mjs。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.10.3（基于 c28f902）支持按周目单独授权 HTTPS 图片域名，修复单独头像标签和同一行多条模块导入的兼容性，区分资源拦截和加载失败。验证入口见 tests/host-browser.mjs、tests/codexhost-helper-page.test.ts 和 tests/codexhost-helper-runtime.test.ts。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.10.2（基于 958664a）修复聊天变量类型往返和人设编辑，增加共享资源冲突检查、分片快照复用及确认队列失效处理。阅读器协议见 src/codexhost/helper-protocol.mjs。运行 npm run test:host:browser 可在 Chrome 中验证双层沙箱、主页面和侧栏交互。AGY 保持 v0.10.0，本次未合并 upstream/main。
- Host v0.10.1（基于 9eb675b）分三批修复酒馆助手。第一批隔离跨卡变量，保护消息移动、世界书追加和候选往返。第二批校验人设回执、常驻助手授权和生成结果归属。第三批加入变量确认队列，隔离新周目和剧情分支的聊天世界书及消息变量。验证入口见 tests/codexhost-build.test.ts、tests/codexhost-helper-runtime.test.ts 和 tests/codexhost.test.ts。AGY 保持 v0.10.0，本次未合并 upstream/main。
- 上一次共享基线为 v0.9.0（c0ae3b2）。Host 已有 TableDB、QRF、RUBY 和独立的导演及写手调度。历史 AGY 增强代理套件、IM 桥接与 Discord 状态嵌入仍按宿主分别维护，不能从合并历史推断等价。
- v0.10.0（codexhost-helper-parity 分支）酒馆助手兼容层从 101 个接口扩到 155 个：聊天与全局世界书、正则整类替换、当前角色卡和人设写入、脚本树、原始导入、宏、变量结构、音频、显示消息与 EJS 渲染。新 RPC 为 helper.library、helper.ejs、lorebook.setGlobal。验证入口见 tests/codexhost-helper-runtime.test.ts 与 tests/codexhost.test.ts。 审查后：帧传来的 id、revision、reviewed 不再覆盖阅读器的值；脚本导入的预设和角色卡不带自带脚本；脚本库确认面板显示完整代码，过长则拒绝；EJS 需要读取授权；其他人设的说明不进资源包。
- v0.9.1（e35629e）相对 c0ae3b2 新增 4 个提交。开发分支 2200d76 已在 4a8ba98 合并。Host 接入角色卡搜索、分页、按页缩略图、当前卡置顶、收藏与安装更新检查。验证入口见 tests/codexhost-library.test.ts、tests/codexhost-install.test.ts 和 tests/codexhost-build.test.ts。旧卡没有导入时丢弃的标签，仍可按名称检索。
