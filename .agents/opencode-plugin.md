# OpenCode V2 插件开发经验（opencode-feishu-remote）

用户有时候喜欢开多个独立的AI进程去修改当前代码。所以有时候你发现代码变动了是正常的，因为还有其他的AI或者人类在干活。通常来讲，这个调度是比较得当的。很少会遇见两个智能体在修改同一块儿的代码的情况。

## 加载与热重载

- 服务端插件运行在 OpenCode server 进程内（Bun）。插件包可以直接导出 `.ts`，不需要构建步骤。
- 插件里的 `console.log` 不会出现在 `~/.local/share/opencode/log/opencode.log`。需要自己写文件；本项目写 `~/.local/share/opencode/log/opencode-feishu-remote.log`。
- 修改插件源码后，OpenCode 会重新 import 入口，但**间接依赖仍然命中 Bun 的模块缓存**。开发期必须执行 `opencode service restart` 才能生效；只靠文件监听热重载会继续跑旧代码。
- 插件在**每个 location（项目目录）各加载一次**。RPC 注册是 location 作用域的：只在某个 ctx 注册时，其他目录的 TUI 会报 `rpc.unavailable`。必须在每个 attach 的 ctx 上分别注册 RPC 与工具。无 location 参数的服务端查询（例如 `command.list`）要显式传 `{ location: { directory } }`，否则拿到的是 owner ctx 目录的结果。
- `ctx.rpc.register` 在插件重载时可能因旧注册未释放而失败，注册逻辑应带一次延迟重试。
- 插件热重载时 `globalThis` 单例会跨重载存活。用 `globalThis` 做单例时，`attach(ctx)` 必须在同一目录的 ctx 变化时重新初始化连接、RPC 和工具注册，不能只在第一次初始化。
- 卸载时删除单例要判断 `registry().hub === this`，否则旧实例的延迟清理会删掉新实例。

## 服务端生命周期与 location 淘汰

- server 进程（`opencode serve --service`）**不会因为闲置退出**，PID 可以连续存活数小时；看到「飞书没反应」不要先怀疑进程没了，直接看插件日志有没有 `插件已卸载`。
- V2 会按 location 淘汰服务：`config.experimental.location_idle_timeout`，默认 60 分钟，无 session 活动的 location 会被 `location services evicted` 卸载，running session 与后台任务保活；设为 `false` 表示永不卸载。同理，任何 location 收到事件都会刷新计时（`touchedAt`）。
- 插件挂在 location 服务里，Hub 的 `dispose()` 只在最后一个 location 订阅结束时才执行；因此最后一个 location 被淘汰时 `client.stop()` 会关掉飞书长连接，之后飞书侧无法自唤醒（收到消息的是长连接，连接没了就没人处理），必须靠本机再次打开 TUI/CLI 触发 location 引导。排查时对齐三条日志：`location services evicted`（opencode.log）→ `插件已卸载，飞书连接已关闭`（插件日志）→ 新的 `开始加载`。
- 飞书 WS 自己掉线是可自愈的（`onReconnected` 打 `飞书长连接已恢复`），只有插件被 dispose 才是终态。

## RPC

- `Rpc.define` 的 output 与 event 会走 JSON Schema 校验。对象里带值为 `undefined` 的键会被判成类型错误，例如 `Expected string at ["focusSessionID"]`。构造返回值时省略 undefined 键。
- 服务端用 `ctx.rpc.register`，TUI 用 `context.client.rpc(Contract)`。TUI 与 server 是两个进程，不能共享内存。
- TUI 调用 RPC 失败时要容忍：服务端插件可能还没加载。

## 飞书开放平台

- `open_id` 按应用隔离。拿另一个应用解析出的 open_id 发消息会报 `99992361 open_id cross app`。用 `email` 发送，或先用 `contact.v3.user.batchGetId` 解析本应用的 open_id。
- 事件订阅与卡片回调是两套配置，都在开发者后台「事件与回调」里，并且都要选择「使用长连接」。只配事件不配回调时，点击按钮会提示「目标回调服务当前未在线」。
- 长连接是集群随机投递：同一应用多个客户端时，每条推送只会随机发给一个客户端。一个应用只保留一个客户端。
- 卡片 2.0：按钮用 `behaviors: [{ type: "callback", value }]`，没有 1.0 的 `action` 容器。折叠面板是 `collapsible_panel`，`expanded` 控制展开；流式内容可以放在面板内。
- 卡片限制：约 200 个元素、JSON 约 28KB、单元素约 3 万字符。
- 卡片更新用 `im.v1.message.patch`。卡片回调必须 3 秒内返回，返回 `{ toast: {...} }`，后续更新异步做。
- `im.v1.image.create` / `im.v1.file.create` 返回 `{ image_key }` / `{ file_key }`，不是 `{ code, data }` 结构。
- 下载消息资源用 `im.v1.messageResource.get`，返回对象带 `writeFile(path)`。

