# opencode-feishu-remote：使用飞书操作本地Open Code实现远程加班

[![GitHub](https://img.shields.io/badge/GitHub-NGC13009%2FOpenCode--feishu--remote-181717?logo=github)](https://github.com/NGC13009/OpenCode-feishu-remote)
[![npm](https://img.shields.io/badge/npm-%40huangfeng19820712%2Fopencode--feishu--remote-blue?logo=github)](https://github.com/huangfeng19820712/OpenCode-feishu-remote/pkgs/npm/opencode-feishu-remote)
[![tag](https://img.shields.io/github/v/tag/NGC13009/OpenCode-feishu-remote?label=tag&logo=github)](https://github.com/NGC13009/OpenCode-feishu-remote/releases)
[![CI/CD](https://img.shields.io/github/actions/workflow/status/NGC13009/OpenCode-feishu-remote/publish.yml?label=CI%2FCD&logo=githubactions)](https://github.com/NGC13009/OpenCode-feishu-remote/actions/workflows/publish.yml)
[![license](https://img.shields.io/badge/license-GPL--3.0--only-green)](./LICENSE)

把 OpenCode V2 的能力延伸到飞书：使用任意手机或者电脑上的飞书作为 OpenCode 的另一个客户端。

它和本地 TUI 共用同一个 server、同一批会话，可以查看执行过程、批准权限、回答问题、切换会话与工作区、收发文件等。尽可能使用动态卡片，以减少大多数不必要的提示消息通知，同时保留所有真正需要值得用户注意到的提示信息，保证不会遗漏重要内容。

该插件为了易用性，做出了很多专用的设计（不是单纯的许愿生成的 ai slop！作者自己就在高强度使用）。

![title](docs/pic/title.webp)

> [!IMPORTANT]
> 插件适合一个用户使用一个专属飞书机器人/智能体，操作单台设备上的 OpenCode service。
> 不建议适用于多个人操作同一个 OpenCode，或者一个人操作多个 OpenCode。设计中没有考虑这类情况。强行使用会发生未预期行为。

## 📋 功能特性

- 🔌 飞书长连接（WebSocket）接入，不需要公网地址或内网穿透。🤖 只需要创建一个智能体，然后安装插件，将它接入进来，就可以开始使用了。
- 🗂️ 过程信息收敛到一张动态卡片里静默更新，结果单独发一条卡片，避免通知轰炸。
- 🔔 同时询问、权限批准、完成或计划完成等信息会单独发送一条卡片，给出通知。
- 🧹 结果发出后，过程卡会移除重复的回答正文，只保留思考与工具摘要。
- 🖼️ 结果卡等 AI 正文中的本地图片自动上传并内嵌；无法内嵌时显示占位符、缺失清单与「让 AI 重新发送图片」快捷按钮。
- 🛡️ 统一清洗卡片与富文本中的非法图片语法，卡片被飞书拒绝时自动去图重试或降级为文本并保留具体报错。
- 🕒 每次开启监听时同步飞书服务器时间，自动丢弃关闭或停机期间积压补推的旧消息与旧卡片回调；同一次开启内按 `message_id` 幂等。
- 🚨 运行时错误与警告默认投递到飞书，可在状态文件或通过 `/alert [on|off]` 开关。
- 🔐 权限与提问卡片会带上 AI 此前的正文（不含思考）；正文过长时单独成卡，过程卡同步移除已投影的内容。
- 👤 单用户设计：只应答配置的那个飞书账号。
- ✨ 良好的交互：作者认为当前设计视觉上很容易抓到重点信息。🎨 包括卡片颜色，使用大量emoji做出高亮提示等。
- 🖱️ 大多数情况支持使用交互式卡片给出相关操作，方便用户给出答复、批准权限，或切换工作区（workspace）、切换会话（session）。
- ⌨️ 定义了很多斜杠指令完成常见的需求，可使用`/help`查看能力。
- ⏸ 可随时在TUI中使能或关闭该插件，以便于在不使用的时候断开与飞书的连接，避免多余的提醒或不必要的信息泄露到飞书中。

插件运行在 OpenCode V2 的 server 进程内，把飞书当作与本地 TUI 平级的另一个客户端，两者共享同一个 server 与同一批会话。

```mermaid
flowchart LR
    subgraph Feishu["飞书"]
        FC["飞书客户端<br/>手机 / 电脑"]
        FS["飞书开放平台<br/>长连接 · 消息与卡片 API"]
    end

    subgraph OpenCode["本机 OpenCode V2"]
        direction TB
        TUI["本地 TUI<br/>侧栏状态 / 开关"]
        subgraph Plugin["opencode-feishu-remote 插件"]
            Client["飞书接入<br/>WS 长连接 · 消息收发<br/>用户鉴权/TLS加密"]
            Hub["桥接核心 Hub<br/>事件镜像 · 指令 · 卡片流转"]
            Cards["卡片构造<br/>过程 / 结果 / 权限 / 提问"]
            Interaction["交互与选择状态<br/>权限 · 提问 · 目录选择"]
        end
        Server["OpenCode server<br/>会话 · 模型 · 工具 · 权限"]
    end

    FC <-->|"消息 / 卡片点击"| FS
    FS <-->|"WebSocket 长连接"| Client
    TUI <-->|"RPC · 事件"| Hub
    Client <--> Hub
    Hub <--> Cards
    Hub <--> Interaction
    Hub <-->|"session 事件 / RPC"| Server
```

飞书客户端与 OpenCode 端之间不需要公网地址或内网穿透，插件主动向飞书开放平台建立长连接。

## 快速开始

### 环境要求

- OpenCode V2（开发基线 `v2.5.1`，建议至少使用大于这个版本的OpenCode），启动OpenCode service即可，当然，打开TUI的话，两边状态也是同步的。（可以随时在TUI或者飞书中来回切换工作，特别适合需要随时去健身，或者出去买个奶茶之类的场景）
- 建议关闭 OpenCode 的目录闲置回收（`experimental.location_idle_timeout`），否则闲置超过 60 分钟后插件会被卸载、飞书失联，详见[保持远程可用](#保持远程可用)。
- 一个企业自建飞书应用，已开启机器人能力并且配置相关权限。（参考[飞书开放平台的相关说明](https://open.feishu.cn/document/client-docs/bot-v3/how-to-use-bot-in-feishu?lang=zh-CN)）
- 一个能运行飞书APP的设备。
- 良好的互联网环境。

### 安装

从 [GitHub Packages](https://github.com/huangfeng19820712/OpenCode-feishu-remote/pkgs/npm/opencode-feishu-remote) 安装（包为 Public，可匿名安装）：

```bash
opencode plugin add @huangfeng19820712/opencode-feishu-remote@latest
```

如果 OpenCode 解析不到 scoped 包，在 `~/.npmrc` 里加一行 scope 映射后重试：

```ini
@huangfeng19820712:registry=https://npm.pkg.github.com
```

使用 `@latest` 安装后，OpenCode V2 会在启动时及每 24 小时自动检查、安装并重载新版本。裸名称 `@huangfeng19820712/opencode-feishu-remote` 与精确版本会被固定在当前版本，不会自动更新；需要手动更新时可执行 `opencode plugin update @huangfeng19820712/opencode-feishu-remote`，或用 `opencode plugin check` 检查是否有更新。

本地开发时也可以直接把目录写进 `opencode.jsonc`。

### 保持远程可用

OpenCode V2 默认在某个目录（location）闲置 **60 分钟**后卸载它的服务。插件的飞书长连接就挂在这些服务里：最后一个目录被卸载时插件会一并卸载、长连接关闭，之后从飞书发消息不会有任何反应，而且飞书侧无法把它唤醒，只能回到本机重新打开 TUI 或执行一次 OpenCode 命令。

需要「随时从飞书连上」时，在 `~/.config/opencode/opencode.jsonc` 里关闭这项回收：

```jsonc
{
  "experimental": {
    "location_idle_timeout": false
  }
}
```

`false` 表示永不卸载；也可以给一个更长的时长（如 `"8 hours"`）折中。代价是各目录的服务与 MCP 连接常驻、不会释放内存，量级见[常驻 location 的内存开销](#常驻-location-的内存开销)。改动需重启 OpenCode 服务后生效。

### 配置凭据

飞书应用凭据单独放在 `~/.config/opencode/opencode-feishu-remote-secrets.json`，注意，如果使用版本控制软件的话，请勿将这个文件共享给他人：

```jsonc
{
  "appId": "cli_xxx",                   // 飞书机器人/智能体的APP ID
  "appSecret": "xxx",                   // 飞书机器人/智能体的密钥
  "receiverId": "ngc1300@example.com",  // 你的飞书账号设置的邮箱，支持 `open_id`、`user_id`、`union_id`、`email`、`chat_id`；可省略
  "receiverType": "email",              // 上面receiverId的类型，支持 `auto`、`open_id`、`user_id`、`union_id`、`email`、`chat_id`
  "logLevel": "info"                    // 日志级别
}
```

字段值支持 `${ENV_NAME}` 形式的环境变量展开。

**不知道自己的 open_id？用引导模式（`auto`）**：省略 `receiverId`（或显式填 `"receiverType": "auto"`），给机器人发一条私聊消息，插件会自动把首个私聊发送者绑定为接收者，并在聊天里回显你的 `open_id`。拿到后建议固化到凭据文件：

```jsonc
{
  "receiverId": "ou_xxx",
  "receiverType": "open_id"
}
```

`opencode.jsonc` 里只需要声明插件本身；`options` 可留空，或只保留非敏感选项（如 `baseUrl`）：

```jsonc
{
  "plugins": [
    {
      "package": "@huangfeng19820712/opencode-feishu-remote",
      "options": {}
    }
  ]
}
```

凭据文件里的字段优先于 `opencode.jsonc` 的 `options`，缺失的字段才会回落到 `options`。凭据路径可用 `OPENCODE_FEISHU_REMOTE_SECRETS` 指向其他文件。

`receiverType` 为 `open_id` 时注意 `open_id` 是**按应用隔离**的：不同飞书应用拿到的 open_id 不一样，跨应用使用会报 `open_id cross app`。不确定时先用 `email`；使用 `email` 时需要在飞书后台开通 `contact:user.id:readonly` 权限，用于将邮箱解析为当前应用的 `open_id`。

> [!NOTE]
> 大多数正常情况下，使用Email就可以。

更换 `appId` 后插件会自动清理旧的 `open_id` 与 `chat_id`；`email` 解析失败时插件会降级为采纳首个私聊发送者（同 `auto` 引导模式），并在 TUI 状态里显示警告。若担心绑定前被陌生人私聊抢绑，建议直接用 `open_id` 固化配置。

> [!WARNING]
> 首次正常配置无需额外操作；但如果在**同一个 `appId`** 下更换接收者（修改 `receiverId`、`receiverType` 或邮箱，也就是不更换飞书机器人/智能体的情况下，只是换了个机器人/智能体的用户），状态文件里的 `receiverOpenId` 与 `lastChatId` 不会自动清理：旧接收者仍可能被当成配置用户并继续收到消息，新接收者可能被拒绝。
> 更换接收者时，请先停止 OpenCode 服务，并至少删除 `~/.config/opencode/opencode-feishu-remote-state.json` 中的 `receiverOpenId` 和 `lastChatId` 两个字段（或直接删除整个状态文件），再重新启动；或者同时更换 `appId`。

### 配置飞书后台

1. 能力：添加机器人。
2. 事件与回调 → 事件配置 → 订阅方式：**使用长连接接收事件**；添加事件 `im.message.receive_v1`。
3. 事件与回调 → 回调配置 → 订阅方式：**使用长连接接收回调**；添加回调 `card.action.trigger`（新版卡片回传交互）。
4. 权限：`im:message`、`im:message:send_as_bot`、`im:resource`、`im:chat:readonly`；接收者类型为邮箱时还需开通 `contact:user.id:readonly`（用于按邮箱解析 `open_id`，建议同时开通 `contact:user.base:readonly`）。
    可以批量导入所需权限，复制下面的权限配置然后批量导入到飞书机器人的权限配置中：

    ```json
    {
      "scopes": {
        "tenant": [
          "im:message.p2p_msg:readonly",
          "im:message.group_at_msg:readonly",
          "im:message:send_as_bot",
          "im:message:readonly",
          "im:resource",
          "im:message.reactions:write_only",
          "contact:user.id:readonly"
        ],
        "user": []
      }
    }
    ```

5. 创建版本并发布，确保机器人的可用范围包含你。
6. 在飞书里打开与机器人的私聊。

> [!IMPORTANT]
> 长连接是集群随机投递：同一个飞书应用同时存在多个长连接客户端时，每条推送只会随机发给其中一个。一个应用只应保留一个 OpenCode 实例在连。正如上文所述，插件适合一个用户使用一个专属飞书机器人/智能体，操作单台设备上的 OpenCode service。不建议适用于多个人操作同一个 OpenCode，或者一个人操作多个 OpenCode。设计中没有考虑这类情况。强行使用会发生未预期行为。

> [!NOTE]
> 飞书目前支持直接创建一个“智能体”。如果你创建智能体，那么上面所有的必要权限应该是自动开通的，无需额外处理。

> [!NOTE]
> 插件跟随Open Code的服务器自动启动。需要确保OpenCode服务器正常运行才可工作。值得注意的是，通常OpenCode不会开机自启动。如果希望随时远程操作，那么要么你不要关闭电脑以及OpenCode服务器，要不然重启之后通过其他方式打开一次OpenCode然后不要退出服务器（TUI是可以退出的）。

### 开始使用

在飞书里打开与机器人的私聊，你就可以输入`/help`查看提示，然后使用`/workspace`选择一个工作区，并选择会话，或者`/new`一个新的会话，输入`你好`然后发送，即可确认是否正常连接。

如果能收到模型和你打招呼的信息，那么你就可以开始通过飞书操作OpenCode了。

你甚至都不用看本插件的操作文档，直接和你的AI开始对话，询问能力，或者如何执行相关功能即可。

请自由摸索插件的使用方式和功能吧。

### 发现问题

如果发现问题或者bug，或者希望增加功能特性，请提issue。当然，作者也鼓励大家提供PR。

## 详细介绍

### 典型使用场景

```mermaid
flowchart TD
    A["离开工位：外出健身 / 买奶茶"] --> B["手机飞书发消息给机器人"]
    B --> C["OpenCode 在电脑上执行<br/>飞书过程卡静默刷新"]
    C --> D{"需要批准或回答?"}
    D -->|"是"| E["权限卡 / 提问卡单独通知"]
    E --> F["手机上点击允许或提交回答"]
    F --> C
    D -->|"否"| G["本轮结束：收到绿色结果卡或橙色计划卡"]
    G --> H{"还要继续吗?"}
    H -->|"是"| B
    H -->|"否"| I["回到电脑打开 TUI<br/>会话与状态完全一致"]
```

> 整个过程里，执行过程收敛在同一张过程卡，只有真正需要你注意的权限、提问和结果才会单独提醒。

### 交互时序

#### 一轮对话与权限批准

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户（飞书客户端）
    participant FS as 飞书开放平台
    participant Hub as 插件 Hub
    participant OC as OpenCode server

    User->>FS: 发送普通文本 / 图片 / 文件
    FS-->>Hub: im.message.receive_v1 事件
    Hub->>FS: 给原消息添加「处理中」表情
    Hub->>OC: 向焦点会话提交消息
    OC-->>Hub: session.execution.started
    Hub->>FS: 发送过程卡（⏳ 运行中）
    loop 执行步骤
        OC-->>Hub: 思考 / 工具事件
        Hub->>FS: 节流刷新同一张过程卡
    end
    alt 需要权限或回答
        OC-->>Hub: permission.asked / question.asked
        Hub->>FS: 发送紫色权限卡 / 黄色提问卡
        User->>FS: 点击允许一次 / 提交回答
        FS-->>Hub: card.action.trigger 回调
        Hub->>OC: 回复权限或表单
    end
    OC-->>Hub: 本轮结束
    Hub->>FS: 过程卡封口（🟢 已完成）
    Hub->>FS: 发送绿色结果卡
    Hub->>FS: 移除原消息上的处理中表情
```

#### 工作区与会话选择

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户（飞书客户端）
    participant Hub as 插件 Hub
    participant Picker as 选择器状态
    participant OC as OpenCode server

    User->>Hub: /ls 或 /workspace
    Hub->>Picker: 登记候选目录与卡片消息
    Hub-->>User: 目录浏览器 / 工作区列表卡片
    User->>Hub: 点击「下一步：确认此目录」
    Hub->>Picker: 校验卡片归属并更新阶段
    Hub-->>User: 原位刷新为确认卡片（列出该目录会话）
    alt 浏览期间的其他输入
        User->>Hub: 普通消息 / 其他指令 / 其他卡片按钮
        Hub-->>User: 拒绝并提示先完成或 /cancel
    end
    User->>Hub: 「新建会话并打开」或选择已有会话
    Hub->>Picker: 校验并结束选择
    Hub->>OC: 确认后创建或打开会话
    OC-->>Hub: 会话信息与所属目录
    Hub-->>User: 补发「ℹ️ 状态」卡片
```

> 浏览和翻页都不产生副作用，只有二次确认后才会真正切换工作区或创建会话。

### 行为配置

可选，放在 `~/.config/opencode/opencode-feishu-remote.json`。缺失时使用默认值，文件损坏时记录日志并回落默认值。

```json
{
  "mirror": {
    "sessions": "root",              // focus | root | all；root = 所有根会话，不限工作区；可被 /push 覆盖
    "localUserMessages": true,        // 本地 TUI 输入是否也发到飞书
    "reasoning": true,                // 过程卡展示思考，可被 /card 覆盖
    "reasoningMaxLines": 12,          // 思考区限高，只保留尾部
    "reasoningExpanded": true,        // 运行中思考面板是否展开，可被 /card 覆盖
    "reasoningCollapseOnFinish": true,
    "tools": "summary",               // none | name | summary | full
    "toolsExpanded": true,            // 运行中执行面板是否展开，可被 /card 覆盖
    "toolOutputMaxChars": 600,
    "toolMaxItems": 20,
    "textMaxChars": 1200
  },
  "result": { "notify": true, "mode": "card", "maxChars": 3500, "includeUsage": true },
  "notifications": {
    "permission": true, "question": true, "complete": true,
    "error": true, "plan": true, "interrupted": true, "sessionCreated": false,
    "subagentRunning": false,         // 等待后台子任务时过程卡是否显示「⚪ 子任务运行中」，并保留暂停文案
    "connect": true,                  // 连接后发一条富文本消息：提示 + 焦点会话与工作区
    "disconnect": true                // 关闭桥接前发一条“已关闭”提示
  },
  "reaction": { "enabled": true, "emoji": "Typing" },  // 处理中表情，取飞书 emoji_type
  "media": { "uploadDir": ".temp/feishu", "maxDownloadMb": 20 },
  "chat": { "dmOnly": true },
  "progress": { "enabled": true, "intervalMs": 1200 },
  "commands": { "enabled": true }
}
```

镜像范围只看会话类型，不看工作区：`root`（默认）会把所有目录下的根会话事件发到飞书，只排除子代理；`focus` 只接收焦点会话，`all` 连子代理一起接收，`none` 全部静默（飞书端只出不进）。工作区只影响新建会话与 `/sessions` 列表的范围。运行中可用 `/push [focus|root|all|none|auto]` 覆盖，覆盖值记在状态文件；切到 `focus` 会清掉其它会话在插件内存中的进度与待处理交互，重新放开只接收新事件，不补发历史。

父会话启动后台子任务后会暂时停下等待，OpenCode 此时仍可能发出 `session.execution.succeeded`；插件会识别仍在运行的子任务，不把这种状态当作本轮完成，也不会发送暂停文案或完成卡。默认（`notifications.subagentRunning: false`）过程卡保持「⏳ 工作中」并隐藏暂停文案；设为 `true` 时过程卡改为「⚪ 子任务运行中」并保留该段文案。子任务结束后父会话被唤醒，会继续使用同一张过程卡并在真正完成时发送结果。

### 运行与验证

1. 打开 TUI，侧栏会出现「飞书远程」状态块；点击切换开关，或用 `/feishuremote on`。
2. 飞书里给机器人发一条消息，应收到回复并进入当前焦点会话。
3. 本地发起一轮对话，飞书里应先出现一张持续更新的过程卡，结束后收到绿色结果卡。

### 常驻 location 的内存开销

关掉目录闲置回收后，内存开销几乎只跟**工作区（location）数量**走，与会话数量基本无关：一个 location 是一个目录的服务实例，包含插件实例、MCP 子进程、文件监听器，以及被真正触发过的 LSP。同一目录下的多个会话共享这一份开销，每个会话在插件里只是一个几百字节的条目，30 个会话/天积累一个月也还是在 MB 量级。

单个 location 的增量按三档估算（不含共享的 300 MB 左右服务基线）：

- 轻档 80–150 MB：没有 MCP 或只有一个轻量 MCP、小仓库、没碰过 LSP。
- 中档 250–450 MB：常见配置，几个轻量 MCP，偶尔带 LSP。
- 重档 0.8–1.5 GB：真的起过浏览器，或大型 monorepo 让 tsserver 常驻。

| 工作区数 | 轻档 | 中档 | 重档 |
| :--- | :--- | :--- | :--- |
| 1 | 0.4–0.5 GB | 0.6–0.8 GB | 1.1–1.8 GB |
| 10 | 1.1–1.8 GB | 2.8–4.8 GB | 8.3–15 GB |
| 20 | 1.9–3.3 GB | 5.3–9.3 GB | 16–30 GB |
| 50 | 4.3–7.8 GB | 12.8–23 GB | 40–75 GB |

参考实测：一台机器上 `opencode.exe serve` 走 434 MB，加上 9 个 MCP 子进程（每个 33–37 MB）合计约 750 MB，承载了 2–3 个工作区，落在中档偏轻的位置。

实际值通常低于中档：LSP 只在打开过对应语言的文件后才启动；通过 `/ls`、`/cd` 浏览过但没跑过会话的目录只有服务上下文与监听器，约 60–120 MB；MCP 子进程同样是该目录第一次真正开始工作时才拉起。反过来，任务管理器里的 RSS 会因为空闲目录被换出而偏小，看起来省内存不等于不卡。另外每个 TUI 前端窗口还会单独占 200–300 MB，与 location 数无关。

实践阈值：16 GB 机器中档别超过 10–15 个工作区，32 GB 机器 40–50 个（重档 10–15 个）。超过之后，与其保留 `false`，不如定期 `opencode service restart`，或改用 `"8 hours"` 之类的长超时，让回收自然收敛到当天的活跃集合。

### 连接状态与处理表情

- 长连接建立后会发**一条富文本消息**（`post`）：既包含“已连接”提示，也列出当前焦点会话与工作区路径，值用行内代码渲染；关闭桥接前会发一条“已关闭”富文本消息，之后再发消息不会有任何响应。这两条消息都可以在行为配置的 `notifications.connect` / `notifications.disconnect` 里关掉。
- 提示用富文本而不是文本消息，是因为飞书的 `text` 消息不渲染 Markdown，反引号会原样显示；`post` 消息与文本消息同样是普通聊天气泡，却支持行内代码和代码块。
- 关闭要先发提示，所以断开不会瞬间完成：按下开关会立刻进入“关闭中”中间态，侧栏与页脚变为琥珀色，提示发完再真正断开，避免按钮看起来没反应。
- 收到配置用户的消息后，机器人会立刻给这条消息加一个“处理中”表情（默认 `Typing`，即敲键盘），指令类消息处理完立即取消，投递给会话的消息保持到本轮执行结束。表情类型可用 `reaction.emoji` 换成其他飞书 `emoji_type`，或用 `reaction.enabled` 关闭。
- 表情回复使用 `im:message` 权限，无需额外申请。

## 使用说明

### 指令

| 序号 | 指令 | 说明 |
| :--- | :--- | :--- |
| 1 | `/status` | 焦点会话、工作区、推送范围、插件与 OpenCode 版本、系统内存（已用/总量）、活跃会话/工作区（30 分钟/4 小时/24 小时）、计算机本地 OpenCode 端未查看过的会话 |
| 2 | `/help [指令名]` `/commands [指令名]` | 不带参数列出飞书指令 + 当前项目可用的 OpenCode 指令；带指令名查看单条指令的详细说明，支持别名与唯一前缀 |
| 3 | `/sessions [all] [页码]` | 会话列表，显示范围、总数与页码（每页 10 个）；`all` 查看全部项目 |
| 4 | `/use <序号\|会话ID>` | 切换焦点会话 |
| 5 | `/new [标题]` | 在当前工作区新建会话 |
| 6 | `/cd <路径>` | 浏览该路径并进入工作区确认（不直接新建会话） |
| 7 | `/ls [路径]` | 打开目录浏览器，确认路径后才打开工作区或新建会话 |
| 8 | `/workspace [序号\|路径]` | 查看工作区；带参数时进入该目录的确认卡片 |
| 9 | `/workspace add <绝对路径>` | 添加工作区 |
| 10 | `/agent [plan\|build]` | 查看或切换 agent |
| 11 | `/model` `/models` `[provider/model\|序号]` | 列出可用模型卡片；带参数时按名称、`provider/model` 或序号切换 |
| 12 | `/stop` | 中断执行：停止所有生成与工具调用，等价于 TUI 中连按两次 Esc，停掉当前会话的所有操作 |
| 13 | `/cancel` | 出现权限批准请求或提问时使用：取消 AI 的这个请求，并让它尝试继续处理 |
| 14 | `/compact` | 压缩上下文 |
| 15 | `/card [项] [on\|off\|auto]` | 查看或切换过程卡开关；不带参数时列出全部开关，`auto` 恢复行为配置文件的设置 |
| 16 | `/push [focus\|root\|all\|auto]` | 查看或切换推送范围；`focus` 只推送焦点会话，`auto` 恢复行为配置 |
| 17 | `/history` | 列出焦点会话的历史轮次摘要（用户输入与 AI 文本输出）；过长时自动拆成多张带页码的卡片 |
| 18 | `/rename <标题>` | 重命名会话 |
| 19 | `/remove` `/rm` | 删除当前焦点会话并清空焦点；没有焦点时提示先选择会话 |
| 20 | `/answer <字段> <值>` | 回答结构化提问的兜底入口 |
| 21 | `/oc <指令> [参数]` | 强制执行 OpenCode 服务端指令，用于与飞书指令同名时 |
| 22 | `/alert [on\|off]` | 查看或切换运行时错误/警告投递到飞书的开关；状态文件保存，默认开启，支持“开/关”别名与唯一前缀 |

指令名大小写不敏感，并支持唯一前缀补全：`/stat` 等价于 `/status`，`/rev` 会匹配当前项目的 `review` 指令。前缀同时匹配多条指令时（例如 `/s`）不会执行，而是列出全部候选并要求补全。每条指令的结果都会在开头回显实际执行的指令；经前缀补全时还会显示原始输入，例如 `已执行 /status（由 /stat 匹配）`。

`/help` 支持带目标查看详情：例如 `/help card` 列出 `/card` 的全部可设项、`auto` 语义与结果折叠规则，`/help alert` 说明告警开关与 AI 错误卡、通知开关的区别；也支持别名和前导斜杠（`/help alerts`、`/help /card`）。目标可以是飞书内置指令或当前项目的服务端 OpenCode 指令。

`/model` 与 `/models` 不带参数时发送「🤖 模型列表」卡片：最近使用过的模型排在最前（图标 🕘），顺序读取 TUI 的 `~/.local/state/opencode/model.json`；其后是当前项目可用的其余模型，每页最多 10 个，上一页/下一页在原卡片上刷新，当前模型显示为「✅ 已选择」。点击「切换到」直接按 `provider/id` 切换焦点会话的模型。带参数时依次尝试列表序号、完整 `provider/model`、模型 ID 与显示名，模型 ID 自身含 `/`（如 OpenRouter）也能正确匹配；短名称命中多个模型时只列出候选项，不会猜测。

`/ls` 的目录导航、工作区确认与会话列表的翻页都在原卡片上刷新，不会每翻一次就发一条新消息。选择工作区分两步：先在目录浏览器里点「下一步：确认此目录」，确认卡片会列出该目录已有的会话；再选择「新建会话并打开」或打开其中一个已有会话。从 `/workspace` 列表点「切换到」时，列表卡片会原地变成确认卡片，不会额外多出一条消息。两步之前都不会在 OpenCode 里切换工作区或新建会话，因此浏览再多目录也不会留下空会话。

工作区列表按各目录下最近一条会话的 `time.updated` 倒序排列，也就是最近有活跃会话的目录排在前面；没有会话或活跃时间相同的目录按路径字典序排列。卡片只展示前 12 个，`/workspace <序号>` 使用同一顺序。工作区只来自用户确认后的选择（`/workspace`、`/cd`、`/ls`）或最近一次切换的焦点会话。尚未设置工作区时，`/new`、`/sessions` 与相对路径的 `/cd` 会提示先选择工作区（`/sessions all` 例外，它直接列全部项目），不会擅自使用插件首个加载目录；`/ls`、`/cd <绝对路径>` 可以正常浏览，浏览起点默认取插件所在目录，但未确认前不写入状态。切换焦点会话时，工作区会同步到该会话所在目录；切换成功后（`/use`、`/new`、会话卡片上的切换按钮，或工作区确认卡片打开会话/新建会话）会补发一张「ℹ️ 状态」卡，显示当前的焦点会话与工作区，便于确认切换已经生效。工作区选择完成后，原选择卡片会直接冻结为工作区列表：当前工作区标为「✅ 已选择」，其余按钮置灰，并在末尾说明可以直接开始对话；列表中当前工作区在任何时候都是置灰不可点击的「✅ 已选择」，与会话、模型列表一致；不再额外发送「工作区已就绪」卡片。

选择工作区期间（从 `/ls`、`/cd` 或工作区卡片打开确认卡片开始），目标工作区尚未确定，除了选择卡片上的按钮和 `/cancel` 之外，普通消息、附件与其他指令都会被拒绝并提示；选择卡片 10 分钟无操作会自动退出并说明没有做任何改动。

普通文本会发送到焦点会话；图片与文件都会下载到该会话目录下的 `.temp/feishu/`。图片直接作为图片输入发送给模型，正文只在图片原来的位置留一个与 TUI 一致的 `[IMAGE 1]` 标记，不再给本地路径；其他文件在同一位置给出路径，由模型按需用读取工具查看，避免把大文件塞进上下文。富文本消息里内嵌的图片和文件也按同样方式处理；语音等暂不支持的消息类型会收到明确提示，而不是被静默忽略。

权限或提问待处理时，普通消息、会话级指令（如 `/new`、`/cd`、`/stop`）以及会换焦点或工作区的卡片按钮（切换会话、新建会话、打开工作区）都会被阻止，只读指令（如 `/status`、`/sessions`）仍可使用；发送 `/cancel` 或点击卡片上的“取消”即可放弃待处理交互。文本输入模式只接受当前焦点会话的答案，10 分钟未输入会自动退出并提示；此时发送指令会先退出输入模式，再执行指令。

工作区或会话类操作失败（切换失败、焦点会话不存在、无工作区、选择卡片过期等）统一返回一张「⚠️ 需要重新选择」卡片：写明失败原因，并给出「选择工作区」「工作区列表」「会话列表」三个恢复入口。这张卡片上的按钮不受上述任何门禁限制，保证失败后总有下一步可走；卡片本身发送失败时会退回一条普通文本。

### OpenCode 指令

项目里可用的服务端指令（`ctx.command.list()` 返回的，例如 `init`、`review`、`goal`、`automation` 以及 `.opencode/command/` 下自定义的指令）可以直接在飞书里发送：

```text
/review --staged
```

与飞书内置指令同名时用 `/oc` 强制走 OpenCode：

```text
/oc review --staged
```

`/help` 会列出当前项目实际可用的服务端指令。只存在于 TUI 的界面指令（如 `/themes`、`/editor`）没有服务端接口，无法从飞书执行；模型列表已由飞书侧的 `/model`、`/models` 提供。

OpenCode 指令同样支持唯一前缀：当前项目只有 `review` 时，`/rev --staged` 会执行 `/review --staged`；与飞书指令或彼此之间出现多个候选时只列出候选，不会猜测执行。

### 卡片与消息

飞书里只会收到下面这些内容。目前共有 **23 张卡片**（按用途与状态划分；同一张卡片在流程中原地更新，不重复发送）。

会话卡片（过程、结果、权限、提问、错误、取消、计划、AI 回复、用户输入、历史等）标题统一为：

```text
<范围图标><状态图标> · <会话标题>[ · <分页>]
```

- 范围图标：焦点会话 `🎯`，其他会话 `💬`。标题不再写“焦点会话/其他会话”全文，一个图标即可区分。
- 状态图标随卡片和状态变化，见下表。
- 分页（如 `1/3`）只在拆成多张卡片时追加在标题末尾。

所有会话卡片都会在底部、用量行（模型等）下面追加灰色小字归属信息，固定为三行：第一行是范围与状态（过程卡额外带 `· 执行过程`），随后是会话标题与工作区路径。路径用行内代码完整展示，非焦点会话的切换按钮位于归属信息之后：

```text
<范围> · <状态图标> <状态文案>[ · 执行过程]
📋 会话：<会话标题>
📂 工作区：<绝对路径>
```

例如：

```text
焦点过程卡（运行中）：
🎯⏳ · 修复登录
…
🎯 焦点 · ⏳ 工作中 · 执行过程
📋 会话：修复登录
📂 工作区：`E:/project`

其他会话过程卡（完成）：
💬⭕ · 另一个会话
…
💬 其他 · ⭕ 完成 · 执行过程
📋 会话：另一个会话
📂 工作区：`E:/another`

焦点结果卡：
🎯🟢 · 修复登录
…
🎯 焦点 · 🟢 完成
📋 会话：修复登录
📂 工作区：`E:/project`
```

下表列出每种卡片的标题与底部归属首行；底部后两行固定为 `📋 会话：<会话标题>` 与 `📂 工作区：<绝对路径>`。非焦点会话的卡片带有 `切换到会话：<会话标题>` 按钮，点击后把该会话设为焦点，不必先打开会话列表。

| 序号 | 卡片 | 标题（焦点 / 其他会话） | 底部归属首行（焦点 / 其他会话） | 颜色 | 发送时机与状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | 过程卡 | 运行中：`🎯⏳ · <会话标题>` / `💬⏳ · <会话标题>`<br>子任务运行中（可选）：`🎯⚪ · <会话标题>` / `💬⚪ · <会话标题>`<br>完成：`🎯⭕ · <会话标题>` / `💬⭕ · <会话标题>`<br>出错：`🎯🔴 · <会话标题>` / `💬🔴 · <会话标题>`<br>已取消：`🎯⚪ · <会话标题>` / `💬⚪ · <会话标题>` | 运行中：`🎯 焦点 · ⏳ 工作中 · 执行过程` / `💬 其他 · ⏳ 工作中 · 执行过程`<br>子任务运行中（可选）：`🎯 焦点 · ⚪ 子任务运行中 · 执行过程` / `💬 其他 · ⚪ 子任务运行中 · 执行过程`<br>完成：`🎯 焦点 · ⭕ 完成 · 执行过程` / `💬 其他 · ⭕ 完成 · 执行过程`<br>出错：`🎯 焦点 · 🔴 出错 · 执行过程` / `💬 其他 · 🔴 出错 · 执行过程`<br>已取消：`🎯 焦点 · ⚪ 已取消 · 执行过程` / `💬 其他 · ⚪ 已取消 · 执行过程` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 每轮开始时创建，在同一张卡片上静默更新；状态依次为运行中、子任务运行中（`notifications.subagentRunning`，默认关闭）、完成、出错、已取消 |
| 2 | 结果卡 | `🎯🟢 · <会话标题>` / `💬🟢 · <会话标题>`<br>超长分片追加 ` · 1/N` | `🎯 焦点 · 🟢 完成` / `💬 其他 · 🟢 完成` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#34c724;color:#1f2329">绿</span> | 本轮有最终回答；超长时拆成多张，每张标题追加 `1/N` 进度 |
| 3 | 计划卡 | `🎯🟠 · <会话标题>` / `💬🟠 · <会话标题>` | `🎯 焦点 · 🟠 计划完成` / `💬 其他 · 🟠 计划完成` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#ff8800;color:#1f2329">橙</span> | plan agent 完成一轮 |
| 4 | 错误卡 | `🎯🔴 · <会话标题>` / `💬🔴 · <会话标题>` | `🎯 焦点 · 🔴 出错` / `💬 其他 · 🔴 出错` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#f54a45;color:#1f2329">红</span> | 本轮失败，`notifications.error` |
| 5 | 取消卡 | `🎯⚪ · <会话标题>` / `💬⚪ · <会话标题>` | `🎯 焦点 · ⚪ 已取消` / `💬 其他 · ⚪ 已取消` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 本轮中断，`notifications.interrupted` |
| 6 | 权限请求 | `🎯🟣 · <会话标题>` / `💬🟣 · <会话标题>` | `🎯 焦点 · 🟣 权限请求` / `💬 其他 · 🟣 权限请求` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#7f3bf5;color:#fff">紫</span> | 需要批准命令、文件或网络操作，卡片会列出具体路径、命令、文件改动或工具输入；资源为通配符 `*` 时展示「权限范围」并还原 AI 实际尝试执行的指令或工具输入（代码块） |
| 7 | 权限结果 | `🎯⚪ · <会话标题>` / `💬⚪ · <会话标题>` | 如：`🎯 焦点 · ⚪ 已允许一次` / `💬 其他 · ⚪ 已允许一次` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 点击允许或拒绝后，原卡片就地更新；保留动作、路径、命令、文件改动与工具输入，只移除操作按钮；状态包括 `已允许一次`、`已始终允许`、`已拒绝`、`已取消`、`已失效`，标题与底部同步换成对应文案 |
| 8 | 提问卡 | `🎯⌨️ · <会话标题>` / `💬⌨️ · <会话标题>` | `🎯 焦点 · ⌨️ 需要回答` / `💬 其他 · ⌨️ 需要回答` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#ffc60a;color:#1f2329">黄</span> | 结构化提问，`notifications.question` |
| 9 | 提问结果 | `🎯⚪ · <会话标题>` / `💬⚪ · <会话标题>` | 如：`🎯 焦点 · ⚪ 已回复` / `💬 其他 · ⚪ 已回复` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 回答或取消后原卡片就地更新：保留题目与已选答案，回答类按钮全部置灰不可点；状态包括 `已回复`、`已取消`、`已失效`，标题与底部同步换成对应文案 |
| 10 | AI 回复 | `🎯💬 · <会话标题>`（分片追加 ` · 1/N`） / `💬💬 · <会话标题>`（分片追加 ` · 1/N`） | `🎯 焦点 · 💬 AI 回复` / `💬 其他 · 💬 AI 回复` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 权限或提问之前的 AI 正文过长时先单独发送；超长时拆成多张，每张标题带 `1/N` 进度 |
| 11 | 用户输入 | `🎯🎤 · <会话标题>` / `💬🎤 · <会话标题>` | `🎯 焦点 · 🎤 用户输入` / `💬 其他 · 🎤 用户输入` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 本地 TUI 的输入被镜像到飞书，`mirror.localUserMessages` |
| 12 | 新会话 | `🎯🆕 · <会话标题>` / `💬🆕 · <会话标题>` | `🎯 焦点 · 🆕 新会话` / `💬 其他 · 🆕 新会话` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 新建会话，`notifications.sessionCreated`（默认关闭） |
| 13 | 会话列表 | `📋 会话列表` | —（管理类卡片，无会话归属） | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/sessions` |
| 14 | 目录浏览器 | `📂 选择工作区` | —（管理类卡片，无会话归属） | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/ls` |
| 15 | 工作区确认 | `📂 确认工作区` | —（管理类卡片，无会话归属） | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/cd`、`/workspace <路径>`、目录浏览器点「下一步」、工作区列表点「切换到」（原地替换列表卡片） |
| 16 | 选择结束 | `📂 已取消选择` / `📂 选择已超时` | 仅目录时附 `📂 工作区：<绝对路径>` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | 取消或超时；成功时不发新卡片，原选择卡片直接冻结 |
| 17 | 需要重新选择 | `⚠️ 需要重新选择` | 仅目录时附 `📂 工作区：<绝对路径>` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#ff8800;color:#1f2329">橙</span> | 工作区/会话类操作失败、焦点会话不存在或被归档/删除 |
| 18 | 工作区 | `📁 工作区` | —（管理类卡片，无会话归属） | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/workspace`、`/workspace add`；当前项显示置灰不可点击的「✅ 已选择」，切换完成后整卡冻结并补一行结果说明 |
| 19 | 模型列表 | `🤖 模型列表` | —（管理类卡片，无会话归属） | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/model`、`/models`；最近使用（🕘）排在最前，当前模型显示置灰的「✅ 已选择」，翻页原地刷新 |
| 20 | 状态 | `ℹ️ 状态` | —（管理类卡片，无会话归属） | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/status`；切换会话或工作区后补发同一张状态卡 |
| 21 | 指令 | `❓ 指令` | —（管理类卡片，无会话归属） | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/help`、`/commands` |
| 22 | 历史 | `🎯📜 · <会话标题> · 1/2` / `💬📜 · <会话标题> · 1/2`（单页也标 `1/1`） | `🎯 焦点 · 📜 历史` / `💬 其他 · 📜 历史` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#8f959e;color:#1f2329">灰</span> | `/history`；按轮次列出用户输入与 AI 文本输出，超长时拆成多张，标题标页码，正文底部也标页数 |
| 23 | 重试提醒 | 重试中：`🎯🟠 · <会话标题>` / `💬🟠 · <会话标题>`<br>已恢复：`🎯🟢 · <会话标题>` / `💬🟢 · <会话标题>`<br>未恢复：`🎯🔴 · <会话标题>` / `💬🔴 · <会话标题>`<br>已取消：`🎯⚪ · <会话标题>` / `💬⚪ · <会话标题>` | 重试中：`🎯 焦点 · 🟠 重试中` / `💬 其他 · 🟠 重试中`<br>已恢复：`🎯 焦点 · 🟢 已恢复` / `💬 其他 · 🟢 已恢复`<br>未恢复：`🎯 焦点 · 🔴 未恢复` / `💬 其他 · 🔴 未恢复`<br>已取消：`🎯 焦点 · ⚪ 已取消` / `💬 其他 · ⚪ 已取消` | <span style="display:inline-block;padding:1px 8px;border-radius:4px;background:#ff8800;color:#1f2329">橙</span> | 模型请求失败并安排自动重试，`notifications.error`；同一轮只推送首次重试，恢复后原地更新为已恢复，最终失败或取消也会更新状态 |

上表最后几个管理类卡片不对应单个会话，因此不套用会话标题格式，也不需要会话归属信息（个别卡片只按需显示工作区路径）。过程卡刻意不按状态换色：所有状态都是灰色，只在标题图标与底部归属行用 `⏳`/`⭕`/`🔴`/`⚪` 区分进行中与结果，避免聊天列表被大量彩色卡片占据。其余卡片只在需要关注时使用颜色。切换会话或工作区后补发的状态卡与 `/status` 完全相同（含活跃统计）；活跃统计需要翻页读取全部会话，因此回执异步发送，不占用卡片回调的应答时间。

除卡片之外，还会收到这些普通聊天消息：

| 序号 | 消息 | 内容示例 | 发送时机 |
| :--- | :--- | :--- | :--- |
| 1 | 🔗 连接提示 | 富文本：`✅ 飞书远程已连接…`，并列出焦点会话与工作区 | 长连接建立，`notifications.connect` |
| 2 | 🔌 关闭提示 | 富文本：`❌ 飞书远程已关闭…` | 关闭桥接前，`notifications.disconnect` |
| 3 | ⌨️ 指令回执 | `已切换焦点会话。`、`已新建并切换到会话 ses_xxx。`、`已执行 /review。`、`用法：…`、`未知指令：…` | 发送斜杠指令 |
| 4 | 📄 结果文本 | 本轮最终回答 | `result.mode=text` |
| 5 | ⚠️ 失败说明 | `发送到 OpenCode 失败：…`、`附件处理失败：…`、`读取会话列表失败：…` | 指令或消息处理出现异常 |
| 6 | 📤 主动推送 | 文本、图片、文件 | agent 调用 `send_feishu` 工具 |
| 7 | ⏳ 处理表情 | 收到消息上出现 `Typing` 等表情 | 收到消息后添加，本轮结束或指令处理完取消 |
| 8 | 🚨 错误告警 | `⚠️ 飞书远程发生错误`，包含场景、会话/工作区、完整原因与时间 | 运行时错误/警告且 `/alert` 开启，按冷却窗口去重 |
| 9 | 🧩 卡片降级文本 | 原文正文 + `⚠️ 卡片包含无效内容，未完全解析。…报错：…` | 卡片被飞书拒绝且降级发送成功 |

`send_feishu` 是插件对模型暴露的唯一工具，只在飞书远程开启且凭据可用时注册；关闭后模型看不到它，重新开启会自动恢复，不需要重启 OpenCode。

模型 API 返回 429 等可重试错误时，过程卡顶部会展示失败原因、重试次数与等待时间；本轮首次重试还会单独推送一条橙色「重试提醒」卡片（受 `notifications.error` 控制），后续重试只更新过程卡，重试成功继续执行后原提醒卡原地更新为绿色「已恢复」。最终仍然失败或等待期间被取消时，提醒卡也会同步更新为对应状态，子会话仍按推送范围过滤。过程卡会持续更新思考与工具摘要，思考区限高；思考与执行都是可折叠面板，运行中按开关展开，结束后折叠；每条工具同时带状态图标（`🔄` 运行中、`✅` 完成、`❌` 失败）与身份图标（读取 `📖`、写入 `📝`、编辑 `✏️`、搜索 `🔍`、命令 `💻`、网页 `🌐` 等），MCP 工具按名字里最靠后的片段识别，未知工具用 `⚙️`；结果单独发送，保证通知只响一次。结果正文超过 `result.maxChars` 时优先按 Markdown 块边界拆成多张绿色卡片，超长代码块会切成各自闭合的围栏片段，最后一张带用量，每一张都带会话与工作区归属信息，不会静默丢弃内容。权限请求与提问卡片会附带 AI 在当前步骤已生成的正文（不含思考）：正文不超过 800 字时直接嵌入卡片顶部的折叠面板，超过时按 `result.maxChars` 拆成多张灰色「AI 回复」卡片先发出去，交互卡片只留一行指向提示。正文一旦投影到权限或提问卡片，过程卡会立即移除对应片段，只继续展示之后新生成的内容，因此同一段说明不会在聊天里重复出现。所有卡片在发送前都会按飞书预算裁剪元素数、JSON 体积与单元素字符数，并在卡片上留下省略提示。结果卡（或文本、计划卡）成功发出后，过程卡会把重复的回答正文直接移除，只保留思考、工具与用量，避免同一段内容出现两次。过程卡与结果卡（含计划卡）底部使用同一行用量：模型 · agent · 耗时 · tokens · 上下文 · 生成速率 · 费用。上下文展示最近一次请求结束时的窗口占用与模型声明的上下文上限（与 TUI 一致，计入输入、缓存与生成 token）；不足 4k 用原始值，否则以 k 为单位保留两位小数。速率是各步骤生成阶段的平均值，只统计模型产出的 token，输入与缓存读取不计入，工具等待不计入耗时。

过程卡是定时整卡刷新，飞书消息卡片没有提供内容滚动或补间动画；需要逐字效果只能用飞书 CardKit 的流式卡片（单卡片实体 + 元素级推送），会改变现有卡片结构且与多元素面板混排冲突，因此这里保持整卡刷新。

提问卡只在卡片底部提供一个「提交回答」按钮。多选字段的选项按钮只负责切换选中状态，不会再为每个字段生成单独的确认按钮，也不会在选中或输入后自动提交；所有题目都准备好后，由底部这一个按钮统一提交。回答结束后，题目仍然排在答案之前，方便回看“问了什么、答了什么”。

权限卡允许或拒绝后会保留动作、路径、命令、文件改动、工具输入以及通配符场景下还原的执行内容，只移除允许、始终允许、拒绝和取消按钮，避免用户忘记刚才批准了什么。通配符权限的执行内容优先取过程卡已记录的工具输入，进程内没有时再按事件里的 `source`（`messageID` + 工具调用 ID）从会话消息查找对应的工具调用，避免权限事件本身只有 `resources: ["*"]` 时用户无法判断 AI 想执行什么。

`/card` 统一管理过程卡的外观开关，只影响插件渲染，不改变 OpenCode 的推理或工具行为：

| 序号 | 用法 | 说明 |
| :--- | :--- | :--- |
| 1 | `/card` | 列出全部开关、当前值与来源（跟随行为配置 / 状态文件覆盖） |
| 2 | `/card progress on\|off\|auto` | 是否发送过程卡 |
| 3 | `/card thinking on\|off\|auto` | 过程卡是否展示思考内容 |
| 4 | `/card tools on\|off\|auto` | 过程卡是否展示执行过程 |
| 5 | `/card expand [thinking\|tools] on\|off\|auto` | 运行中是否自动展开思考/执行面板；省略面板时两个一起改 |

覆盖值记录在状态文件中，`auto` 会清除覆盖并重新跟随行为配置。关闭过程卡后不再新发过程卡，已经发出的卡片会在本轮结束时封口，不会停在“运行中”。

飞书卡片要求代码围栏位于行首；列表项里的代码块在标准 Markdown 中通常带缩进，直接发送可能被渲染层整段省略。插件会在所有卡片 Markdown 发送前统一去掉列表缩进、补全未闭合围栏，并把超过卡片预算的代码块切开后各自闭合围栏与保留语言标记，避免代码内容消失或跨片损坏。

飞书卡片 Markdown 的 `![alt](target)` 只接受上传接口返回的 `image_key`；本地路径或公网 URL 会导致整张卡片被拒绝。插件会在所有卡片和富文本发送前统一清洗图片语法，并且对结果卡、计划卡、历史卡、AI 回复卡以及权限/提问卡附带的正文，尝试把会话工作区内的本地图片自动上传并内嵌为真实 `image_key`。过程卡流式刷新时只显示占位符，不反复上传。

无法内嵌的图片（文件不存在、超过 10MB、格式不支持、不在会话工作区内、上传失败、超出单条消息上限等）会在原位置保留占位符，并在卡片末尾给出分隔线、缺失图片路径与原因清单，以及「📨 让 AI 重新发送图片」快捷按钮。按钮会以用户口吻向原会话发送一条指令，要求模型用 `send_feishu` 工具重新投递图片；成功后原卡片上的按钮会置灰。

卡片发送失败时会记录包含飞书 `code/msg/ext` 的完整原因，并自动把可读正文降级为清洗过的富文本或纯文本再发送，同时附上失败原因：

```text
⚠️ 卡片包含无效内容，未完全解析。
显示的内容为降级发送的文本，可能存在缺失。
如确实是 bug 可反映 issue。
报错：<错误内容>
```

如果失败原因是图片 key 失效，还会清空图片缓存并去图重试一次。历史卡某一页失败也会继续发送后续页，不会静默中断。未能通过上述方式告知用户的运行时错误/警告会投递到飞书（相同错误在冷却窗口内去重、全局限速；发送告警本身不递归触发告警），发送前会在日志中记录完整原因。该告警开关由 `/alert [on|off]` 控制并保存在状态文件中，关闭后只写入本地日志。

### 状态文件

`~/.config/opencode/opencode-feishu-remote-state.json` 只保存指针：

```jsonc
{
  "schemaVersion": 1,
  "enabled": true,
  "focusSessionID": "ses_xxx",
  "workspaceDirectory": "E:/project",
  "lastChatId": "oc_xxx",
  "receiverOpenId": "ou_xxx",
  "mirrorSessions": "focus",
  "progress": true,
  "thinking": true,
  "tools": true,
  "thinkingExpanded": true,
  "toolsExpanded": true,
  "alertErrors": true,
  "workspaces": [],
  "updatedAt": 0
}
```

### 日志

插件运行在 OpenCode server 内，stdout 通常不可见。日志写在 `~/.local/share/opencode/log/opencode-feishu-remote.log`，超过 2MB 轮转一次。飞书接口错误会尽量保留响应体中的 `code`、`msg` 与 `ext`，便于直接定位内容被拒绝的具体原因。

默认的日志等级是`info`。错误与警告默认还会投递到飞书，可用 `/alert off` 关闭、`/alert on` 重新开启，或直接修改状态文件中的 `alertErrors`。

## 常见问题

### 飞书提示「目标回调服务当前未在线」

说明卡片回调没有走长连接。检查「事件与回调 → 回调配置」的订阅方式，并确认已经添加 `card.action.trigger`。

### 改了插件代码但行为没变

OpenCode 热重载插件时不会重新加载被缓存的间接依赖。开发期修改源码后执行一次 `opencode service restart`。

### 飞书发消息没反应

依次检查：TUI 侧栏的开关是否打开、连接是否正常、发送者是否就是配置的接收者、应用是否已发布且机器人在可用范围内。

如果是在长时间没使用之后才没反应，多半是目录闲置被 OpenCode 卸载、插件随之断开：插件日志里会有 `插件已卸载，飞书连接已关闭`，`opencode.log` 里对应有 `location services evicted`。见[保持远程可用](#保持远程可用)。

### 关闭桥接后飞书仍然有响应

长连接是集群随机投递，任何持有该应用长连接的客户端都会抢到消息。常见来源是调试用的 `scripts/probe-listen.ts`（它会回复“收到：…”），以及另一个仍在运行的 OpenCode 实例。把这些客户端全部停掉，只保留当前的 OpenCode 服务。

### 图片或文件没有出现在会话里

确认 `.temp/feishu/` 下已有文件；超过 `media.maxDownloadMb` 的附件会被拒绝。图片要真正进入模型请求还需要当前模型支持图片输入，纯文本模型会收到替代说明。

### 关于网络波动

这里链路涉及三个节点：**飞书服务器**、**用户飞书客户端**，以及**OpenCode端**。

- **飞书服务器**和**用户飞书客户端**之间网络不稳定造成的影响，取决于飞书如何处理用户未收到的消息。一般来讲，只要网络重新连上，飞书会保证客户端不遗漏的收到消息。
- **飞书服务器**和**OpenCode端**出现网络不稳定（比如你的服务器网线松了，或者是用WiFi等不稳定连接方式），可能确实会导致丢失一些卡片通知，或者用户消息送达不及时。通常情况下，你会很快意识到消息似乎没有发送成功或者接收成功，你可以尝试重发。询问AI情况，或者在飞书中使用 `/history` 命令查看实际 AI 接收到的信息情况。本插件没有专门针对弱网环境下进行优化。因为作者认为这么凑合用其实是足够的，而且大多数情况下OpenCode端和飞书服务器的连接应该是稳定的，如果网络不稳定到插件都没法正常使用了，那本插件不能正常使用这个问题的优先级应该也不是最紧迫的了...用户可能会有更大的麻烦以至于必须先修复网络稳定性问题。

### 关于隐私

飞书会保证**飞书服务器**、**用户飞书客户端**，以及**飞书服务器**、**OpenCode端**两个连接之间存在独立的TLS加密。

按照飞书的用户协议所述，飞书服务器会获得并可查看所有的用户通信内容（通常是为了符合相关的法律法规）。

在不使用到飞书远程操作的情况下，建议在TUI中关闭该插件，以避免可能泄露不必要的信息或增大受到攻击的安全风险。

本插件自身没有任何额外遥测功能。

关于安全、非标准操作导致的风险、以及可能被攻击者利用的相关信息，参阅[安全分析报告](docs/安全分析报告.md)。

## 开发

```bash
bun install
bun run typecheck
bun test
```

本地联调时把 `opencode.jsonc` 的 `package` 指向本目录绝对路径，然后重启 OpenCode 服务。

> [!IMPORTANT]
> `scripts/probe-listen.ts` 会用同一个飞书应用再开一条长连接，并自动回复“收到：…”。联调完必须停掉它，否则消息可能被探针抢走，看起来像插件没有关闭。

- 服务端入口：`src/index.ts`
- 桥接核心：`src/hub.ts`
- 飞书接入：`src/feishu/`
- 卡片构造：`src/cards/`
- TUI 部分：`src/tui.tsx`
- RPC 契约：`src/rpc.ts`
- 版本变更：[CHANGELOG.md](./CHANGELOG.md)

## 许可证

[OpenCode-feishu-remote](https://github.com/NGC13009/OpenCode-feishu-remote)以 GNU General Public License v3.0发布.

[LICENSE](./LICENSE)

[NGC13009](https://github.com/NGC13009)
