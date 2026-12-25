import type { Hub } from "../hub"
import type { IncomingMessage } from "../feishu/client"
import type { CardOptionKey, MirrorScope } from "../state"
import { MIRROR_SCOPE_LABELS } from "../state"
import { BUILTIN_HELP } from "../help"
import { commandEchoText, type CommandEcho } from "./format"
import { errorMessage } from "../log"

function reply(hub: Hub, echo: CommandEcho, text: string): Promise<boolean> {
  return hub.sendText(`${commandEchoText(echo)}\n\n${text}`)
}

/** 会改变焦点或工作区的指令；失败时统一走 Hub 的“需要重新选择”出口。 */
const TARGET_COMMANDS = new Set(["use", "new", "cd", "ls", "workspace"])

interface BuiltinCommand {
  name: string
  aliases?: string[]
}

/** 飞书内置指令与别名；别名与主名视为同一条指令，前缀匹配不会把二者判成冲突。 */
const BUILTIN_COMMANDS: BuiltinCommand[] = BUILTIN_HELP.map((command) => ({
  name: command.name,
  aliases: command.aliases,
}))

type CardMode = "on" | "off" | "auto"

/** 过程卡开关的展示顺序与名称；顺序与状态文件的含义无关。 */
const CARD_OPTION_LABELS: Record<CardOptionKey, string> = {
  progress: "过程卡",
  thinking: "思考内容",
  tools: "执行过程",
  thinkingExpanded: "自动展开·思考",
  toolsExpanded: "自动展开·执行",
}

const CARD_MODE_ALIASES: Record<string, CardMode> = {
  on: "on",
  开: "on",
  开启: "on",
  true: "on",
  1: "on",
  off: "off",
  关: "off",
  关闭: "off",
  false: "off",
  0: "off",
  auto: "auto",
  default: "auto",
  自动: "auto",
  跟随: "auto",
}

/** /card 可单独指定的开关项；expand 再带一层面板参数。 */
type CardTarget = "progress" | "thinking" | "tools" | "expand"

const CARD_TARGET_ALIASES: Record<string, CardTarget> = {
  progress: "progress",
  过程卡: "progress",
  thinking: "thinking",
  reasoning: "thinking",
  思考: "thinking",
  tools: "tools",
  tool: "tools",
  exec: "tools",
  执行: "tools",
  expand: "expand",
  展开: "expand",
}

const CARD_TARGET_KEYS: Record<CardTarget, CardOptionKey[]> = {
  progress: ["progress"],
  thinking: ["thinking"],
  tools: ["tools"],
  expand: ["thinkingExpanded", "toolsExpanded"],
}

/** /card expand 的面板；省略时作用于全部面板。 */
type ExpandPanel = "all" | "thinking" | "tools"

const EXPAND_PANEL_ALIASES: Record<string, ExpandPanel> = {
  all: "all",
  both: "all",
  全部: "all",
  thinking: "thinking",
  reasoning: "thinking",
  思考: "thinking",
  tools: "tools",
  tool: "tools",
  exec: "tools",
  执行: "tools",
}

const EXPAND_PANEL_KEYS: Record<ExpandPanel, CardOptionKey[]> = {
  all: ["thinkingExpanded", "toolsExpanded"],
  thinking: ["thinkingExpanded"],
  tools: ["toolsExpanded"],
}

const CARD_USAGE = "用法：/card [progress|thinking|tools|expand [thinking|tools]] [on|off|auto]"

type PushMode = MirrorScope | "auto"

/** /push 的取值别名；auto 清除状态文件覆盖，重新跟随行为配置。 */
const PUSH_ALIASES: Record<string, PushMode> = {
  focus: "focus",
  焦点: "focus",
  仅焦点: "focus",
  only: "focus",
  root: "root",
  根: "root",
  根会话: "root",
  all: "all",
  全部: "all",
  所有: "all",
  none: "none",
  静音: "none",
  不推送: "none",
  off: "none",
  关: "none",
  auto: "auto",
  default: "auto",
  自动: "auto",
  跟随: "auto",
}