## 会话状态与版本

- 事件时间戳与 token：`session.step.started` 的 `started` 是服务端请求发出时间（epoch ms）；`session.step.first-token` 标记首字、`session.step.streamed` 标记响应体结束、`session.step.ended` 可能晚于工具结算，所以生成耗时要取 `first-token → streamed`，不能用 `ended`。
- `session.step.ended` / `step.failed` 的 `tokens`：`input` 是非缓存输入，`output` 是可见输出（不含 `reasoning`），`reasoning` 单独字段，`cache.read/write` 是缓存读写；真实总用量是这五项之和。因此生成速率用 `output + reasoning`，输入与缓存不能计入分子。历史数据可在 `~/.local/share/opencode/opencode.db` 的 `session_message.data.tokens` 核对。
- 卡片里的「上下文 已用/上限」与 TUI 的 `contextUsage` 同口径：已用取最近一次 step 的五项 token 之和（input + output + reasoning + cache.read + cache.write），不跨步骤累加；上限来自 `ctx.model.list({ location })` 中同 `providerID`/`id` 的 `limit.context`，按 location + 模型缓存请求结果。不要退化成只算 prompt（input + cache），那会和 TUI 显示不一致。展示时一律用原始 token 数并按千位加逗号（`212,231/1,048,576`），不要做 k/M 换算；`formatContextSize` 是唯一出口，`formatTokens` 只用于普通 token 统计。
- `session.execution.started` 每轮触发一次；一轮对话一张过程卡。上一轮已封口时必须新建卡片，不能复用旧消息：飞书里 patch 的消息停留在原位置，复用会让新一轮的卡片留在上一轮的位置，用户在聊天底部看不到动态卡片（表现为“只有结果卡”）。
- OpenCode 版本从 `ctx.app.version` 读取；插件自身版本单一真相源是 `package.json` 的 `version`，`src/version.ts` 直接读取它导出 `VERSION`，不要在别处硬编码版本号。
- 状态文件新增按 `appId` 隔离的缓存字段时，旧状态缺少归属字段（如 `receiverAppId`）必须按 `appId` 变化迁移并清掉旧缓存，不能只补写归属字段保留旧值。
- `session.execution.succeeded` 只表示本轮模型工作结束，父会话可能仍有后台子任务在运行（`experimental.job.updated` 的 `info.kind === "subagent"` 且 `status === "running"`）。此时不能按完成封口或发结果卡，应保留过程卡与反应，等父会话被唤醒后的新 `execution.started` 继续同一张卡；插件中途加载错过 job 事件时可用 `session.list({ parentID })` 中子会话的 `time.busy > idle` 兜底。默认不展示该等待态，开启 `notifications.subagentRunning` 才在过程卡显示「⚪ 子任务运行中」并保留暂停文案。
- `Session.Info.time` 暴露 `busy`（本轮开始）、`idle`（最近一轮结束）、`viewed`（用户最后查看），配合 `outcome`（`succeeded`/`failed`/`interrupted`）可以复刻 TUI 的「已完成未读」圆点，不需要插件自己记录已读状态。
- `session.list` 不传 `directory` 时按全局会话读取（`listWorkspaces` 依赖这一点发现工作区）；统计活跃情况时用 `parentID: null` 排除子会话。
- `/sessions all` 走 `fetchSessionPage(page, true)`：不传 `directory`，翻页状态用 `directory === undefined` 区分“全部项目”。新增会话列表入口时不要丢掉这个参数，否则会把全局列表悄悄缩回当前工作区。
- 工作区列表不是字母序，而是按各目录最近会话 `time.updated` 最大值倒序，没有会话或时间相同的按路径字典序兜底；`workspaceCache` 必须连同每个目录的活跃时间一起缓存，否则缓存命中时顺序会退回字母序。
- 切换焦点或工作区后由 `applyFocus()` 统一补发状态卡，必须 `void` 异步发送：卡片回调要 3 秒内应答，而活跃统计会翻很多页。回执与 `/status` 必须用同一张卡（含活跃统计），不要再加「轻量版」分支；`statusCard` 的 `activity: undefined` 表示读取失败。`ACTION.focus` / `ACTION.newSession` 不再各自调 `sendStatus`，否则会重复发卡。

## 权限请求

