# 在 CodexHost 使用酒馆助手脚本

## 在书房打开

1. 导入带脚本的角色卡，或在「设定 → 预设」导入含脚本的预设并绑定到当前故事。纯提示词副本不含脚本。全局脚本在「规划与分析」管理。
2. 在「设定 → 本故事」开启「美化卡片沙箱视图」和「启用受限卡片交互桥接」。只对信任的脚本打开这两个开关。需要更接近原版的能力时，再按需打开下方的扩展权限。只要有启用的脚本，正文下方就会出现「酒馆助手」。面板折叠时脚本也会运行。
3. 展开面板查看按钮和最近一条脚本提示。需要读取预设条目、角色资料、人设说明、世界书或正则时，点「允许读取当前资源并重载」。这会将当时已绑定的资源快照交给该面板内的全部启用脚本。编辑资源内容后可点「重新加载」。切换周目、关闭桥接或更换脚本会撤销授权。
4. 输入草稿后可点「用助手预览当前输入」。这会把草稿交给脚本，执行本地提示词钩子。检查结果后点「采用建议」只会替换输入框。发送仍需自己操作。
5. 查看「待确认」里的修改内容。提交聊天变量会替换普通聊天变量，未列出的普通键会删除。提交状态会合并可写字段。脚本只能申请替换最新一条角色正文。确认前不会执行这些批量修改，拒绝或周目版本改变后请求失效。

## 扩展权限

「设定 → 本故事」打开桥接后，下方多出「酒馆助手扩展权限」。每个开关只对本故事生效，默认全部关闭；关闭时行为与旧版一致。改动开关后常驻助手会重新载入。

| 开关 | 打开后 |
| --- | --- |
| 允许脚本发起生成 | generate()、generateRaw()、generateQuietPrompt() 可用。请求由阅读器按当前故事组装（世界书、预设、历史与输入），再作为后台任务交给本故事的后台执行方（导演代理或外部 API）。结果仅交还发起请求的阅读器和原脚本帧，不写入楼层。其他窗口可以轮询进度，重载后的帧无法接收旧结果。只有发起帧能通过 stopGenerationById / stopAllGeneration 停止该任务。同一时间只有一个后台任务。 |
| 允许脚本改写发送前的请求 | 每次续写或重抽前，阅读器把真实请求交给常驻助手，依次触发 GENERATION_AFTER_COMMANDS、CHAT_COMPLETION_PROMPT_READY、CHAT_COMPLETION_SETTINGS_READY、GENERATE_AFTER_DATA，并按深度插入 injectPrompts 的内容。改写后的消息就是实际发出的请求。5 秒内没有回应时按原样发送并提示。 |
| 允许脚本直接写入 | 聊天变量、消息变量、setChatMessages / createChatMessages / deleteChatMessages（含候选）、世界书、预设、正则、当前角色卡、人设、聊天和全局世界书、导入写入直接生效，不再逐条确认。未打开时，这些写入会在面板里弹出「确认写入」，110 秒内未确认则失效。开场白正文不能改。**替换脚本库（replaceScriptTrees）始终要逐次确认**，因为脚本能借此给自己装上新脚本。确认面板列出将要保存的每个脚本（文件夹已展开）、按钮、数据键和完整代码；内容太长放不下时直接拒绝，不会只给你看一部分。 |
| 允许脚本注册的工具被调用 | registerFunctionTool 注册的工具可在脚本发起的生成中被模型调用。调用走文本协议 `<tool_call name="工具名">{参数}</tool_call>`，最多 5 轮。主线续写不经过工具。 |
| 离开书房时保持常驻助手运行 | 切到其他页面时常驻助手不关闭，面板隐藏。整个 CodexHost 页面关闭后脚本仍会停止。 |
| 仿照原版酒馆的页面结构 | 在脚本页面里放一份隐藏的 #sheld #chat .mes[mesid] .mes_text、#send_textarea、#extensions_settings，内容随快照刷新。改动它不影响阅读器。 |
| 允许从下列网址加载模块和资源 | 列出的 https 主机（可写 *.example.com，最多 32 个）加入脚本沙箱的 CSP。脚本顶层的 `import x from 'https://…'` 会改写为动态 import。宿主页面本身的安全策略仍可能拦截。 |

不需要开关的部分：全局、角色、脚本和扩展变量会自动保存到书房数据并在重载后读回；eventEmit 会广播给楼层面板和常驻助手；initializeGlobal 公布的全局对象可在其他面板用 waitGlobalInitialized 拿到，跨面板调用会变成异步。

## 能力边界

