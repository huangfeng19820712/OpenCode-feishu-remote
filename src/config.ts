import { existsSync, readFileSync, statSync } from "node:fs"
import { configPath } from "./paths"

export interface RemoteConfig {
  /** 镜像哪些会话的消息：仅焦点、所有根会话、所有会话（含子代理）。 */
  mirror: {
    sessions: "focus" | "root" | "all" | "none"
    /** 本地 TUI 的输入是否也发到飞书。 */
    localUserMessages: boolean
    /** 过程卡是否展示思考。 */
    reasoning: boolean
    /** 过程卡思考区最多展示多少行，超出只保留尾部。 */
    reasoningMaxLines: number
    /** 运行中是否展开思考面板。 */
    reasoningExpanded: boolean
    /** 思考结束后是否自动折叠。 */
    reasoningCollapseOnFinish: boolean
    /** 工具展示粒度。 */
    tools: "none" | "name" | "summary" | "full"
    /** 运行中是否展开执行面板。 */
    toolsExpanded: boolean
    /** 单个工具输出摘要的最大字符数。 */
    toolOutputMaxChars: number
    /** 过程卡最多保留多少条工具记录。 */
    toolMaxItems: number
    /** 过程卡正文区最大字符数。 */
    textMaxChars: number
  }
  result: {
    /** 完成后是否单独发一条结果消息。 */
    notify: boolean
    mode: "card" | "text"
    maxChars: number
    includeUsage: boolean
  }
  notifications: {
    permission: boolean
    question: boolean
    complete: boolean
    error: boolean
    plan: boolean
    interrupted: boolean
    sessionCreated: boolean
    /** 父会话等待后台子任务时，过程卡是否显示「⚪ 子任务运行中」；默认只保持运行中且不发送暂停文案。 */
    subagentRunning: boolean
    /** 长连接建立后发一条“已连接”提示。 */
    connect: boolean
    /** 关闭桥接前发一条“已关闭”提示。 */
    disconnect: boolean
  }
  reaction: {
    /** 收到飞书消息后先给消息加一个表情，处理结束后取消。 */
    enabled: boolean
    /** 表情类型，取飞书的 emoji_type，例如 Typing。 */
    emoji: string
  }
  media: {
    uploadDir: string
    maxDownloadMb: number
  }
  chat: {
    /** 只响应私聊；群聊一律忽略。 */
    dmOnly: boolean
  }
  progress: {
    enabled: boolean
    /** 过程卡最小更新间隔（毫秒）。 */
    intervalMs: number
  }
  commands: {
    enabled: boolean
  }
}

export const DEFAULT_CONFIG: RemoteConfig = {
  mirror: {
    sessions: "root",
    localUserMessages: true,
    reasoning: true,
    reasoningMaxLines: 12,
    reasoningExpanded: true,
    reasoningCollapseOnFinish: true,
    tools: "summary",
    toolsExpanded: true,
    toolOutputMaxChars: 600,
    toolMaxItems: 20,
    textMaxChars: 1200,
  },
  result: {
    notify: true,
    mode: "card",
    maxChars: 3500,
    includeUsage: true,
  },
  notifications: {
    permission: true,
    question: true,
    complete: true,
    error: true,
    plan: true,
    interrupted: true,
    sessionCreated: false,
    subagentRunning: false,
    connect: true,
    disconnect: true,
  },
  reaction: {
    enabled: true,
    emoji: "Typing",
  },
  media: {
    uploadDir: ".temp/feishu",
    maxDownloadMb: 20,
  },
  chat: {
    dmOnly: true,
  },
  progress: {
    enabled: true,
    intervalMs: 1200,
  },
  commands: {
    enabled: true,
  },
}