/** /sessions 的「全部项目」开关。 */
const SESSIONS_ALL_ALIASES: Record<string, true> = {
  all: true,
  全部: true,
  所有: true,
}

const PUSH_USAGE = "用法：/push [focus|root|all|none|auto]"

/** /alert 的取分别名；关闭后错误仍完整写入本地日志。 */
const ALERT_MODE_ALIASES: Record<string, boolean> = {
  on: true,
  开: true,
  开启: true,
  true: true,
  1: true,
  off: false,
  关: false,
  关闭: false,
  false: false,
  0: false,
}

const ALERT_MODE_GROUPS = groupTokens(ALERT_MODE_ALIASES)

const ALERT_USAGE = "用法：/alert [on|off]"

interface TokenGroup<T> {
  /** 归一化后的取值。 */
  value: T
  /** 该取值的全部写法；第一个用于回显与候选提示。 */
  tokens: string[]
}

type TokenResolution<T> =
  | { status: "ok"; value: T; display: string }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "none" }

/** 把「写法 → 取值」的别名表按取值聚合；同一个取值的多种写法不会互相判成歧义。 */
function groupTokens<T>(aliases: Record<string, T>): TokenGroup<T>[] {
  const groups = new Map<T, string[]>()
  for (const [token, value] of Object.entries(aliases)) {
    groups.set(value, [...(groups.get(value) ?? []), token])
  }
  return [...groups].map(([value, tokens]) => ({ value, tokens }))
}

const CARD_MODE_GROUPS = groupTokens(CARD_MODE_ALIASES)
const CARD_TARGET_GROUPS = groupTokens(CARD_TARGET_ALIASES)
const EXPAND_PANEL_GROUPS = groupTokens(EXPAND_PANEL_ALIASES)
const PUSH_GROUPS = groupTokens(PUSH_ALIASES)
const SESSIONS_ALL_GROUPS = groupTokens(SESSIONS_ALL_ALIASES)

/**
 * 取值（子指令）解析：先精确匹配，再按唯一前缀匹配。
 * 与指令名解析同一套规则，例如 /push f 等价于 /push focus。
 */
function resolveToken<T>(typed: string, groups: TokenGroup<T>[]): TokenResolution<T> {
  const input = typed.toLowerCase()
  if (!input) return { status: "none" }

  for (const group of groups) {
    const token = group.tokens.find((item) => item.toLowerCase() === input)
    if (token) return { status: "ok", value: group.value, display: token }
  }

  const matched = groups.filter((group) => group.tokens.some((item) => item.toLowerCase().startsWith(input)))
  if (matched.length === 0) return { status: "none" }
  if (matched.length > 1) {
    return { status: "ambiguous", candidates: matched.map((group) => group.tokens[0]!) }
  }

  const group = matched[0]!
  const token = group.tokens.find((item) => item.toLowerCase().startsWith(input)) ?? group.tokens[0]!
  return { status: "ok", value: group.value, display: token }
}

function pushSummary(hub: Hub): string {
  const scope = hub.pushScope()
  const source = scope.overridden ? "状态文件覆盖" : "跟随行为配置"
  return [
    `- 推送范围：${MIRROR_SCOPE_LABELS[scope.value]}（${source}）`,
    "- 切到仅焦点后，其它会话的进度与待处理交互会从插件内存中清除；重新放开只接收新事件，不补发历史。",
  ].join("\n")
}

function alertSummary(hub: Hub): string {
  return [
    `- 错误/警告提醒：${hub.errorAlerts() ? "已开启" : "已关闭"}（状态文件保存）`,
    "- 开启后，运行时异常和告警会投递到飞书；关闭后仅写入本地日志，重复错误会按冷却时间去重。",
  ].join("\n")
}