| 能力 | 当前行为 |
| --- | --- |
| 执行环境 | 全局、预设、卡片的启用脚本按顺序启动，共享当前阅读器的一处沙箱。相同 ID 自动加后缀。主页面与右侧栏分别挂载时各有自己的实例。 |
| 楼层面板 | 保留独立隔离环境和旧 TavernBridge。新后端下不会在每一楼重跑助手库。楼层的 CSP 和页面结构在楼层重建时才跟随开关变化。 |
| 消息 | getChatMessages 支持范围、负数、角色筛选、开场白候选和当前已载入的消息。用户行动和角色回复分开编号。rotateChatMessages 只能整体移动完整楼层。同步读取 include_swipes 时，swipes_partial 为 true，swipe_id 是真实序号，未载入的候选用 null 占位。原样写回会保留原稿和状态。修改正文请传 message，切换候选请传 swipe_id，整体替换请显式提供完整的 swipes 字符串数组。 |
| 事件 | 支持监听、单次监听、排序、移除、脚本按钮、状态变化、生成起止及消息增删改和切换候选通知。事件来自阅读器观察到的快照差异，快速完成的任务可能没有中间状态。无流式 token 事件。 |
| 变量与 MVU | 全局、角色、脚本、扩展变量自动持久化；聊天、消息和预设变量在直接写入或确认后保存。Host 聊天变量以字符串持久化，复杂值转成 JSON 文本，读回时还原。Mvu.parseMessage 复用项目的 MVU 解析器。 |
| 世界书与预设 | 读取当前绑定资源；写入支持替换、新建、删除、增删条目、改绑和旧版 Lorebook 接口，以及预设替换、新建、删除、改名和载入。 |
| 聊天与全局世界书 | 聊天世界书是本周目绑定的一本资料库世界书，getOrCreateChatWorldbook 会复用已有书，缺少时才新建并绑定。createWorldbookEntries 在后端追加。未获读取授权且没有本地快照时只返回 new_entries，worldbook 为 null，无法据此整本改写。全局世界书对所有故事生效，在「本故事」的世界书列表里标成「全局」，可随时点「取消全局」。getLorebookSettings 只有全局世界书、递归和整词匹配是真实设置，其余字段为固定默认值。 |
| 正则、角色、人设 | replaceTavernRegexes 按全局 / 预设 / 角色卡整类替换。角色接口只能改当前角色卡（名称、描述、开场白、性格、场景、示例、系统提示、后置指令、正则、脚本、变量、主世界书）；createCharacter / importRawCharacter 会新建一个故事，卡里自带的助手脚本不会一起导入；deleteCharacter 会拒绝，因为这里一个角色对应多个周目。人设可新建、改写、删除（当前默认人设不能删）。脚本只读得到本故事所用人设的说明，其他人设只有名字和编号。头像路径接口返回 null。 |
| 脚本树与导入 | getScriptTrees 读全局、预设、角色卡脚本；保存时文件夹会展开成平铺列表。importRawPreset / Worldbook / TavernRegex / Chat 走书房原有的导入解析，聊天记录导入为新周目。脚本导入的预设不带它自带的助手脚本；需要这些脚本时请在书房里手动导入。 |
| 宏、变量结构、显示 | registerMacroLike 在内置宏之后替换。registerVariableSchema 用 zod 结构检查写入对应作用域的变量，不符时报错。formatAsDisplayedMessage 应用显示正则和简单的粗体、斜体、换行，不是完整的 Markdown 渲染。retrieveDisplayedMessage 在打开页面结构时取对应楼层节点，否则返回一个只含文本的游离节点。refreshOneMessage 重绘阅读器，reloadIframe 只对常驻助手有效。 |
| 音频与 EJS | 背景音乐和音效在脚本页面里播放，链接要是 data:、blob: 或已允许的联网主机。浏览器可能拦截没有点击过的自动播放。EjsTemplate.evaltemplate 在后端的 EJS 沙箱里按当前状态渲染，额外上下文会作为变量交给 getvar()。它读取当前状态，所以要先「允许读取当前资源」。 |
| generateRaw | ordered_prompts 支持 chat_history、user_input、角色描述、性格、场景、示例对话、人设和自定义条目；world_info 类内置项跳过。没有 user_input 的 generate 以「（继续）」作为输入。 |
| 已知限制 | 打开「允许脚本发起生成」后，脚本给出的提示会交给本故事的后台执行方（导演代理或外部 API），导演代理按它平时的权限执行，所以只对信任的脚本打开。 |
| 仍不支持 | 主线续写的工具调用、流式输出、操作扩展（安装、更新、卸载）、读写酒馆文件、跨周目读取聊天记录（getChatHistoryBrief / Detail）、getScriptWorldbookName、原版酒馆的真实 DOM 与设置面板。getModelList 从脚本页面直接请求，只有允许了该主机才能用；getProxyPresetNames 返回空列表。 |

## 传输与排查

旧阅读器仍可使用 256 KiB 内联清单。新阅读器根据启用脚本摘要请求 helper.chunk，每片至多 192 KiB 原始字节，校验周目版本、偏移和资源摘要一致性，拼接完成后再解码。面板接收的总包上限为 16 MiB。旧数据导入限制仍独立生效，例如卡片内嵌脚本源码合计上限 256 KiB。预设和卡片的限制不同。

同步查询在子沙箱内完成。交互通过原来的双层隔离框架传递，外层核对窗口来源，阅读器核对令牌、周目、操作及版本。脚本拿不到后端方法、密钥或导演会话。大于 64 KiB 的修改建议会被拒绝。

## 静态核对

可对本地 JS-Slash-Runner 的公开类型目录和任意数量的导入 JSON 做只读扫描。

```sh
node scripts/audit-host-helpers.mjs /path/to/JS-Slash-Runner/@types preset.json card.json
```

扫描只输出汇总。references 按包含对应标识符的脚本数统计，possible 包含字符串等低置信度命中。重名局部函数可能被计入，动态拼接的调用可能遗漏。missing 是引用中未列在[接口清单](codexhost-helper-api.json)的名字。工具不运行导入的脚本。

以类型版本 123caa0 的 function 和 iframe 目录为基准，去重后有 165 个 declare function 名称。兼容层清单现有 155 个名称（0.10.0 前为 101 个），对照 JS-Slash-Runner 95e7051 还缺 14 个，都在上表「仍不支持」里。另提供 EjsTemplate、default_preset、builtin_prompt_default_order 等全局对象。计数不代表行为完全一致。清单由 tests/codexhost-helper-runtime.test.ts 与实际运行时核对。生成相关接口在开关关闭时会报错，但仍计入清单。同步时还应检查 tests/codexhost.test.ts 的分片、授权开关、版本冲突和变量写回测试。
