import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { logWarn } from "./log"
import { statePath } from "./paths"

/** 状态文件中可覆盖的过程卡开关；未设置时跟随行为配置。 */
export const CARD_OPTION_KEYS = ["progress", "thinking", "tools", "thinkingExpanded", "toolsExpanded"] as const
export type CardOptionKey = (typeof CARD_OPTION_KEYS)[number]

/** 推送范围：仅焦点、所有根会话、所有会话、静默不推送；未设置时跟随行为配置。 */
export const MIRROR_SCOPES = ["focus", "root", "all", "none"] as const
export type MirrorScope = (typeof MIRROR_SCOPES)[number]
export const MIRROR_SCOPE_LABELS: Record<MirrorScope, string> = {
  focus: "仅焦点会话",
  root: "所有根会话",
  all: "所有会话（含子代理）",
  none: "不推送（静音）",
}

export interface RemoteState {
  schemaVersion: 1
  enabled: boolean
  focusSessionID?: string
  workspaceDirectory?: string
  lastChatId?: string
  /** 首次收到私聊消息后缓存的本应用 open_id。 */
  receiverOpenId?: string
  /** 缓存 open_id 与 chat_id 所属的应用；换 appId 后这些值必须失效。 */
  receiverAppId?: string
  /** 用户手动添加的工作区目录。 */
  workspaces: string[]
  /** 推送范围覆盖；未设置时跟随行为配置。 */
  mirrorSessions?: MirrorScope
  /** 是否发送过程卡；未设置时跟随行为配置。 */
  progress?: boolean
  /** 过程卡是否展示思考；未设置时跟随行为配置。 */
  thinking?: boolean
  /** 过程卡是否展示执行过程；未设置时跟随行为配置。 */
  tools?: boolean
  /** 运行中思考面板是否展开；未设置时跟随行为配置。 */
  thinkingExpanded?: boolean
  /** 运行中执行面板是否展开；未设置时跟随行为配置。 */
  toolsExpanded?: boolean
  /** 是否将运行时错误/警告投递到飞书；缺省开启。 */
  alertErrors?: boolean
  updatedAt: number
}

export const DEFAULT_STATE: RemoteState = {
  schemaVersion: 1,
  enabled: true,
  alertErrors: true,
  workspaces: [],
  updatedAt: 0,
}

function normalize(raw: unknown): RemoteState {
  if (typeof raw !== "object" || raw === null) return { ...DEFAULT_STATE, workspaces: [] }
  const value = raw as Record<string, unknown>
  const workspaces = Array.isArray(value.workspaces)
    ? value.workspaces.filter((item): item is string => typeof item === "string" && item.length > 0)
    : []
  const optional = (key: string): string | undefined =>
    typeof value[key] === "string" && (value[key] as string).length > 0 ? (value[key] as string) : undefined
  const optionalBool = (key: string): boolean | undefined =>
    typeof value[key] === "boolean" ? (value[key] as boolean) : undefined
  const optionalScope = (key: string): MirrorScope | undefined =>
    typeof value[key] === "string" && (MIRROR_SCOPES as readonly string[]).includes(value[key] as string)
      ? (value[key] as MirrorScope)
      : undefined

  return {
    schemaVersion: 1,
    enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULT_STATE.enabled,
    focusSessionID: optional("focusSessionID"),
    workspaceDirectory: optional("workspaceDirectory"),
    lastChatId: optional("lastChatId"),
    receiverOpenId: optional("receiverOpenId"),
    receiverAppId: optional("receiverAppId"),
    mirrorSessions: optionalScope("mirrorSessions"),
    progress: optionalBool("progress"),
    thinking: optionalBool("thinking"),
    tools: optionalBool("tools"),
    thinkingExpanded: optionalBool("thinkingExpanded"),
    toolsExpanded: optionalBool("toolsExpanded"),
    alertErrors: optionalBool("alertErrors") ?? true,
    workspaces: [...new Set(workspaces)],
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
  }
}

export function readState(): RemoteState {
  const path = statePath()
  if (!existsSync(path)) return { ...DEFAULT_STATE, workspaces: [] }
  try {
    return normalize(JSON.parse(readFileSync(path, "utf8")))
  } catch (error) {
    logWarn(`状态文件读取失败，按默认值处理：${path}`, error)
    return { ...DEFAULT_STATE, workspaces: [] }
  }
}

export function writeState(next: RemoteState): RemoteState {
  const path = statePath()
  const value: RemoteState = { ...next, schemaVersion: 1, updatedAt: Date.now() }
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8")
  renameSync(temporary, path)
  return value
}

export function updateState(patch: Partial<RemoteState>): RemoteState {
  const current = readState()
  return writeState({ ...current, ...patch })
}