type CardSetting =
  | { kind: "show" }
  | { kind: "set"; targets: CardOptionKey[]; mode: CardMode }
  | { kind: "error"; message: string }

/** 解析 /card 的参数；省略全部参数表示只查看当前开关。 */
function parseCardSetting(arg: string): CardSetting {
  const tokens = arg
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => token.toLowerCase())
  if (tokens.length === 0) return { kind: "show" }

  // 开关值可能出现在任意位置（/card thinking on、/card on thinking），先把它摘出来。
  // 精确命中优先于前缀命中，否则 /card t on 会先被 "t → true" 抢走开关值。
  const exactMode = tokens.findIndex((token) => CARD_MODE_ALIASES[token] !== undefined)
  let mode: CardMode | undefined
  let modeIndex = -1
  if (exactMode >= 0) {
    mode = CARD_MODE_ALIASES[tokens[exactMode]!]
    modeIndex = exactMode
  } else {
    for (let index = 0; index < tokens.length; index += 1) {
      const resolution = resolveToken(tokens[index]!, CARD_MODE_GROUPS)
      if (resolution.status === "ok") {
        mode = resolution.value
        modeIndex = index
        break
      }
      if (resolution.status === "ambiguous") {
        return { kind: "error", message: `开关值 ${tokens[index]} 匹配多个取值：${resolution.candidates.join("、")}` }
      }
    }
  }
  if (mode === undefined) return { kind: "error", message: "缺少开关值" }

  const rest = tokens.filter((_, index) => index !== modeIndex)
  if (rest.length === 0) return { kind: "error", message: "缺少开关项" }

  // /card expand [thinking|tools|all] ...：不指定面板时同时作用于两个面板。
  const target = resolveToken(rest[0]!, CARD_TARGET_GROUPS)
  if (target.status === "ambiguous") {
    return { kind: "error", message: `开关 ${rest[0]} 匹配多个取值：${target.candidates.join("、")}` }
  }
  if (target.status === "none") return { kind: "error", message: `未知的开关：${rest[0]}` }

  if (target.value === "expand") {
    const panels = rest.slice(1)
    if (panels.length === 0) return { kind: "set", targets: CARD_TARGET_KEYS.expand, mode }
    const targets = new Set<CardOptionKey>()
    for (const panel of panels) {
      const resolution = resolveToken(panel, EXPAND_PANEL_GROUPS)
      if (resolution.status === "ambiguous") {
        return { kind: "error", message: `面板 ${panel} 匹配多个取值：${resolution.candidates.join("、")}` }
      }
      if (resolution.status === "none") return { kind: "error", message: `未知的面板：${panel}` }
      for (const key of EXPAND_PANEL_KEYS[resolution.value]) targets.add(key)
    }
    return { kind: "set", targets: [...targets], mode }
  }

  if (rest.length !== 1) return { kind: "error", message: `未知的开关：${rest.join(" ")}` }
  return { kind: "set", targets: CARD_TARGET_KEYS[target.value], mode }
}

function cardSummary(hub: Hub): string {
  return (Object.keys(CARD_OPTION_LABELS) as CardOptionKey[])
    .map((key) => {
      const option = hub.cardOption(key)
      const source = option.overridden ? "状态文件覆盖" : "跟随行为配置"
      return `- ${CARD_OPTION_LABELS[key]}：${option.value ? "已开启" : "已关闭"}（${source}）`
    })
    .join("\n")
}

export interface ParsedCommand {
  /** 用户输入里的指令名，已转小写。 */
  name: string
  /** 指令名之后的参数，已去除首尾空白。 */
  arg: string
}

/** 解析 `/name args`；不是斜杠指令时返回 undefined。 */
export function parseCommand(raw: string): ParsedCommand | undefined {
  const match = /^\/([^\s]+)\s*([\s\S]*)$/.exec(raw.trim())
  if (!match) return undefined
  return { name: (match[1] ?? "").toLowerCase(), arg: (match[2] ?? "").trim() }
}

