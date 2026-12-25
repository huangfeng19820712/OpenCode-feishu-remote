/**
 * 飞书内置指令的说明元数据。
 * 总览帮助卡、`/help <指令名>` 详情卡与指令路由共用这一份来源，避免多处文案漂移。
 */
export interface BuiltinHelp {
  name: string
  aliases?: string[]
  /** 总览与详情中展示的用法。 */
  usage: string
  /** 总览里的一句话说明。 */
  summary: string
  /** 详情卡正文（Markdown 段落）。 */
  details: string[]
}

export const BUILTIN_HELP: BuiltinHelp[] = [
  {
    name: "status",
    usage: "/status",
    summary: "查看状态",
    details: [
      "发送一张状态卡：焦点会话、当前工作区、推送范围、插件与 OpenCode 版本、系统内存、活跃会话/工作区统计，以及本地 OpenCode 中未查看过的会话数量。",
      "状态卡同时显示思考内容展示与错误/警告提醒的当前开关。",
    ],
  },
  {
    name: "help",
    aliases: ["commands"],
    usage: "/help [指令名]",
    summary: "查看全部指令，或某条指令的详细说明",
    details: [
      "不带参数时列出全部飞书指令与当前项目的 OpenCode 服务端指令。",
      "带指令名时显示该指令的用法与说明，支持别名和唯一前缀，例如 `/help card`、`/help alerts`；也可以写成 `/help /card`。",
      "未知指令或前缀匹配多个指令时会给出提示或候选。",
    ],
  },
  {
    name: "sessions",
    aliases: ["session"],
    usage: "/sessions [all] [页码]",
    summary: "会话列表（默认当前工作区，/sessions all 为全部项目）",
    details: [
      "默认列出当前工作区的根会话，每页 10 个；`all` 改为列出全部项目，页码从 1 开始，省略时为第 1 页。",
      "列表卡片显示总数与页码，翻页会在原卡片上刷新，不发送新消息；`all` 只作用于这一次查询，不会写入状态。",
      "点「切换到」会切换焦点会话，并把当前工作区同步到该会话所在目录；也可以用 `/use` 切换。",
    ],
  },
  {
    name: "use",
    usage: "/use <序号|会话ID>",
    summary: "切换焦点会话",
    details: [
      "序号来自最近一次 `/sessions` 列表；也可以直接传会话 ID。",
      "切换后会把当前工作区同步到该会话所在目录，并补发一张状态卡。",
      "切换失败会返回「需要重新选择」卡片，给出工作区/会话恢复入口。",
    ],
  },
  {
    name: "new",
    usage: "/new [标题]",
    summary: "新建会话",
    details: [
      "在当前工作区新建会话并设为焦点；未选择工作区时会提示先用 `/workspace`、`/ls` 或 `/cd` 选择。",
      "可选的标题会作为新会话标题。",
    ],
  },
  {
    name: "cd",
    usage: "/cd <路径>",
    summary: "浏览该路径并确认工作区（不直接新建会话）",
    details: [
      "先打开该目录的确认卡片，列出已有会话；确认后才切换工作区、新建会话或打开已有会话。",
      "选择卡片 10 分钟无操作自动退出；选择期间只响应卡片按钮和 `/cancel`。",
      "路径支持绝对路径与相对当前工作区的路径。",
    ],
  },
  {
    name: "ls",
    usage: "/ls [路径]",
    summary: "浏览目录，确认后才打开工作区或新建会话",
    details: [
      "打开目录浏览器，只列出非隐藏子目录；可带起始路径，省略时从当前工作区开始。",
      "浏览与切换上级目录不会产生任何会话或工作区副作用；点确认后才会进入工作区确认卡片。",
    ],
  },
  {
    name: "workspace",
    usage: "/workspace [序号|路径|add 路径]",
    summary: "查看或切换工作区",
    details: [
      "不带参数：列出已知工作区卡片（含当前工作区标记）；按各目录最近会话的活跃时间倒序排列，相同则按路径字典序。",
      "带序号或路径：先进入该目录的确认卡片，确认后才切换工作区。",
      "`add <绝对路径>`：把目录加入全局工作区列表（状态文件 `workspaces`），不立即切换。",
      "当前工作区指针保存在状态文件 `workspaceDirectory`，切换焦点会话时会同步。",
    ],
  },
  {
    name: "agent",
    usage: "/agent [plan|build]",
    summary: "查看或切换 agent",
    details: [
      "不带参数：显示焦点会话当前 agent。",
      "带参数：切换焦点会话的 agent；修改由 OpenCode 会话保存，不是全局配置。",
    ],
  },
  {
    name: "model",
    aliases: ["models"],
    usage: "/model [provider/model|序号]",
    summary: "列出可用模型（最近使用优先），或按名称、provider/model、序号切换；别名 /models",
    details: [
      "不带参数：发送模型列表卡片，最近在 TUI 使用过的模型排在最前，每页最多 10 个；翻页在原卡片刷新。",
      "带参数：依次按列表序号、完整 `provider/model`、模型 ID、显示名解析并切换焦点会话模型；短名称命中多个时只列候选。",
      "切换结果由 OpenCode 会话保存，不是全局配置。",
    ],
  },
  {
    name: "stop",
    usage: "/stop",
    summary: "中断执行：停止当前会话的所有生成与工具调用",
    details: [
      "等价于在 TUI 中连按两次 Esc，停止焦点会话当前的生成与工具调用。",
      "不删除会话，也不改变焦点。",
    ],
  },
  {
    name: "cancel",
    usage: "/cancel",
    summary: "取消待处理的权限/提问请求，或退出工作区选择",
    details: [
      "有权限请求或提问等待处理时，取消该请求并让 AI 尝试继续处理。",
      "正在浏览/确认工作区时，`/cancel` 退出选择，不做任何工作区或会话改动。",
      "待处理的交互只保存在插件内存里，插件重启后不会保留登记。",
    ],
  },
  {
    name: "compact",
    usage: "/compact",
    summary: "压缩上下文",
    details: ["请求当前焦点会话压缩上下文，由 OpenCode 执行。"],
  },
  {
    name: "card",
    usage: "/card [progress|thinking|tools|expand [thinking|tools]] [on|off|auto]",
    summary: "过程卡、思考/执行内容与自动展开开关；不带参数查看当前状态",
    details: [
      "只影响插件渲染与推送，不改变 OpenCode 的推理、工具执行或结果通知。开关覆盖值写入状态文件，全局生效、插件重启后保留；`auto` 清除覆盖并重新跟随行为配置。",
      "**可设项**：",
      "- `progress`：是否发送过程卡。`off` 后不再新发，运行中也不再更新；已发出的卡片在本轮结束时仍会封口。跟随配置 `progress.enabled`。",
      "- `thinking`：过程卡是否展示「思考过程」面板。关闭只是不显示，不影响模型推理。跟随配置 `mirror.reasoning`。",
      "- `tools`：过程卡是否展示「执行过程」工具列表。关闭等价于把配置 `mirror.tools` 视为 `none`；开启时若配置为 `none` 会回落到默认粒度 `summary`。跟随配置 `mirror.tools`。",
      "- `thinkingExpanded`（`/card expand thinking`）：运行中思考面板是否自动展开。跟随配置 `mirror.reasoningExpanded`。运行结束后折叠由 `mirror.reasoningCollapseOnFinish` 控制（默认折叠，只能改配置）。",
      "- `toolsExpanded`（`/card expand tools`）：运行中执行面板是否自动展开。跟随配置 `mirror.toolsExpanded`。运行结束后固定折叠，无法保持展开。",
      "`/card expand` 不写面板时同时作用于两个展开项，也可以写 `all` / `全部`。取值支持 `on|off|auto` 及中文别名（开/关/自动/跟随），所有项支持唯一前缀。",
    ],
  },
  {
    name: "push",
    usage: "/push [focus|root|all|none|auto]",
    summary: "推送范围：仅焦点、所有根会话、全部会话或静音；auto 恢复行为配置",
    details: [
      "控制哪些会话的事件会被镜像到飞书：",
      "- `focus`（焦点/仅焦点/only）：只推送焦点会话；切换后会清理其它会话在插件内存中的进度与待处理交互，重新放开不回放历史。",
      "- `root`（根/根会话）：所有根会话，不限工作区，排除子代理。",
      "- `all`（全部/所有）：所有会话，包括子代理。",
      "- `none`（静音/不推送/off）：所有会话都不推送，飞书端只出不进——仍可发文本、用指令驱动会话，但收不到进度卡、结果与权限/提问提醒。",
      "- `auto`（自动/默认/跟随）：清除状态文件覆盖，跟随行为配置 `mirror.sessions`。",
      "覆盖值保存在状态文件 `mirrorSessions`，全局生效；支持中文取值与唯一前缀。",
    ],
  },
  {
    name: "history",
    usage: "/history",
    summary: "列出焦点会话的历史轮次摘要；过长时拆分多张卡片",
    details: [
      "读取焦点会话上下文，按轮次汇总用户输入与助手文本输出（不含思考与工具）；过长时按卡片预算拆成带页码的多张卡片。",
    ],
  },
  {
    name: "alert",
    aliases: ["alerts"],
    usage: "/alert [on|off]",
    summary: "切换插件运行时错误/警告是否投递到飞书（状态文件保存，默认开启）",
    details: [
      "只控制插件自身运行时异常/警告是否额外发到飞书：开启（默认）时除写本地日志外还会发「飞书远程发生错误」告警，相同错误按冷却时间去重。",
      "关闭后只写本地日志；状态保存在状态文件 `alertErrors`，只支持 `on|off` 与中文别名，没有 `auto`，也不跟随行为配置。",
      "它不影响 AI 任务执行失败的「错误卡」（由行为配置 `notifications.error` 控制），也不影响结果完成通知（`result.notify` / `notifications.complete`）或过程卡开关。",
    ],
  },
  {
    name: "rename",
    usage: "/rename <标题>",
    summary: "重命名会话",
    details: ["重命名当前焦点会话；标题由 OpenCode 会话保存。"],
  },
  {
    name: "remove",
    aliases: ["rm"],
    usage: "/remove",
    summary: "删除当前焦点会话并清空焦点（别名 /rm）",
    details: [
      "删除当前焦点会话，成功后清空焦点指针；不会自动选择下一个会话。",
      "没有焦点会话时会提示先用 `/sessions` 选择或用 `/new` 新建。",
    ],
  },
  {
    name: "answer",
    usage: "/answer <字段> <值>",
    summary: "回答结构化提问",
    details: [
      "兜底回答当前提问的某个字段，`字段` 为字段标识，`值` 为答案；一般直接在提问卡片上点选或点「自定义输入」即可。",
    ],
  },
  {
    name: "oc",
    usage: "/oc <指令> [参数]",
    summary: "执行 OpenCode 指令",
    details: [
      "强制把指令交给 OpenCode 服务端执行，用于与飞书内置指令同名（例如 `/oc help`）或明确要走服务端指令的场景。",
    ],
  },
]