export interface ReadConfigResult {
  config: RemoteConfig
  path: string
  error?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function int(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

export function mergeConfig(input: unknown): RemoteConfig {
  const source = isRecord(input) ? input : {}
  const mirror = isRecord(source.mirror) ? source.mirror : {}
  const result = isRecord(source.result) ? source.result : {}
  const notifications = isRecord(source.notifications) ? source.notifications : {}
  const media = isRecord(source.media) ? source.media : {}
  const chat = isRecord(source.chat) ? source.chat : {}
  const progress = isRecord(source.progress) ? source.progress : {}
  const commands = isRecord(source.commands) ? source.commands : {}
  const reaction = isRecord(source.reaction) ? source.reaction : {}
  const d = DEFAULT_CONFIG

  return {
    mirror: {
      sessions: oneOf(mirror.sessions, ["focus", "root", "all", "none"] as const, d.mirror.sessions),
      localUserMessages: bool(mirror.localUserMessages, d.mirror.localUserMessages),
      reasoning: bool(mirror.reasoning, d.mirror.reasoning),
      reasoningMaxLines: int(mirror.reasoningMaxLines, d.mirror.reasoningMaxLines, 1, 200),
      reasoningExpanded: bool(mirror.reasoningExpanded, d.mirror.reasoningExpanded),
      reasoningCollapseOnFinish: bool(mirror.reasoningCollapseOnFinish, d.mirror.reasoningCollapseOnFinish),
      tools: oneOf(mirror.tools, ["none", "name", "summary", "full"] as const, d.mirror.tools),
      toolsExpanded: bool(mirror.toolsExpanded, d.mirror.toolsExpanded),
      toolOutputMaxChars: int(mirror.toolOutputMaxChars, d.mirror.toolOutputMaxChars, 0, 20000),
      toolMaxItems: int(mirror.toolMaxItems, d.mirror.toolMaxItems, 1, 100),
      textMaxChars: int(mirror.textMaxChars, d.mirror.textMaxChars, 100, 20000),
    },
    result: {
      notify: bool(result.notify, d.result.notify),
      mode: oneOf(result.mode, ["card", "text"] as const, d.result.mode),
      maxChars: int(result.maxChars, d.result.maxChars, 100, 30000),
      includeUsage: bool(result.includeUsage, d.result.includeUsage),
    },
    notifications: {
      permission: bool(notifications.permission, d.notifications.permission),
      question: bool(notifications.question, d.notifications.question),
      complete: bool(notifications.complete, d.notifications.complete),
      error: bool(notifications.error, d.notifications.error),
      plan: bool(notifications.plan, d.notifications.plan),
      interrupted: bool(notifications.interrupted, d.notifications.interrupted),
      sessionCreated: bool(notifications.sessionCreated, d.notifications.sessionCreated),
      subagentRunning: bool(notifications.subagentRunning, d.notifications.subagentRunning),
      connect: bool(notifications.connect, d.notifications.connect),
      disconnect: bool(notifications.disconnect, d.notifications.disconnect),
    },
    reaction: {
      enabled: bool(reaction.enabled, d.reaction.enabled),
      emoji: str(reaction.emoji, d.reaction.emoji),
    },
    media: {
      uploadDir: str(media.uploadDir, d.media.uploadDir),
      maxDownloadMb: int(media.maxDownloadMb, d.media.maxDownloadMb, 1, 100),
    },
    chat: {
      dmOnly: bool(chat.dmOnly, d.chat.dmOnly),
    },
    progress: {
      enabled: bool(progress.enabled, d.progress.enabled),
      intervalMs: int(progress.intervalMs, d.progress.intervalMs, 300, 10000),
    },
    commands: {
      enabled: bool(commands.enabled, d.commands.enabled),
    },
  }
}

let cache: { at: number; mtime: number; result: ReadConfigResult } | undefined

/** 读取行为配置；按 mtime 缓存一秒，避免每条事件都读盘。 */
export function readConfig(): ReadConfigResult {
  const path = configPath()
  const now = Date.now()
  if (cache && now - cache.at < 1000) return cache.result

  let mtime = 0
  try {
    mtime = existsSync(path) ? statSync(path).mtimeMs : 0
  } catch {
    mtime = 0
  }
  if (cache && cache.mtime === mtime && now - cache.at < 5000) {
    return cache.result
  }

  let result: ReadConfigResult
  if (!existsSync(path)) {
    result = { config: DEFAULT_CONFIG, path }
  } else {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
      result = { config: mergeConfig(parsed), path }
    } catch (error) {
      result = {
        config: DEFAULT_CONFIG,
        path,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  cache = { at: now, mtime, result }
  return result
}

export function resetConfigCache(): void {
  cache = undefined
}