- V2 `permission.asked` 的 `data.action`/`data.resources` 就是被批准的对象：`shell` 是命令字符串，`read`/`edit`/`external_directory` 是路径或路径通配符。`data.metadata` 带工具细节：`edit`/`write` 的 `files[].patch`（diff）、MCP 的 `input`、`glob`/`grep` 的 `root`/`path`/`include` 等。
- `resources` 为 `*` 时（典型是 MCP 工具）卡片必须回退展示 `metadata.input`，否则用户不知道要批准什么。
- 权限卡要同时给出动作、路径/命令、改动内容与其余元数据；只显示动作和 `resources` 在通配符场景下无法让用户判断。
- 权限结算不能退回只显示「已允许一次」的简单卡：用 `PermissionView` 重绘灰卡，保留动作、路径、命令、diff 与工具输入，只移除允许/拒绝/取消按钮，方便用户回看刚才批准了什么。
- `permission.asked` 的 `resources` 为通配符 `*` 时，事件本身没有可读范围，但可带 `source: { type: "tool", messageID, id }` 指向触发它的工具调用：优先用 `ProgressCard.toolCall(id)` 取过程卡已记录的输入（与 TUI 同源、先于持久化），没有时再用 `ctx.session.context()` 按 `messageID` + 工具调用 `id` 查 assistant 消息里的 `tool` part；卡片还原成「AI 尝试执行的指令」（`command`/`cmd` 用 shell 代码块，其余用 JSON 代码块），并把资源行改为「权限范围：`*`（通配符…）」而不是把 `*` 当命令展示；来源解析结果必须存进 `PermissionView.toolCall`，结算灰卡也要保留。

## 提问与表单

- 提问工具生成的字段固定是 `string`（带 `options` + `custom: true`）或 `multiselect`，并且**不设置 `required`**；`string` 的 `options` 就是单选。服务端按字段类型严格校验：`string` 只接受单个字符串，`multiselect` 只接受字符串数组。把单选的选择累积成数组提交会报 `Expected string for form field: qN`，卡片回调整体失败。
- 选项点击只写 `FormView.selections`，提交时才按字段类型合并：`multiselect` → 数组，其余 → 最后一个选中的值。单选再次点击同一项要保持选中，不能切换成空。
- 多选的自定义输入（文本消息）只能并入 `selections`，不能写进 `answers` 当标量，否则同样会以错误的类型提交。
- `custom: true` 表示字段除了选项还接受自由文本；卡片必须在选项按钮之外再给一个输入按钮，否则多字段提问里用户无法输入选项以外的答案。
- 提问字段不设置 `required`，不能用“必填项已齐”判断答完，也不要调用自动提交。选项点击与文本输入只更新选择/答案，必须由底部唯一的「提交回答」统一提交；multiselect 不要再加每个字段自己的「确认本项」按钮。
- 结算卡片必须由**提交方自己**完成：`submitForm` 在 `form.reply` 之后立刻删除 `formViews`/`interactions`，而 `form.replied` 事件通常晚于删除到达，`onFormSettled` 拿不到 messageID，原卡片就会永远停在全按钮可点击的状态。现在 `submitForm` 先取 messageID 再删登记，然后调 `finishFormCard` 本地结算；事件到达时只是 no-op。
- 结算 patch 必须 `setTimeout(0)` 延后：提交与取消都发生在卡片回调内，同步 patch 会返回成功但被飞书回滚（表现为卡片纹丝不动、按钮仍可点，日志里没有失败）。`finishFormCard` 是唯一的结算出口，已统一延后一个宏任务。
- 已结算卡片复用 `questionCard(view, label)`：灰底、状态 `⚪ <label>`、所有回答类按钮 `disabled`（带 `disabled_tips`），保留题目与答案；会话切换按钮属于导航，保持可点。
- 展示答案时用选项 label 而不是 value（value 可能只是 `cn` 之类的内部值）。

## 交互卡片与分页

