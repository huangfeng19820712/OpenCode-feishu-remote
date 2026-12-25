import { existsSync, readFileSync } from "node:fs"
import { secretsPath } from "./paths"

export type ReceiverType = "auto" | "open_id" | "user_id" | "union_id" | "email" | "chat_id"

export interface PluginOptions {
  appId: string
  appSecret: string
  receiverId: string
  receiverType: ReceiverType
  baseUrl: string
  logLevel: "error" | "warn" | "info" | "debug" | "trace"
}

export type ParseOptionsResult = { ok: true; options: PluginOptions } | { ok: false; error: string }

export type LoadOptionsResult =
  | { ok: true; options: PluginOptions; path: string }
  | { ok: false; error: string; path: string }

const RECEIVER_TYPES: readonly ReceiverType[] = ["auto", "open_id", "user_id", "union_id", "email", "chat_id"]

/** 独立凭据文件负责的字段，opencode.jsonc 的同名字段只作向后兼容的兜底。 */
const SECRET_KEYS = ["appId", "appSecret", "receiverId", "receiverType", "logLevel"] as const

/** 按接收者 ID 的常见前缀推断类型，减少手填 receiverType 的错误。空 ID 表示引导模式（采纳首个私聊发送者）。 */
export function inferReceiverType(receiverId: string): ReceiverType {
  if (receiverId.length === 0) return "auto"
  if (receiverId.startsWith("oc_")) return "chat_id"
  if (receiverId.startsWith("ou_")) return "open_id"
  if (receiverId.startsWith("on_")) return "union_id"
  if (receiverId.includes("@")) return "email"
  return "user_id"
}

function expandEnv(value: string): { ok: true; value: string } | { ok: false; missing: string } {
  let missing = ""
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const replacement = process.env[name]
    if (replacement === undefined) {
      missing = name
      return ""
    }
    return replacement
  })
  return missing ? { ok: false, missing } : { ok: true, value: expanded }
}

function readString(source: Record<string, unknown>, key: string): { ok: true; value?: string } | { ok: false; error: string } {
  const raw = source[key]
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== "string") return { ok: false, error: `选项 ${key} 必须是字符串` }
  const expanded = expandEnv(raw)
  if (!expanded.ok) return { ok: false, error: `选项 ${key} 引用了未设置的环境变量 ${expanded.missing}` }
  const value = expanded.value.trim()
  return { ok: true, value: value.length > 0 ? value : undefined }
}

export function parseOptions(
  source: Record<string, unknown>,
  credentialsHint = "插件 options",
): ParseOptionsResult {
  const appId = readString(source, "appId")
  if (!appId.ok) return { ok: false, error: appId.error }
  const appSecret = readString(source, "appSecret")
  if (!appSecret.ok) return { ok: false, error: appSecret.error }
  const receiverId = readString(source, "receiverId")
  if (!receiverId.ok) return { ok: false, error: receiverId.error }
  const receiverType = readString(source, "receiverType")
  if (!receiverType.ok) return { ok: false, error: receiverType.error }
  const baseUrl = readString(source, "baseUrl")
  if (!baseUrl.ok) return { ok: false, error: baseUrl.error }
  const logLevel = readString(source, "logLevel")
  if (!logLevel.ok) return { ok: false, error: logLevel.error }

  const missing = [
    appId.value ? null : "appId",
    appSecret.value ? null : "appSecret",
  ].filter((item): item is string => item !== null)
  if (missing.length > 0) {
    return { ok: false, error: `缺少必填选项 ${missing.join("、")}（请在 ${credentialsHint} 中填写飞书应用凭据）` }
  }

  // receiverId 可省略：省略时进入 auto 引导模式，绑定首个私聊发送者并回显其 open_id。
  let resolvedReceiverId: string
  let resolvedType: ReceiverType
  if (receiverId.value === undefined) {
    if (receiverType.value !== undefined && receiverType.value !== "auto") {
      return { ok: false, error: `receiverType 为 ${receiverType.value} 时必须填写 receiverId（或改用 auto 引导模式）` }
    }
    resolvedReceiverId = ""
    resolvedType = "auto"
  } else {
    resolvedReceiverId = receiverId.value
    if (receiverType.value === undefined) {
      resolvedType = inferReceiverType(resolvedReceiverId)
    } else if ((RECEIVER_TYPES as readonly string[]).includes(receiverType.value)) {
      resolvedType = receiverType.value as ReceiverType
    } else {
      return { ok: false, error: `选项 receiverType 必须是 ${RECEIVER_TYPES.join("、")} 之一` }
    }
  }

  const resolvedBaseUrl = (baseUrl.value ?? "https://open.feishu.cn").replace(/\/+$/, "")
  if (!/^https?:\/\/[^/]+/.test(resolvedBaseUrl)) {
    return { ok: false, error: "选项 baseUrl 必须是 http(s) 地址" }
  }

  const level = logLevel.value ?? "info"
  if (!["error", "warn", "info", "debug", "trace"].includes(level)) {
    return { ok: false, error: "选项 logLevel 必须是 error、warn、info、debug、trace 之一" }
  }

  return {
    ok: true,
    options: {
      appId: appId.value!,
      appSecret: appSecret.value!,
      receiverId: resolvedReceiverId,
      receiverType: resolvedType,
      baseUrl: resolvedBaseUrl,
      logLevel: level as PluginOptions["logLevel"],
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * 读取独立凭据文件并解析插件选项。
 * 凭据文件中的字段优先；某个字段缺失时回落到 opencode.jsonc 的插件 options，方便迁移。
 */
export function loadOptions(
  pluginOptions: Record<string, unknown>,
  path: string = secretsPath(),
): LoadOptionsResult {
  let secrets: Record<string, unknown> = {}
  if (existsSync(path)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(path, "utf8"))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, path, error: `凭据文件 ${path} 解析失败：${message}` }
    }
    if (!isRecord(parsed)) {
      return { ok: false, path, error: `凭据文件 ${path} 必须是 JSON 对象` }
    }
    for (const key of SECRET_KEYS) {
      if (Object.prototype.hasOwnProperty.call(parsed, key)) secrets[key] = parsed[key]
    }
  }

  const result = parseOptions({ ...pluginOptions, ...secrets }, path)
  return result.ok ? { ok: true, options: result.options, path } : { ok: false, error: result.error, path }
}