export interface CommandMatch {
  /** 派发用的规范名。 */
  name: string
  /** 回显给用户的指令名；精确命中别名时保留用户写法。 */
  display: string
  /** 用户输入的原始指令名。 */
  typed: string
}

export type CommandResolution =
  | { status: "ok"; match: CommandMatch }
  | { status: "ambiguous"; typed: string; candidates: string[] }
  | { status: "none" }

interface CommandGroup {
  name: string
  display: string
  tokens: string[]
}

/**
 * 先精确匹配，再按唯一前缀匹配；内置指令与当前项目的 OpenCode 指令一起参与候选。
 * 别名与主名属于同一条指令，唯一命中别名前缀时按主名派发。
 */
export function resolveCommandName(typed: string, nativeNames: string[] = []): CommandResolution {
  const input = typed.toLowerCase()
  if (!input) return { status: "none" }
  const groups: CommandGroup[] = BUILTIN_COMMANDS.map((command) => ({
    name: command.name,
    display: command.name,
    tokens: [command.name, ...(command.aliases ?? [])],
  }))
  for (const name of nativeNames) {
    if (!name.trim()) continue
    const lower = name.toLowerCase()
    // 与内置指令（含别名）同名时仍走内置分支，保留“同名用 /oc”的语义。
    if (groups.some((group) => group.tokens.some((token) => token.toLowerCase() === lower))) continue
    groups.push({ name: lower, display: name, tokens: [name] })
  }

  for (const group of groups) {
    const token = group.tokens.find((item) => item.toLowerCase() === input)
    if (token) return { status: "ok", match: { name: group.name, display: token, typed } }
  }

  const matched = groups.filter((group) => group.tokens.some((token) => token.toLowerCase().startsWith(input)))
  if (matched.length === 0) return { status: "none" }
  if (matched.length > 1) {
    return { status: "ambiguous", typed, candidates: matched.map((group) => group.display) }
  }
  const group = matched[0]!
  // 命中别名前缀时回显用户实际补全出来的写法；同时命中主名时以主名为准。
  const token = group.tokens.find((item) => item.toLowerCase().startsWith(input)) ?? group.display
  return { status: "ok", match: { name: group.name, display: token, typed } }
}