- 卡片按钮回调的 `context.open_message_id` 就是卡片消息 ID，可用 `im.v1.message.patch` 原地刷新。比在回调响应里返回 `card` 更稳，后者在 WS `EventDispatcher` 下容易踩响应格式问题。
- `session.list` 返回 `{ data, cursor: { previous, next } }`。翻页时把 `cursor.next` / `cursor.previous` 原样传回，不要自己按 offset 切片；翻页状态按卡片消息 ID 缓存在 hub 内即可。
- `session.list` 的游标不是“相邻页存在”的标记：任何非空页都会同时返回 `previous` 和 `next`（首页也有 `previous`，末页也有 `next`），用界外游标再查会得到空页且无游标。判断能否翻页必须用总数/页码，不能只看 `Boolean(cursor.next)`，否则首页会出现“上一页”、点进去变成空页。
- 需要总数时只能自己按游标分批统计：用 `limit: 500` 翻到“返回条数 < 500 或没有 next”为止；`experimental.session.stats().sessions` 是时间范围/项目维度，不等于当前工作区的根会话数。
- 目录浏览（`/ls`）只改插件内的候选路径，确认阶段才切换工作区并新建/打开会话；不要再回到“浏览即建会话”的旧语义。
- 目录浏览器只列非隐藏子目录，父目录用 `dirname`；在本盘根目录时不要给出上一级。
- 列出工作区/会话的卡片统一用 `schema.ts` 的 `listRow(按钮, 内容)`（`column_set`：左列 `auto` 放按钮、右列 `weighted` 放内容），按钮文案固定「切换到」。不要写回「一行 markdown + 下一行按钮」，那会让用户分不清按钮对应哪一条；列表区与底部分页/操作区之间用一条 `hr` 分隔。
- 会话卡的标题与底部归属统一走 `schema.ts`：标题是 `<范围图标><状态图标> · <会话标题>[ · 1/N]`，底部是三行灰色小字 `<范围> · <状态图标> <状态文案>[ · 执行过程]` / `📋 会话：<标题>` / `📂 工作区：<路径>`（路径行内代码）。状态单一真相源是 `SESSION_STATUS`，同时传给 `sessionCardTitle({ isFocus, status, sessionTitle })` 与 `sessionFooter({ sessionTitle, directory, isFocus, status })`；范围图标 `🎯`/`💬` 由 `sessionScopeIcon()` 统一生成，过程卡底部多 `· 执行过程`，标题中的过程完成态用 `⭕`、结果卡用 `🟢`。漏传 `status`/`isFocus` 会让标题与底部自相矛盾。Card 2.0 不支持 `note` 组件，且代码块纵向留白明显更大，不要退回代码块。所有会话级卡片（过程、结果及每个分片、权限请求与结算、提问、错误、取消、计划、用户输入、历史、重试）都必须带这行归属；分片结果每张都要带，不能只给最后一张。
- 列表卡片上的「新建会话」会换焦点，建完必须重读首页并用同一张卡片 patch（`Hub.reloadSessionsCard`），否则旧卡片的「✅ 已选择」会残留在上一个会话上。

## 模型列表

- `/model` 与 `/models` 是同一条内置指令（`BUILTIN_COMMANDS` 里的别名）：不带参数发送 `modelsCard`，带参数先由 `Hub.switchModel` 解析再切换焦点会话。
- 最近使用顺序只读 TUI 的 `~/.local/state/opencode/model.json` 的 `recent`（字段 `modelID` 对应 `ModelInfo.id`），路径统一走 `paths.modelPreferencePath()`；插件不写该文件，避免与 TUI 的 Flock + 原子写入互相覆盖。
- 模型 ID 可能含 `/`（如 OpenRouter），不能再按第一个斜杠拆分。解析统一走 `models.ts` 的 `resolveModelRef`；卡片按钮直接传 `providerID` 与 `id`，不走名称解析。
- 模型卡片的翻页状态存在 `modelPages`；`updateCard` 降级为新消息时必须用返回的消息 ID 重新绑定，与会话列表的 `sessionPages` 同款。

## 本项目约定

- 斜杠指令解析统一走 `bridge/commands.ts` 的 `parseCommand` / `resolveCommandName`：先精确匹配，再在内置指令（含别名组）与 OpenCode 指令的并集里做唯一前缀匹配；歧义时只列候选、不执行。`hub.processMessage` 的门禁必须用解析后的规范名，不能用原始输入。
- 子指令（取值枚举）与指令名同一套规则：`resolveToken` 先精确再唯一前缀，`groupTokens` 把同一取值的多种写法（`/push` 的 focus/焦点/only）聚成一组，不会互相判成歧义。新增枚举参数必须走 `resolveToken` + 别名表，不要写 `ALIASES[token]` 精确查表。纯路径/ID 类参数（`/cd`、`/workspace <路径>`、`/agent`、`/model`、`/oc`）不做前缀匹配。
- 指令结果（卡片与文本）统一用 `bridge/format.ts` 的 `CommandEcho` 回显实际执行的指令；新增指令结果出口必须把 `command` 透传到对应卡片构造器，不要另起一套回显格式。
- `/remove`（别名 `/rm`）只处理焦点会话：`Hub.removeFocusSession()` 用 `ctx.session.remove` 删除，成功后走 `forgetSession()` 清理缓存并把 `focusSessionID` 置空。主动删除前把会话记进 `selfRemovedSessions`，`session.deleted` 事件命中时只做幂等清理、不再发「焦点已丢失」卡片，避免一次操作收到两条消息。删除/归档后必须调 `forgetSessionFromLists()` 重读包含该会话的列表卡片，让这一行消失、勾选清零；清空焦点要在刷新之前完成。

- 配置：`~/.config/opencode/opencode-feishu-remote.json`；状态：`~/.config/opencode/opencode-feishu-remote-state.json`，只有 server 进程写。
- 凭据：`~/.config/opencode/opencode-feishu-remote-secrets.json`（`appId`、`appSecret`、`receiverId`、`receiverType`、`logLevel`），由 `OPENCODE_FEISHU_REMOTE_SECRETS` 覆盖路径；文件字段优先于插件 options，后者只作迁移兜底。凭据路径不得并入行为/状态文件。
- 事件按 `event.id` 去重；每个会话每轮一张过程卡，按 `progress.intervalMs` 节流 patch。
- 400ms ticker 由 `syncTicker()` 统一启停：只在 `state.enabled && client` 时运行；`enable` / `disable` / `toggle` / `initialize(reload)` / `dispose` 都必须经过这个出口。关闭后 ticker 不再唤醒，`disable()` 需显式调用一次 `pruneCaches()` 补上最后一次清理。
- 镜像**不按工作区过滤**（用户明确决定）：`inScope` 在 `root` 下只看 `!info.parentID`，`focus` 只看焦点，`all` 全收。工作区只决定新建会话与 `/sessions` 列表范围；不要重新加回 workspace 比较，否则其他项目的本地操作会静默消失。
- 飞书与本地 TUI 是平级客户端，焦点只在飞书侧维护。
- 模型可见面只有 `send_feishu` 工具：注册必须跟随 `state.enabled && client` 门禁，`enable()` / `disable()` / attach 后统一用 `reloadTools()` 刷新所有 location。工具名不带 namespace，原生名与 Code Mode 目录里的 `tools.<name>` 都由工具名直接决定，改名会同时影响两处。
- 测试：`bun test`；类型检查：`bun run typecheck`。
- 涉及状态、配置、日志文件的测试必须用 `OPENCODE_FEISHU_REMOTE_STATE` / `_CONFIG` / `_LOG` 指向 `.temp/` 下的临时路径，避免读写用户真实配置；Hub 的纯逻辑测试用 `(hub as any).state` 与 `(hub as any).locations.register(fakeCtx)` 注入假上下文，不启动长连接。fake ctx 见 `test/support/fake-context.ts`。
- 联调探针：`scripts/probe-send.ts`、`scripts/probe-listen.ts`，凭据读 `.temp/feishu-credentials.json`（已 gitignore）。
- `probe-listen.ts` 会占用同一应用的长连接，并自动回复“收到：…”。它会抢走事件与卡片回调，且关闭插件后仍会响应；联调结束必须停掉该进程，否则现场看起来像“开关没生效”。

## 多 location 与交互状态

- Hub 不再保存单一 `ctx`。`LocationRouter` 按目录登记每个 attach 的 ctx；会话级调用先查会话目录，再取对应 ctx。多 location 下目录未知必须报错，不能回落到主 ctx（权限回复会发错服务端）。
- 事件自带的 `event.location.directory` 是最早、最可靠的归属证据，`dispatch()` 一开始就记录；列表结果与 `session.get` 返回也要补记。
- `session.get` 可能返回 `undefined`（会话不存在），不能假设一定有 `location`。用 `lookupSession()` 区分 missing/error：只有 missing 清焦点，超时不清。
- 测试 Hub 的 `attach` 时，默认状态是 `enabled: true`，会真的调用 `client.start()`。务必先写一份 `enabled: false` 的临时状态文件，或在 attach 前改 state。
- 待处理交互在 `InteractionStore`：权限按 requestID、提问按 formID、输入按 sessionID。门禁只读这个注册表；输入模式每个会话一个，10 分钟 TTL，指令会先退出输入模式。
- 权限与提问必须**先登记再发送**：飞书消息可能在 `sendCard` 返回前就到达用户手里，晚登记会让首次点击落到「该请求已失效」或卡片不刷新，直到后续补登记才恢复。卡片回调自带 `context.open_message_id`（`action.messageID`），刷新、提交与权限结算都要优先用它，不能只依赖登记里的 messageID。
- 卡片预算统一在 `buildCard` 内做（元素数 190、JSON 27KB、单元素 29k 字符），超限时替换中段元素并留下提示；新卡片不要绕过 `buildCard`。
- 飞书卡片 Markdown 的代码围栏必须位于行首，围栏前有空格会整段不显示。列表项内缩进的代码块由 `cards/card-markdown.ts` 的 `normalizeCardMarkdown()` 统一去缩进（`sanitizeCard` 在图片清洗前调用）；普通四空格缩进代码块不能误改。所有正文分片/截断统一走 `splitCardMarkdown()`，超长代码块要闭合后重开围栏，禁止再按字符硬切 Markdown。
- `Sender` 是 per-lane 串行 + 全局槽位限速。过程卡用 `session:<id>` lane；文本/卡片发送要带 `uuid`，媒体发送没有幂等键所以 `retry: false`。