/** 飞书斜杠指令入口；返回后由 hub 决定是否继续处理。 */
export async function handleCommand(hub: Hub, raw: string, _message: IncomingMessage): Promise<void> {
  const parsed = parseCommand(raw)
  if (!parsed) return
  const nativeCommands = await hub.listCommands()
  const resolution = resolveCommandName(parsed.name, nativeCommands.map((command) => command.name))
  if (resolution.status === "none") {
    await hub.sendText(`未知指令：/${parsed.name}。发送 /help 查看全部指令。`)
    return
  }
  if (resolution.status === "ambiguous") {
    const candidates = resolution.candidates.map((name) => `/${name}`).join("、")
    await hub.sendText(`指令 /${parsed.name} 匹配多个指令：${candidates}。请补全更多字符，或发送 /help 查看全部指令。`)
    return
  }

  const { name, display, typed } = resolution.match
  const arg = parsed.arg
  const echo: CommandEcho = { name: display, typed }

  try {
    switch (name) {
      case "status": {
        await hub.sendStatus({ command: echo })
        return
      }
      case "help": {
        const raw = arg.trim()
        if (!raw) {
          await hub.sendHelp(echo)
          return
        }
        const token = raw.split(/\s+/)[0]!.replace(/^\/+/, "").toLowerCase()
        if (!token) {
          await reply(hub, echo, "用法：/help [指令名]")
          return
        }
        const resolution = resolveCommandName(token, nativeCommands.map((command) => command.name))
        if (resolution.status === "none") {
          await reply(hub, echo, `未知指令：/${token}。发送 /help 查看全部指令。`)
          return
        }
        if (resolution.status === "ambiguous") {
          const candidates = resolution.candidates.map((name) => `/${name}`).join("、")
          await reply(hub, echo, `指令 /${token} 匹配多个指令：${candidates}。请补全更多字符。`)
          return
        }
        await hub.sendHelp(echo, resolution.match.name)
        return
      }
      case "oc": {
        const index = arg.indexOf(" ")
        const command = index > 0 ? arg.slice(0, index) : arg
        const rest = index > 0 ? arg.slice(index + 1).trim() : ""
        if (!command) {
          await reply(hub, echo, "用法：/oc <OpenCode 指令> [参数]")
          return
        }
        await hub.runCommand(command, rest)
        await reply(hub, echo, "OpenCode 指令已提交。")
        return
      }
      case "sessions": {
        const tokens = arg.split(/\s+/).filter(Boolean)
        let all = false
        let pageToken: string | undefined
        for (const token of tokens) {
          if (resolveToken(token, SESSIONS_ALL_GROUPS).status === "ok") all = true
          else pageToken ??= token
        }
        const page = pageToken ? Number.parseInt(pageToken, 10) : Number.NaN
        await hub.sendSessions(Number.isFinite(page) && page > 0 ? page - 1 : 0, all, echo)
        return
      }
      case "use": {
        if (!arg) {
          await reply(hub, echo, "用法：/use <序号|会话ID>")
          return
        }
        if (hub.cachedSessions().length === 0) await hub.listSessions(0)
        const sessionID = hub.resolveSessionRef(arg)
        if (!sessionID) {
          await reply(hub, echo, `找不到会话：${arg}`)
          return
        }
        await hub.setFocus(sessionID)
        await reply(hub, echo, "已切换焦点会话。")
        return
      }
      case "new": {
        const sessionID = await hub.createSession(arg || undefined)
        await reply(hub, echo, `已新建并切换到会话 ${sessionID}。`)
        return
      }
      case "cd": {
        if (!arg) {
          await reply(hub, echo, "用法：/cd <绝对路径|相对路径>")
          return
        }
        await hub.openWorkspaceConfirm(arg, echo)
        await reply(hub, echo, "已打开该目录的确认卡片：确认历史后才会切换工作区或新建会话。")
        return
      }
      case "ls": {
        await hub.openDirectoryBrowser(arg || undefined, echo)
        return
      }
      case "workspace": {
        if (!arg) {
          await hub.sendWorkspaces(echo)
          return
        }
        if (arg.startsWith("add ")) {
          const directory = arg.slice(4).trim()
          await hub.addWorkspace(directory)
          await hub.sendWorkspaces(echo)
          return
        }
        const list = await hub.listWorkspaces()
        const index = Number.parseInt(arg, 10)
        const directory = Number.isInteger(index) && index > 0 && index <= list.length ? list[index - 1] : arg
        if (!directory) {
          await reply(hub, echo, "找不到工作区。")
          return
        }
        await hub.openWorkspaceConfirm(directory, echo)
        await reply(hub, echo, "已打开该目录的确认卡片：确认历史后才会切换工作区或新建会话。")
        return
      }
      case "agent": {
        if (!arg) {
          const focus = hub.focusSessionID()
          const info = focus ? await hub.getSessionInfo(focus) : undefined
          await reply(hub, echo, `当前 agent：${info?.agent ?? "未知"}。用法：/agent plan|build`)
          return
        }
        await hub.switchAgent(arg)
        await reply(hub, echo, `已切换到 agent ${arg}。`)
        return
      }
      case "model": {
        if (!arg) {
          await hub.sendModels(0, echo)
          return
        }
        const model = await hub.switchModel(arg)
        const name = model.name && model.name !== model.id ? `（${model.name}）` : ""
        await reply(hub, echo, `已切换到模型 ${model.providerID}/${model.id}${name}。`)
        return
      }
      case "stop": {
        await hub.interrupt()
        await reply(hub, echo, "已请求中断当前会话。")
        return
      }
      case "cancel": {
        await reply(hub, echo, await hub.cancelInteractions())
        return
      }
      case "card": {
        const setting = parseCardSetting(arg)
        if (setting.kind === "error") {
          await reply(hub, echo, `${setting.message}。\n\n${CARD_USAGE}`)
          return
        }
        if (setting.kind === "show") {
          await reply(hub, echo, `${cardSummary(hub)}\n\n${CARD_USAGE}`)
          return
        }
        for (const target of setting.targets) hub.setCardOption(target, setting.mode)
        const labels = setting.targets.map((target) => CARD_OPTION_LABELS[target]).join("、")
        await reply(hub, echo, `已更新 ${labels}。\n\n${cardSummary(hub)}`)
        return
      }
      case "push": {
        const token = arg.trim().toLowerCase()
        if (!token) {
          await reply(hub, echo, `${pushSummary(hub)}\n\n${PUSH_USAGE}`)
          return
        }
        const resolution = resolveToken(token, PUSH_GROUPS)
        if (resolution.status !== "ok") {
          const detail = resolution.status === "ambiguous"
            ? `推送范围 ${arg} 匹配多个取值：${resolution.candidates.join("、")}`
            : `未知的推送范围：${arg}`
          await reply(hub, echo, `${detail}\n\n${PUSH_USAGE}`)
          return
        }
        hub.setPushScope(resolution.value)
        await reply(hub, echo, `已更新推送范围。\n\n${pushSummary(hub)}`)
        return
      }
      case "history": {
        await hub.sendHistory(echo)
        return
      }
      case "alert": {
        const token = arg.trim().toLowerCase()
        if (!token) {
          await reply(hub, echo, `${alertSummary(hub)}\n\n${ALERT_USAGE}`)
          return
        }
        const resolution = resolveToken(token, ALERT_MODE_GROUPS)
        if (resolution.status !== "ok") {
          const detail = resolution.status === "ambiguous"
            ? `开关值 ${arg} 匹配多个取值：${resolution.candidates.join("、")}`
            : `未知的开关值：${arg}`
          await reply(hub, echo, `${detail}\n\n${ALERT_USAGE}`)
          return
        }
        hub.setErrorAlerts(resolution.value)
        await reply(hub, echo, `已更新错误/警告提醒。\n\n${alertSummary(hub)}`)
        return
      }
      case "compact": {
        await hub.compact()
        await reply(hub, echo, "已请求压缩上下文。")
        return
      }
      case "rename": {
        if (!arg) {
          await reply(hub, echo, "用法：/rename <新标题>")
          return
        }
        await hub.rename(arg)
        await reply(hub, echo, "已重命名。")
        return
      }
      case "remove": {
        const removed = await hub.removeFocusSession()
        await reply(hub, echo, `已删除焦点会话：${removed.title}\n\n已清空焦点，请用 /sessions 选择会话，或用 /new 新建。`)
        return
      }
      case "answer": {
        const index = arg.indexOf(" ")
        if (index <= 0) {
          await reply(hub, echo, "用法：/answer <字段> <值>")
          return
        }
        await hub.answerByKey(arg.slice(0, index), arg.slice(index + 1).trim(), echo)
        return
      }
      default: {
        const native = await hub.findCommand(name)
        if (native) {
          await hub.runCommand(native.name, arg)
          await reply(hub, echo, "OpenCode 指令已提交。")
          return
        }
        await hub.sendText(`未知指令：/${parsed.name}。发送 /help 查看全部指令。`)
        return
      }
    }
  } catch (error) {
    if (TARGET_COMMANDS.has(name)) {
      await hub.reportTargetFailure({ reason: `指令 /${name} 未完成`, detail: errorMessage(error), command: echo })
      return
    }
    await reply(hub, echo, `指令执行失败：${errorMessage(error)}`)
  }
}