## 多步卡片流程

- 任何“浏览/选择”类交互都不得有副作用：目录选择把卡片消息 ID、阶段与候选路径放在 `PickerStore` 里，只有用户二次确认后才 `createSession()` / `setFocus()`。浏览一次建一个空会话是已踩过的坑。
- 选择期间必须门禁一切其他输入（普通文本、附件、其他卡片按钮、指令），只放行选择卡自己的动作与 `/cancel`；没有 TTL 会导致永久锁死，选择器 10 分钟无操作自动退出。
- `updateCard()` 返回的是“之后还能继续更新的消息 ID”：patch 失败会降级为新发卡片，返回新 ID。多步流程必须把新 ID 写回自己的状态，否则后续按钮全部被当成过期卡片。
- 卡片驱动的流程要校验消息归属（`PickerStore.accept(messageID)`），旧卡片上的按钮不能作用于新的选择。
- 卡片回调在 Hub 入口统一记录 `logInfo("卡片操作 …")`；用户报“点了没反应”时先看日志里有没有这次回调，再判断是回调没到还是业务分支返回了错误。
- 卡片回调必须 **3 秒内应答**：目录选择里的历史统计（可能翻多页）与新建会话都可能超时，`bridge/actions.ts` 先返回 toast，选择动作在应答之后异步执行，失败用文本告知；打开工作区/会话要加 in-flight 锁挡住连续点击，否则会创建两个会话。
- 改卡动作必须等回调应答之后：飞书要求 patch 发生在回调响应之后，提前或并行调用会返回成功但卡片随即复原（用户看到 toast 成功、卡片纹丝不动，日志里也没有 patch 失败）。`bridge/actions.ts` 的 `afterRespond`（普通动作）与 `deferTarget`（换目录/换会话/换焦点）把改卡推到下一个宏任务，此时 WS 应答帧已写出；新增按钮只要会 patch 当前卡片，就得把改卡那一步交给这两个 helper，不能在 switch 里直接 `await`。
- 门禁必须覆盖卡片路径：会换焦点、换工作区、新建会话的卡片按钮（`ACTION.focus` / `newSession` / `workspace`）与文本、指令一样受待处理交互限制，否则焦点会被悄悄换走。
- 工作区/会话类失败只有一个出口 `Hub.reportTargetFailure()`：指令的 catch、卡片回调的 catch、选择器动作失败、焦点丢失事件都调它，统一发「⚠️ 需要重新选择」卡片。恢复按钮（`recover*`）在任何门禁下都放行，避免失败后无路可走。
- 取消或超时收尾卡片展示的「工作区」必须是 `this.currentWorkspace()`（真实工作区），不能用 `PickerStore` 里的候选 `directory`；候选目录只用于日志和浏览过程。
- 选择类卡片不要叠加消息：从工作区列表点「切换到」时，直接把列表卡片原地 patch 成确认卡片；确认成功后把同一张卡片冻结为工作区列表（当前项「✅ 已选择」、其余按钮 `disabled`、末尾补一行结果说明）。切换结果只靠状态卡回执（与 `/status` 同款），不要再发「工作区已就绪」之类的重复卡片。飞书按钮 `type` 没有绿色；工作区、会话、模型列表里的当前项统一用 `default` + `disabled` 置灰，不要再用 `primary_filled` 之类的强调按钮（已从 `ButtonType` 移除）。

- 模型 API 的 429 等可重试错误通常只会触发 `session.retry.scheduled`（`error.status/message/response.body`、`attempt`、`at`、`retryAfterMs`），不会进 `session.execution.failed`；必须在收到该事件时同步登记重试状态与过程卡提示，再异步查会话信息发提醒，恢复事件先到时按 `outcome` 直接发「已恢复」，避免竞态把提醒卡卡在「重试中」。`session.step.failed` 也要把 `error` 写进过程卡。每轮执行只推送首次重试（受 `notifications.error` 控制），后续重试只更新过程卡；恢复/失败/取消都原地 patch 提醒卡，子会话继续按 `mirror.sessions` 过滤。

## 入站补推、时间门限与幂等

- 飞书长连接事件为至少一次投递，失败重推间隔 15 秒 / 5 分钟 / 1 小时 / 6 小时（总窗口约 7.1 小时），部分事件有序；插件关闭、服务停机或断连期间的消息会在恢复后补推，甚至延迟数小时。
- 每次真正开始新的监听会话时同步一次飞书服务器时间（`src/feishu/time.ts` 读 HTTP `Date` 头，秒级精度，保守取下界）作为内存门限 `Hub.inboundSince`；不写磁盘，重启/重载/重新开启自动刷新，`onReconnected` 不刷新（短暂重连期间的消息仍按新事件处理）。`FeishuClient.start(prepare)` 在建立 WS 前执行准备，并发 `start` 共享同一 promise，`stop` 递增 generation 取消未完成启动。
- 入站门禁：`Hub.handleIncoming` 检查 `message.create_time`（毫秒，归一走 `toEpochMs`），`Hub.handleCardAction` 检查 SDK 合并到回调数据顶层的 `create_time`（单位经 `toEpochMs` 归一，需真实回调验证字段存在）；早于门限或缺失有效时间的事件静默丢弃且不产生任何副作用（不加表情、不回话、不改状态），旧消息仍正常 ACK 避免重推放大。
- 同一次监听会话内按 `message_id` 做内存去重（`MessageDedupe`，TTL 8 小时覆盖重试窗口、上限 10k，`prepareListening` 时清空）；不要在入口前记录，必须在门限与身份校验通过后、产生副作用前标记。不要按卡片回调的 `open_message_id` 去重（同一张卡的每次点击共享它）。
- 门限依赖 `baseUrl` 访问飞书 API；同步失败时回退本机开启时间并打告警日志。

## 推送范围与历史

- 推送范围覆盖放 `state.mirrorSessions`，由 `Hub.getConfig()` 合并进 `mirror.sessions`；`/push` 只改状态文件，不改用户行为配置，`auto` 清覆盖。`focus` 范围要在 `withProgress()` / `ensureProgress()` 入口同步门禁，不能只靠 `resolveProgress()` 事后抑制，否则非焦点会话仍会建立过程卡状态。
- 切到 `focus` 时统一清掉非焦点进度、`formViews`、`permissionViews` 与 `InteractionStore` 的非焦点条目；切换焦点只清旧进度的补丁能力，不要顺手删待处理交互，否则切回该会话后服务端仍等待权限而飞书已无法回答。重新放开只按新事件建卡，不回放历史。
- 会话历史只能用 `ctx.session.context({ sessionID })`（返回 `SessionMessageInfo[]`）；助手可见文本在 `content[].type === "text"`，`reasoning` 与 `tool` 不进摘要。一轮从 `type === "user"` 开始，后续多条助手消息归并到同一轮。分页由 `paginateHistory()` 按 `result.maxChars` 装箱，页码由卡片构造器补，不要直接把整段历史塞进一张卡。

## 入站附件

- 飞书 `post`（富文本）里的图片与文件藏在各区块的 `image_key` / `file_key`，不在顶层 `content`；必须遍历收集，否则模型只收到占位符文字（用户报过“图片没送给模型”）。`media` 项的 `image_key` 是封面，资源本身是 `file_key`。
- `PromptInput.FileAttachment` 的 `file:` URI 由 OpenCode 服务端读取：png/jpeg/gif/webp 会变成图片输入，文本文件会被内联，超过 20MB 直接拒绝。插件只把图片放进 `files`，其他附件在正文写绝对路径占位符，让模型按需 `read`，避免大文件撑爆上下文。
- 正文占位符只由 `attachmentPromptText()` 生成（单一出口）：图片是 `[IMAGE n]`（与 TUI 一致，序号对齐 `files` 顺序），只有非图片附件才写路径 + “请使用读取工具”。已原生送达的图片再要求 `read` 会让同一张图重复计费视觉 token，且与“已作为图片附件发送”自相矛盾。
- 占位符必须落在附件原来的位置：`parsePost()` 在同一次遍历里同时产出正文与附件，并在原位留 `[图片]`/`[附件]` 标记，`attachmentPromptText()` 再就地替换。分成两次遍历会因 `media`（`image_key` 是封面、`file_key` 才是资源）导致标记与资源错位；把标记统一追加到末尾又会让图片丢掉位置（用户报过）。
- 图片格式必须按字节判断，不能信扩展名；只有 png/jpeg/gif/webp 直接送 `files`，其余退化为路径占位符。
- 附件目录取会话所属目录下的 `media.uploadDir`（默认 `.temp/feishu`）；相对路径基准是**会话目录**，不是插件加载目录。

## 插件升级

- OpenCode V2 自行负责插件更新，插件内不要再加升级检查或飞书升级提示。安装规格为 `name@latest`、版本范围或 Git 分支时，OpenCode 会在启动时及每 24 小时自动安装并重载；裸名称（`name`）与精确版本固定不动，只能通过 `opencode plugin check` / `opencode plugin update <name>`、TUI `/plugins` 或桌面端 Extensions 手动更新。因此 README 安装命令必须写 `@huangfeng19820712/opencode-feishu-remote@latest`。
- 本地路径安装（`opencode plugin list` 显示 `local`，开发目录）不会参与自动更新，需要重启 OpenCode 服务加载新代码。

## 发布

- npm 包名 `@huangfeng19820712/opencode-feishu-remote`（GitHub Packages，registry `https://npm.pkg.github.com`，包设为 Public）：<https://github.com/huangfeng19820712/OpenCode-feishu-remote/pkgs/npm/opencode-feishu-remote>；版本以 `package.json` + `CHANGELOG.md` + git tag 三处一致为准。
- 首次发布用了 `npm stage publish`（npm 11.17 的暂存发布）：它会先建一个描述为 `Temporary package placeholder for staged publishing` 的 `0.0.0-stage` 版本占位，再靠 `npm stage approve` 转正。`npm view <pkg> dist-tags` 在转正前后差异很大，别把它当成版本配错。
- 发布后 registry 写入与 CDN 只读副本有几分钟延迟；`npm stage list` 为空 + `dist-tags.latest` 已经是目标版本才算真正上线。
- shields.io 的 `npm/v`、`npm/dm` 各自还有缓存/统计延迟（新包 `dm` 会显示 `package not found or too new`，一两天后才有数字），排查徽章“不正确”时先直接查 registry。
- GitHub 还没建 release 时，`github/v/release` 徽章会显示 `no releases or repo not found`，用 `github/v/tag/<owner>/<repo>` 代替。
- 自动发布走 GitHub Actions Trusted Publishing（`.github/workflows/publish.yml`，`publish.yml` 已在 npm 包设置里登记）：推送与 `package.json` 版本一致的 `v*` tag 触发，先校验版本一致、类型检查、测试，再直接 `npm publish`，不使用也不接受 `NPM_TOKEN`。本地 `npm trust` 若报 401，先 `npm login --registry=https://registry.npmjs.org`（CLI 会话很短，bypass-2FA token 不能做 trust 操作）。推送 tag 前必须按 `.agents/skills/发布检查清单/SKILL.md` 逐项确认。

## 任务收尾

- 每次任务结束都必须给出 Git 提交信息建议，按照当前改动的情况给出一个适用于提交到git commit的内容，可以是一行摘要加多行无序列表阐述。
- 过程卡封口会先刷新完成态，再发结果卡；结果成功后调用 `markResultDelivered()` 二次刷新，把重复正文替换为提示，不要再新增“结果已发送”消息。
- 权限/提问卡会投影过程卡里尚未展示的正文（只取 text，不含 reasoning）：不超过 `CONTEXT_INLINE_MAX_CHARS` 时嵌在交互卡顶部，超过时先发「AI 回复」卡片；发送成功后用 `markTextDelivered(end)` 精确推进游标，过程卡只渲染游标之后的正文。游标随正文一起在切换 `assistantMessageID` 时重置，同一条消息后续追加的内容仍会展示。
- 过程卡开关统一由 `/card` 管理：`state.progress/thinking/tools/thinkingExpanded/toolsExpanded` 是行为配置的飞书侧覆盖，由 `Hub.getConfig()` 合并；不要修改用户的行为配置文件。`undefined` 表示跟随配置（`auto`）。
- 过程卡的思考与执行都是 `collapsible_panel`：运行中按 `reasoningExpanded` / `toolsExpanded` 展开，结束后折叠。整卡 patch 会重设面板展开状态，因此运行中手动折叠只能维持到下一次刷新；需要长期折叠请用 `/card expand ... off`。
- 过程卡工具行有两个图标：`toolStatusIcon()` 表达状态（🔄/✅/❌），`toolEmoji()` 表达工具身份。身份图标按名字片段从后往前匹配（`mcp__playwright__browser_click` → `click`），MCP 工具因此不需要单独登记；新增内置工具只补 `TOOL_TOKEN_EMOJIS`，不要在渲染处另写映射。
