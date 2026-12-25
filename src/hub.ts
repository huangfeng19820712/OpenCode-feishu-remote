import { randomUUID } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, rmSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, extname, isAbsolute, join, normalize, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import type { Plugin } from "@opencode/plugin"
import { DEFAULT_CONFIG, readConfig, type RemoteConfig } from "./config"
import { readState, updateState, writeState, MIRROR_SCOPE_LABELS, type CardOptionKey, type MirrorScope, type RemoteState } from "./state"
import { loadOptions, type PluginOptions } from "./options"
import { listDirectories, resolveDirectory } from "./directory"
import { LocationRouter } from "./locations"
import { InteractionStore, isSessionCommand, type Interaction } from "./interactions"
import { PickerStore } from "./picker"
import { FeishuClient, fileSize, isImagePath, type IncomingCardAction, type IncomingMessage } from "./feishu/client"
import { resolveListeningGate, type ListeningGateSync } from "./feishu/time"
import { Sender } from "./feishu/sender"
import { Reactions } from "./feishu/reactions"
import { ACTION, focusButton, isPickerAction, isRecoveryAction, isTargetChangeAction } from "./cards/actions"
import { buildCard, sessionCardTitle, sessionFooter, SESSION_STATUS } from "./cards/schema"
import { sanitizeCard, sanitizeMarkdownImages, markdownInlineCode } from "./cards/markdown-images"
import { cardToMarkdown } from "./cards/fallback"
import { CardImageStore, type OmittedImage, type PreparedCardImages } from "./card-images"
import { ErrorAlertNotifier } from "./alerts"
import { ProgressCard } from "./cards/progress"
import {
  assistantContextCards,
  builtinHelpCard,
  cancelledCard,
  directoryBrowserCard,
  errorCard,
  helpCard,
  historyCards,
  nativeHelpCard,
  modelsCard,
  permissionCard,
  planCard,
  questionCard,
  resultCards,
  retryCard,
  SESSION_PAGE_SIZE,
  sessionPageCount,
  sessionsCard,
  statusCard,
  targetFailureCard,
  userMessageCard,
  workspaceConfirmCard,
  workspaceResultCard,
  workspacesCard,
  CONTEXT_INLINE_MAX_CHARS,
  type FormFieldView,
  type FormView,
  type PermissionView,
  type RetryCardState,
  type SessionSummary,
} from "./cards/events"
import {
  modelPageCount,
  orderModels,
  readRecentModels,
  resolveModelRef,
  type ModelRef,
  type ModelSummary,
} from "./models"
import { handleCardAction, toast } from "./bridge/actions"
import { handleCommand, parseCommand, resolveCommandName } from "./bridge/commands"
import { BUILTIN_HELP } from "./help"
import { commandEchoText, type CommandEcho } from "./bridge/format"
import { collectHistory, type HistoryTurn } from "./history"
import { summarizeActivity, type ActivityStats } from "./activity"
import { readSystemMemory } from "./system"
import { errorMessage, logError, logInfo, logWarn } from "./log"
import { formatSessionError, retryWaitMs } from "./session-error"
import type { ConnectionPhase, PluginEvent, SessionInfoLike, StatusSnapshot } from "./types"
import { FeishuRemoteRpc } from "./rpc"
import { VERSION } from "./version"

type Ctx = Plugin.Context

const PROGRESS_TICK_MS = 400
const SESSION_CACHE_MS = 15_000
const FORM_INPUT_TIMEOUT_MS = 10 * 60_000
/** 统计会话总数时每批读取的条数，与 activity() 保持同一量级。 */
const SESSION_COUNT_CHUNK = 500
/** 统计最多翻多少批，避免异常游标导致死循环。 */
const SESSION_COUNT_MAX_PAGES = 20
const SESSION_PAGE_CACHE_LIMIT = 64
const MODEL_PAGE_CACHE_LIMIT = 32
/** 飞书图片与文件的上限不同：图片 10MB，文件 20MB。 */
const IMAGE_MAX_BYTES = 10 * 1024 * 1024
const FILE_MAX_BYTES = 20 * 1024 * 1024
/** 单次工具调用的附件数量上限；超限时明确报错，不静默截断。 */
const MAX_TOOL_FILES = 10
/** 消息幂等窗口覆盖飞书事件重试上限（约 7.1 小时），避免重投导致重复执行。 */
const MESSAGE_DEDUPE_TTL_MS = 8 * 60 * 60 * 1000
const MESSAGE_DEDUPE_LIMIT = 10_000

class Lru {
  private readonly limit: number
  private readonly items = new Set<string>()
  private readonly order: string[] = []

  constructor(limit = 1024) {
    this.limit = limit
  }

  seen(id: string): boolean {
    if (this.items.has(id)) return true
    this.items.add(id)
    this.order.push(id)
    if (this.order.length > this.limit) {
      const oldest = this.order.shift()
      if (oldest !== undefined) this.items.delete(oldest)
    }
    return false
  }
}

/** 入站消息按 message_id 去重；只在内存中保留一个覆盖重试窗口的有界集合。 */
class MessageDedupe {
  private readonly seen = new Map<string, number>()

  duplicate(id: string, now = Date.now()): boolean {
    const previous = this.seen.get(id)
    if (previous !== undefined && now - previous < MESSAGE_DEDUPE_TTL_MS) return true
    this.seen.delete(id)
    this.seen.set(id, now)
    if (this.seen.size > MESSAGE_DEDUPE_LIMIT) {
      for (const [key, at] of this.seen) {
        if (now - at < MESSAGE_DEDUPE_TTL_MS && this.seen.size <= MESSAGE_DEDUPE_LIMIT) break
        this.seen.delete(key)
      }
      while (this.seen.size > MESSAGE_DEDUPE_LIMIT) {
        const oldest = this.seen.keys().next().value
        if (oldest === undefined) break
        this.seen.delete(oldest)
      }
    }
    return false
  }

  clear(): void {
    this.seen.clear()
  }
}

/** 区分“会话确实不存在”和“读取失败”，避免瞬时故障被当成删除并清掉焦点。 */
type SessionLookup =
  | { status: "ok"; info: SessionInfoLike }
  | { status: "missing" }
  | { status: "error"; error: unknown }

/** 本轮执行首次模型重试时发出的提醒卡；恢复/失败/取消时原地更新，不重复推送。 */
interface RetryNoticeState {
  sessionID: string
  title: string
  isFocus: boolean
  directory?: string
  model?: string
  attempt?: number
  message: string
  waitMs?: number
  messageID?: string
  outcome?: Exclude<RetryCardState, "retrying">
  settled: boolean
}

interface ProgressEntry {
  card: ProgressCard
  ready: boolean
  suppressed: boolean
  lastPatchAt: number
  sending: boolean
  /** 首次发送过程卡的幂等键；重试沿用同一个，避免重复卡片。 */
  sendUUID: string
  /** 结束后延迟删除的定时器，复用卡片时取消。 */
  expiry?: ReturnType<typeof setTimeout>
  /** 本轮的重试提醒状态；随过程卡轮次一起新建与丢弃。 */
  retryNotice?: RetryNoticeState
}

/** 正在运行的后台子任务作业；父会话等待它们完成时不能按本轮结束处理。 */
interface SubagentJobState {
  id: string
  sessionID: string
  childSessionID?: string
  agent?: string
  description?: string
}

interface SessionPageState {
  directory?: string
  page: number
  previous?: string
  next?: string
  sessions: SessionSummary[]
  total: number
}

interface SessionPageData {
  sessions: SessionSummary[]
  page: number
  directory?: string
  previous?: string
  next?: string
  total: number
}

/** 模型列表卡片的翻页快照；列表本身来自服务端模型目录，不按页重新请求。 */
interface ModelPageState {
  page: number
  models: ModelSummary[]
  recent: ModelRef[]
}

/** 已下载到本地的消息附件；`mime` 只对能被 OpenCode 直接接收的图片设置。 */
interface CollectedAttachment {
  path: string
  name: string
  kind: "image" | "file"
  mime?: string
}

/** 只读文件头判断图片格式；只有 png/jpeg/gif/webp 能直接作为图片输入。 */
function imageMimeOf(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
    const header = Buffer.alloc(16)
    const read = readSync(fd, header, 0, header.length, 0)
    const bytes = header.subarray(0, read)
    if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
      return "image/png"
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg"
    if (bytes.length >= 6) {
      const signature = bytes.toString("ascii", 0, 6)
      if (signature === "GIF87a" || signature === "GIF89a") return "image/gif"
    }
    if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") {
      return "image/webp"
    }
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return undefined
}

function safeName(name: string): string {
  const extension = extname(name)
  const base = name.slice(0, name.length - extension.length)
  const cleaned = base.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, Math.max(1, 120 - extension.length))
  return `${cleaned.length > 0 ? cleaned : "file"}${extension}`
}

/** 同名文件追加序号，避免同一毫秒内收到两个附件时互相覆盖。 */
function uniquePath(directory: string, name: string): string {
  const direct = join(directory, name)
  if (!existsSync(direct)) return direct
  const extension = extname(name)
  const base = name.slice(0, name.length - extension.length)
  for (let index = 1; index < 1000; index += 1) {
    const candidate = join(directory, `${base}-${index}${extension}`)
    if (!existsSync(candidate)) return candidate
  }
  throw new Error(`同名附件过多：${name}`)
}

function realOrResolve(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** 目录边界校验必须解析符号链接，否则链接可以逃逸到项目之外。 */
function isInside(parent: string, child: string): boolean {
  const root = realOrResolve(parent)
  const target = realOrResolve(child)
  const rel = relative(root, target)
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

/** 事件里的数字字段可能缺失；缺失时不参与累加与上下文快照。 */
function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function optionalPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined
}

export class Hub {
  /** 每个 attach 的 ctx 按目录登记；会话级调用必须经此解析，禁止隐式使用首个 ctx。 */
  private readonly locations = new LocationRouter<Ctx>()
  private options?: PluginOptions
  private client?: FeishuClient
  private readonly sender = new Sender()
  /** 告警独立限速，避免错误提示占用正常消息的发送槽位。 */
  private readonly alertSender = new Sender()
  private readonly reactions = new Reactions({
    add: (messageID, emoji) => this.addMessageReaction(messageID, emoji),
    remove: (messageID, reactionID) => this.removeMessageReaction(messageID, reactionID),
  })
  private readonly cardImages = new CardImageStore({
    uploadImage: async (path) => {
      if (!this.client) throw new Error("飞书客户端未连接")
      return this.client.uploadImage(path)
    },
  })
  private readonly alertNotifier = new ErrorAlertNotifier({
    enabled: () => this.errorAlertsEnabled(),
    send: async (text) => {
      if (!this.client) throw new Error("飞书客户端未连接")
      const uuid = randomUUID()
      await this.alertSender.enqueue(() => this.client!.sendText(text, uuid), "alert")
    },
  })
  private readonly resendInFlight = new Set<string>()
  private readonly resendCards = new Map<string, Record<string, unknown>>()
  private state: RemoteState = readState()
  private phase: ConnectionPhase = "off"
  private appVersion?: string
  private connectNoticePending = false
  /** 本次监听开始时刻（飞书时间轴，ms）；早于它产生的消息与卡片回调一律丢弃。 */
  private inboundSince?: number
  private runtimeError?: { message: string; at: number }
  /** 邮箱解析 open_id 失败后置真：降级为采纳首个私聊发送者（auto 引导模式）。 */
  private emailFallback = false
  private subscriptions: AbortController[] = []
  private ticker?: ReturnType<typeof setInterval>
  private disposer?: ReturnType<typeof setTimeout>
  private readonly rpcEmitters = new Map<string, { ctx: Ctx; emit: (snapshot: StatusSnapshot) => void }>()
  private readonly rpcPending = new Set<string>()
  private readonly toolContexts = new WeakSet<object>()

  private readonly seenEvents = new Lru(2048)
  private readonly seenMessages = new MessageDedupe()
  private readonly sessions = new Map<string, { info: SessionInfoLike; at: number }>()
  /** 会话所属目录：来自事件 location、会话信息与列表结果，用于把操作路由到正确 ctx。 */
  private readonly sessionDirectories = new Map<string, string>()
  private readonly sessionParents = new Map<string, string>()
  private readonly activeSubagentJobs = new Map<string, SubagentJobState>()
  private readonly inflightSessions = new Map<string, Promise<SessionLookup>>()
  private readonly progress = new Map<string, ProgressEntry>()
  private readonly dirty = new Set<string>()
  private readonly formViews = new Map<string, FormView>()
  /** 权限卡原始内容；结算时重绘成灰卡，保留用户批准/拒绝前看到的细节。 */
  private readonly permissionViews = new Map<string, PermissionView>()
  /** 权限、提问与输入模式的显式注册表；新输入的门禁只读这里。 */
  private readonly interactions = new InteractionStore()
  /** 目录选择器的内存状态；选择过程不对 OpenCode 产生副作用。 */
  private readonly picker = new PickerStore()
  /** 打开工作区/会话是耗时且不可重复的动作，用同一个锁挡住连续点击。 */
  private pickerOpening = false
  private readonly permissionInFlight = new Set<string>()
  private readonly formInFlight = new Set<string>()
  private readonly statusListeners = new Set<(snapshot: StatusSnapshot) => void>()
  private lastSessions: SessionSummary[] = []
  private readonly sessionPages = new Map<string, SessionPageState>()
  private readonly modelPages = new Map<string, ModelPageState>()
  /** 工作区发现缓存：保留每个目录最近会话的活跃时间，用于稳定排序。 */
  private workspaceCache?: { at: number; activity: Map<string, number> }
  private readonly commandCache = new Map<string, { at: number; list: { name: string; description?: string }[] }>()
  /** 模型上下文上限按 location + 模型去重请求；失败结果也缓存，避免每一步都重试。 */
  private readonly modelContextLimits = new Map<string, Promise<number | undefined>>()
  private recentCommands: { sessionID: string; text: string; at: number }[] = []
  /** 由 /remove 主动删除的会话；session.deleted 事件不应再按“焦点丢失”重复提示。 */
  private readonly selfRemovedSessions = new Set<string>()

  constructor(private readonly syncListeningGate: ListeningGateSync = resolveListeningGate) {}

  // ---------------------------------------------------------------- lifecycle

  attach(ctx: Ctx): () => void {
    const reload = this.locations.has(ctx.location?.directory)
    this.locations.register(ctx)
    if (!this.client || reload) {
      this.initialize(ctx, reload)
    } else {
      // 后续 location 只登记事件源与操作入口，复用已有的飞书连接与凭据。
      this.appVersion = ctx.app?.version ?? this.appVersion
      logInfo(`附加事件源：${ctx.location?.directory ?? "?"}`)
    }

    void this.registerRpc(ctx)
    this.registerTools(ctx)

    if (this.disposer) {
      clearTimeout(this.disposer)
      this.disposer = undefined
    }

    const controller = new AbortController()
    this.subscriptions.push(controller)
    void this.consume(ctx, controller.signal)

    return () => {
      controller.abort()
      const index = this.subscriptions.indexOf(controller)
      if (index >= 0) this.subscriptions.splice(index, 1)
      this.locations.unregister(ctx)
      const key = ctx.location?.directory ?? "?"
      const entry = this.rpcEmitters.get(key)
      if (entry?.ctx === ctx) this.rpcEmitters.delete(key)
      if (this.subscriptions.length === 0) {
        if (this.disposer) clearTimeout(this.disposer)
        this.disposer = setTimeout(() => this.dispose(), 2000)
      }
    }
  }

  /** 初始化或重新初始化（插件热重载时 ctx 会被替换）。 */
  private initialize(ctx: Ctx, reload: boolean): void {
    if (reload) {
      logInfo("检测到插件重载，重建飞书连接")
      this.client?.stop()
      this.client = undefined
      this.options = undefined
      this.stopTicker()
      this.rpcEmitters.delete(ctx.location?.directory ?? "?")
      this.state = readState()
      this.interactions.clear()
      this.picker.clear()
      this.modelContextLimits.clear()
      this.modelPages.clear()
      this.connectNoticePending = false
      this.inboundSince = undefined
      this.seenMessages.clear()
      this.activeSubagentJobs.clear()
      this.sessionParents.clear()
      void this.reactions.clear()
      for (const entry of this.progress.values()) entry.sending = false
    }

    this.appVersion = ctx.app?.version
    const rawOptions = (ctx.options ?? {}) as unknown as Record<string, unknown>
    logInfo(`开始加载：location=${ctx.location?.directory ?? "?"} options=[${Object.keys(rawOptions).join(",")}]`)
    const parsed = loadOptions(rawOptions)
    if (!parsed.ok) {
      logError(`${parsed.error}，插件已停用（凭据文件：${parsed.path}）`)
      this.runtimeError = { message: parsed.error, at: Date.now() }
      this.phase = "off"
      this.options = undefined
      this.client = undefined
    } else {
      this.options = parsed.options
      this.syncReceiverApp(parsed.options.appId)
      this.client = new FeishuClient(parsed.options, {
        onMessage: (message) => this.handleIncoming(message),
        onCardAction: (action) => this.handleCardAction(action),
        onState: (state, error) => this.handleConnectionState(state, error),
        onChat: (chatID) => this.persist({ lastChatId: chatID }),
        onError: (scene, error) => this.reportProblem(scene, error),
      })
      logInfo(`v${VERSION} 已加载（${parsed.options.appId}，凭据文件：${parsed.path}）`)
      if (this.state.enabled) void this.enable()
      else this.phase = "off"
    }
    this.syncTicker()
  }

  /**
   * ticker 的唯一启停出口：只在用户开启且凭据可用时唤醒。
   * 关闭后不再有定时回调；重新开启时由 enable() 恢复。
   */
  private syncTicker(): void {
    if (this.state.enabled && this.client) this.startTicker()
    else this.stopTicker()
  }

  private startTicker(): void {
    if (this.ticker) return
    this.ticker = setInterval(() => {
      void this.reapInteractions()
      this.pruneCaches(Date.now())
      this.flushProgress()
    }, PROGRESS_TICK_MS)
  }

  private stopTicker(): void {
    if (!this.ticker) return
    clearInterval(this.ticker)
    this.ticker = undefined
  }

  private async consume(ctx: Ctx, signal: AbortSignal): Promise<void> {
    try {
      for await (const event of ctx.event.subscribe({ signal })) {
        void this.dispatch(event as unknown as PluginEvent)
      }
    } catch (error) {
      if (!signal.aborted) this.reportProblem("OpenCode 事件订阅中断", error)
    }
  }

  private dispose(): void {
    if (this.subscriptions.length > 0) return
    this.stopTicker()
    this.client?.stop()
    this.client = undefined
    this.locations.clear()
    this.sessionDirectories.clear()
    this.sessionParents.clear()
    this.activeSubagentJobs.clear()
    this.interactions.clear()
    this.picker.clear()
    this.inboundSince = undefined
    this.seenMessages.clear()
    this.sessions.clear()
    this.lastSessions = []
    this.sessionPages.clear()
    this.modelContextLimits.clear()
    this.modelPages.clear()
    this.formViews.clear()
    this.permissionViews.clear()
    for (const entry of this.progress.values()) {
      if (entry.expiry) clearTimeout(entry.expiry)
    }
    this.progress.clear()
    this.dirty.clear()
    this.resendInFlight.clear()
    this.resendCards.clear()
    this.cardImages.clear()
    this.options = undefined
    this.rpcEmitters.clear()
    const current = registry()
    if (current.hub === this) delete current.hub
    logInfo("插件已卸载，飞书连接已关闭")
  }

  // ---------------------------------------------------------------- public API

  /** 行为配置 + 状态文件里的过程卡开关覆盖。 */
  getConfig(): RemoteConfig {
    const result = readConfig()
    if (result.error) this.reportProblem(`行为配置读取失败，使用默认值：${result.path}`, result.error)
    const mirror = { ...result.config.mirror }
    if (this.state.mirrorSessions) mirror.sessions = this.state.mirrorSessions
    if (typeof this.state.thinking === "boolean") mirror.reasoning = this.state.thinking
    if (typeof this.state.tools === "boolean") {
      mirror.tools = this.state.tools
        ? result.config.mirror.tools === "none"
          ? DEFAULT_CONFIG.mirror.tools
          : result.config.mirror.tools
        : "none"
    }
    if (typeof this.state.thinkingExpanded === "boolean") mirror.reasoningExpanded = this.state.thinkingExpanded
    if (typeof this.state.toolsExpanded === "boolean") mirror.toolsExpanded = this.state.toolsExpanded
    const config = { ...result.config, mirror }
    if (typeof this.state.progress === "boolean") {
      config.progress = { ...result.config.progress, enabled: this.state.progress }
    }
    return config
  }

  /** 过程卡开关的当前值与来源；`overridden` 为 false 表示跟随行为配置。 */
  cardOption(key: CardOptionKey): { value: boolean; overridden: boolean } {
    const config = this.getConfig()
    const value =
      key === "progress"
        ? config.progress.enabled
        : key === "thinking"
          ? config.mirror.reasoning
          : key === "tools"
            ? config.mirror.tools !== "none"
            : key === "thinkingExpanded"
              ? config.mirror.reasoningExpanded
              : config.mirror.toolsExpanded
    return { value, overridden: typeof this.state[key] === "boolean" }
  }

  /** 飞书侧切换过程卡开关；auto 表示清除覆盖并重新跟随行为配置。 */
  setCardOption(key: CardOptionKey, mode: "on" | "off" | "auto"): void {
    this.persist({ [key]: mode === "auto" ? undefined : mode === "on" } as Partial<RemoteState>)
    for (const [id, entry] of this.progress) {
      if (!entry.suppressed) this.dirty.add(id)
    }
  }

  /** 是否将运行时错误/警告投递到飞书；默认开启。 */
  errorAlertsEnabled(): boolean {
    return this.state.alertErrors !== false
  }

  errorAlerts(): boolean {
    return this.errorAlertsEnabled()
  }

  /** 写入状态文件并立即生效。 */
  setErrorAlerts(enabled: boolean): void {
    this.persist({ alertErrors: enabled })
  }

  /** 当前推送范围与覆盖来源；overridden 为 false 表示跟随行为配置。 */
  pushScope(): { value: MirrorScope; overridden: boolean } {
    return { value: this.getConfig().mirror.sessions, overridden: this.state.mirrorSessions !== undefined }
  }

  /**
   * 切换推送范围；`auto` 清除覆盖。
   * 切到“仅焦点”时丢弃其它会话的进度与待处理交互，重新放开后也不回放历史事件。
   */
  setPushScope(mode: MirrorScope | "auto"): void {
    this.persist({ mirrorSessions: mode === "auto" ? undefined : mode })
    if (this.getConfig().mirror.sessions === "focus") this.resetNonFocusState()
    else this.pruneSuppressedProgress()
  }

  /** 只保留焦点会话的进度；切换焦点时调用，避免旧会话的卡片继续被补丁更新。 */
  private resetNonFocusProgress(): void {
    for (const [id, entry] of this.progress) {
      if (id === this.state.focusSessionID) continue
      if (entry.expiry) clearTimeout(entry.expiry)
      this.progress.delete(id)
      this.dirty.delete(id)
    }
  }

  /** 切到仅焦点推送时清掉其它会话的全部插件侧状态；不影响 OpenCode 自己的会话。 */
  private resetNonFocusState(): void {
    this.resetNonFocusProgress()
    for (const [formID, view] of [...this.formViews]) {
      if (view.sessionID !== this.state.focusSessionID) this.formViews.delete(formID)
    }
    for (const [requestID, view] of [...this.permissionViews]) {
      if (view.sessionID !== this.state.focusSessionID) this.permissionViews.delete(requestID)
    }
    const removed = this.interactions.removeOtherSessions(this.state.focusSessionID)
    if (removed.length > 0) logInfo(`推送范围切换：清理 ${removed.length} 个非焦点交互`)
  }

  /** 离开仅焦点模式时清掉被抑制的旧进度；不回放历史，后续事件会重新建立卡片。 */
  private pruneSuppressedProgress(): void {
    for (const [id, entry] of this.progress) {
      if (!entry.suppressed) continue
      if (entry.expiry) clearTimeout(entry.expiry)
      this.progress.delete(id)
      this.dirty.delete(id)
    }
  }

  /** 同步判断会话是否在推送范围内；用于事件处理的快速门禁。 */
  private sessionInPushScope(sessionID: string): boolean {
    const scope = this.getConfig().mirror.sessions
    if (scope === "none") return false
    if (scope === "all") return true
    if (scope === "focus") return sessionID === this.state.focusSessionID
    const cached = this.sessions.get(sessionID)?.info
    return cached ? !cached.parentID : true
  }

  getState(): RemoteState {
    return this.state
  }

  /**
   * 当前工作区只来自用户显式设置，不再回落到“首个 attach 的目录”。
   * 没有显式工作区时由各入口给出可操作的提示，避免把操作带到错误的项目。
   */
  currentWorkspace(): string | undefined {
    return this.state.workspaceDirectory
  }

  focusSessionID(): string | undefined {
    return this.state.focusSessionID
  }

  private primaryCtx(): Ctx | undefined {
    return this.locations.primary()
  }

  /** 显式目录优先；没有对应 location 时回落到主 ctx，由调用方在请求里带上 location。 */
  private ctxForDirectory(directory?: string): Ctx | undefined {
    return (directory ? this.locations.get(directory) : undefined) ?? this.primaryCtx()
  }

  private sessionDirectorySync(sessionID: string): string | undefined {
    return this.sessions.get(sessionID)?.info.location?.directory ?? this.sessionDirectories.get(sessionID)
  }

  /** 会话所属 location；known 表示目录已知但对应插件实例尚未加载。 */
  private ctxForSession(sessionID: string): Ctx | undefined {
    const directory = this.sessionDirectorySync(sessionID)
    if (!directory) return this.primaryCtx()
    const ctx = this.locations.get(directory)
    if (ctx) return ctx
    // 单 location 场景允许兜底；多 location 时不做猜测，避免把权限回复发给错误的服务端。
    return this.locations.size() === 1 ? this.primaryCtx() : undefined
  }

  private requireCtxForSession(sessionID: string): Ctx {
    const ctx = this.ctxForSession(sessionID)
    if (!ctx) throw new Error("无法确定该会话所属项目，请确认对应目录的飞书插件已加载")
    return ctx
  }

  private rememberSessionDirectory(sessionID: string, directory: string | undefined): void {
    if (!sessionID || !directory) return
    this.sessionDirectories.set(sessionID, directory)
  }

  version(): string {
    return VERSION
  }

  status(): StatusSnapshot {
    const snapshot: StatusSnapshot = {
      enabled: this.state.enabled,
      phase: this.phase,
    }
    if (this.state.focusSessionID) snapshot.focusSessionID = this.state.focusSessionID
    const workspace = this.currentWorkspace()
    if (workspace) snapshot.workspaceDirectory = workspace
    if (this.runtimeError) {
      snapshot.error = this.runtimeError.message
      snapshot.errorAt = this.runtimeError.at
    }
    return snapshot
  }

  onStatus(listener: (snapshot: StatusSnapshot) => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  async toggle(enabled?: boolean): Promise<StatusSnapshot> {
    const target = enabled ?? !this.state.enabled
    if (target === this.state.enabled) {
      if (target && this.phase !== "on") await this.enable()
      else this.syncTicker()
      return this.status()
    }
    if (target) await this.enable()
    else await this.disable()
    return this.status()
  }

  async enable(): Promise<void> {
    if (!this.client) {
      this.runtimeError = { message: "飞书凭据未配置或无效", at: Date.now() }
      this.phase = "error"
      this.emitStatus()
      this.syncTicker()
      return
    }
    this.persist({ enabled: true })
    this.reloadTools()
    this.connectNoticePending = true
    this.phase = "connecting"
    this.emitStatus()
    if (this.state.lastChatId) this.client.chatID = this.state.lastChatId
    await this.resolveReceiverIdentity()
    if (!this.state.enabled) return
    try {
      await this.client.start(() => this.prepareListening())
      if (!this.state.enabled) return
      this.phase = "on"
      this.runtimeError = undefined
    } catch (error) {
      if (!this.state.enabled) return
      this.connectNoticePending = false
      this.phase = "error"
      this.runtimeError = { message: errorMessage(error), at: Date.now() }
      logError("飞书长连接启动失败", error)
    }
    this.emitStatus()
    this.syncTicker()
  }

  /**
   * 每次真正开始新的监听会话前调用（由 FeishuClient.start 的启动流程触发）：
   * 取一次飞书服务器时间作为入站门限，并清空上一会话的消息去重表。
   */
  private async prepareListening(): Promise<void> {
    if (!this.options) return
    const gate = await this.syncListeningGate(this.options.baseUrl)
    this.inboundSince = gate.since
    this.seenMessages.clear()
    if (gate.calibrated) {
      logInfo(`已同步飞书服务器时间，本次监听门限：${new Date(gate.since).toISOString()}`)
    } else {
      logWarn("获取飞书服务器时间失败，已回退到本机开启时间作为入站门限")
    }
  }

  /** 早于本次监听开始的事件直接丢弃；门限存在时无法读取有效时间的事件也拒绝。 */
  private isStaleInbound(createTime: number | undefined, scene: string): boolean {
    if (this.inboundSince === undefined) return false
    if (createTime === undefined || !Number.isFinite(createTime)) {
      logWarn(`忽略缺少有效时间戳的${scene}，无法确认发生在本次监听开始之后`)
      return true
    }
    if (createTime < this.inboundSince) {
      logInfo(`忽略早于本次监听开始的${scene}（早 ${this.inboundSince - createTime}ms）`)
      return true
    }
    return false
  }

  /** open_id 与 chat_id 按应用隔离；appId 变化或旧状态缺少所属应用时清理旧值，避免跨应用发送失败。 */
  private syncReceiverApp(appId: string): void {
    const current = this.state.receiverAppId
    if (current === appId) return
    const hasStaleReceiver = this.state.receiverOpenId !== undefined || this.state.lastChatId !== undefined
    if (hasStaleReceiver) {
      logInfo(
        current === undefined
          ? "旧状态未记录所属 appId，清理旧的接收者与会话标识"
          : "检测到飞书 appId 变化，清理旧的接收者与会话标识",
      )
    }
    this.persist(
      hasStaleReceiver
        ? { receiverAppId: appId, receiverOpenId: undefined, lastChatId: undefined }
        : { receiverAppId: appId },
    )
    if (this.client) this.client.chatID = undefined
  }

  /** 邮箱类型时预先解析本应用的 open_id；解析失败则降级为采纳首个私聊发送者，并在采纳时回显 open_id。 */
  private async resolveReceiverIdentity(): Promise<void> {
    if (!this.client || !this.options) return
    this.emailFallback = false
    if (this.options.receiverType !== "email" || this.state.receiverOpenId) return
    try {
      const openID = await this.client.resolveOpenIdByEmail(this.options.receiverId)
      if (openID) {
        this.persist({ receiverOpenId: openID })
        logInfo(`已解析接收者 open_id：${openID}`)
        return
      }
      this.emailFallback = true
      const message = "邮箱没有对应的 open_id：将采纳首个私聊发送者为接收者；也可检查接收者邮箱，或改用 open_id 配置固化"
      this.runtimeError = { message, at: Date.now() }
      this.emitStatus()
      logWarn(message)
    } catch (error) {
      this.emailFallback = true
      const message = `解析接收者 open_id 失败：${errorMessage(error)}（将采纳首个私聊发送者为接收者；请检查 contact 权限，或改用 open_id 配置固化）`
      this.runtimeError = { message, at: Date.now() }
      this.emitStatus()
      logWarn(message)
    }
  }

  async disable(): Promise<void> {
    if (this.phase === "stopping") return
    this.phase = "stopping"
    this.emitStatus()
    if (this.state.enabled && this.getConfig().notifications.disconnect) {
      await this.sendMarkdownRaw("❌ 飞书远程已关闭，之后在飞书里发消息不会有响应。\n如需继续使用飞书操控你计算机上的OpenCode会话，则需要回到计算机上的OpenCode TUI使能“飞书远程”（OpenCode TUI指令：/feishuremote）。\n无法在此处直接通过飞书远程开启OpenCode的飞书连接。")
    }
    this.connectNoticePending = false
    this.interactions.clear()
    this.picker.clear()
    await this.clearReactions()
    this.client?.stop()
    this.phase = "off"
    this.persist({ enabled: false })
    // 关闭后 ticker 不再运行，缓存清理在这里显式补一次。
    this.pruneCaches(Date.now())
    this.reloadTools()
    this.syncTicker()
    this.emitStatus()
    logInfo("飞书远程已关闭")
  }

  // ---------------------------------------------------------------- RPC & tools

  private async registerRpc(ctx: Ctx): Promise<void> {
    const key = ctx.location?.directory ?? "?"
    const existing = this.rpcEmitters.get(key)
    if (existing?.ctx === ctx) return
    if (existing) {
      // 同一 location 的新 ctx 说明插件被重载，旧注册已经或即将被释放
      this.rpcEmitters.delete(key)
    }
    if (this.rpcPending.has(key)) return
    this.rpcPending.add(key)
    try {
      const registration = await this.registerRpcOnce(ctx).catch(async () => {
        // 插件重载时旧注册可能尚未释放，稍后重试一次
        await new Promise((resolve) => setTimeout(resolve, 600))
        return this.registerRpcOnce(ctx)
      })
      const emit = (snapshot: StatusSnapshot) => {
        void registration.events.emit("state", snapshot as unknown as Record<string, unknown>)
      }
      this.rpcEmitters.set(key, { ctx, emit })
      logInfo(`TUI RPC 已注册：${key}`)
    } catch (error) {
      this.reportProblem(`注册 TUI RPC 失败：${key}`, error)
    } finally {
      this.rpcPending.delete(key)
    }
  }

  private registerRpcOnce(ctx: Ctx) {
    return ctx.rpc.register(FeishuRemoteRpc, {
      status: async () => this.status(),
      toggle: async (input) => {
        const value = input as { enabled?: boolean }
        return this.toggle(value.enabled)
      },
    })
  }

  /**
   * 发送工具是插件唯一进入模型上下文的东西，因此只在“用户开启且凭据可用”时注册。
   * 关闭后模型看不到它；重新开启时由 toggle 路径刷新工具列表。
   */
  private toolAvailable(): boolean {
    return this.state.enabled && this.client !== undefined
  }

  private registerTools(ctx: Ctx): void {
    if (this.toolContexts.has(ctx)) return
    this.toolContexts.add(ctx)
    void this.installToolTransform(ctx)
  }

  private async installToolTransform(ctx: Ctx): Promise<void> {
    try {
      await ctx.tool.transform((editor) => {
        if (!this.toolAvailable()) return
        editor.add({
          name: "send_feishu",
          description:
            "把一段文字、文件或图片发送到用户的飞书。files 使用相对于当前会话目录的路径；相对路径与绝对路径都必须在项目目录内。飞书卡片不渲染本地路径图片，需要让用户在飞书看到图片或文件时请调用本工具投递。",
          input: {
            type: "object",
            properties: {
              text: { type: "string", description: "要发送的文字说明" },
              files: {
                type: "array",
                items: { type: "string" },
                description: "要发送的文件或图片路径",
              },
            },
            additionalProperties: false,
          },
          options: { codemode: true },
          execute: async (input: unknown, toolContext: { sessionID?: string }) => {
            const value = (input ?? {}) as { text?: string; files?: string[] }
            return this.sendToUser({
              sessionID: toolContext.sessionID ?? this.state.focusSessionID,
              text: value.text,
              files: value.files ?? [],
            })
          },
        } as any)
      })
      // transform 注册后立即重算一次，保证“先加载、后凭据可用”的 location 也能拿到工具。
      await ctx.tool.reload()
    } catch (error) {
      this.reportProblem("注册飞书发送工具失败", error)
    }
  }

  /** 开关切换后刷新所有 location 的工具列表，让可用性变化立即反映到模型上下文。 */
  private reloadTools(): void {
    for (const ctx of this.locations.all()) {
      void ctx.tool
        .reload()
        .catch((error) => this.reportProblem(`刷新工具列表失败（${ctx.location?.directory ?? "?"}）`, error))
    }
  }

  private async sendToUser(input: { sessionID?: string; text?: string; files: string[] }): Promise<{ content: string }> {
    if (!this.client || !this.state.enabled) throw new Error("飞书远程当前未开启")
    if (!input.sessionID) throw new Error("缺少会话，无法确定项目目录")
    const directory = await this.sessionDirectory(input.sessionID)
    if (!directory) throw new Error("找不到会话所属目录")

    if (input.files.length > MAX_TOOL_FILES) {
      throw new Error(`一次最多发送 ${MAX_TOOL_FILES} 个附件，当前 ${input.files.length} 个`)
    }
    const lane = `session:${input.sessionID}`
    const sent: string[] = []
    const failures: string[] = []
    for (const file of input.files) {
      try {
        const absolute = isAbsolute(file) ? normalize(file) : resolve(directory, file)
        if (!isInside(directory, absolute)) throw new Error(`文件不在项目目录内：${file}`)
        if (!existsSync(absolute)) throw new Error(`文件不存在：${file}`)
        const image = isImagePath(absolute)
        const size = fileSize(absolute)
        const limit = image ? IMAGE_MAX_BYTES : FILE_MAX_BYTES
        if (size > limit) throw new Error(`超过 ${Math.round(limit / 1024 / 1024)}MB 上限：${file}`)
        // 媒体消息没有幂等键，重试可能重复投递，因此不自动重试。
        if (image) await this.sender.enqueue(() => this.client!.sendImage(absolute), lane, { retry: false })
        else await this.sender.enqueue(() => this.client!.sendFile(absolute), lane, { retry: false })
        sent.push(basename(absolute))
      } catch (error) {
        failures.push(errorMessage(error))
      }
    }

    if (input.text && input.text.trim().length > 0) {
      const uuid = randomUUID()
      await this.sender.enqueue(() => this.client!.sendText(input.text!.trim(), uuid), lane)
    }
    if (failures.length > 0) {
      throw new Error(`部分附件发送失败：${failures.join("；")}${sent.length > 0 ? `（已发送：${sent.join("、")}）` : ""}`)
    }
    if (sent.length === 0 && (!input.text || input.text.trim().length === 0)) {
      throw new Error("没有可发送的内容")
    }
    return { content: sent.length > 0 ? `已发送：${sent.join("、")}` : "已发送" }
  }

  // ---------------------------------------------------------------- connection

  private handleConnectionState(state: "connecting" | "on" | "error", error?: string): void {
    this.phase = state
    if (state === "error") this.runtimeError = { message: error ?? "连接失败", at: Date.now() }
    if (state === "on") {
      this.runtimeError = undefined
      if (this.connectNoticePending) {
        this.connectNoticePending = false
        if (this.getConfig().notifications.connect) void this.sendConnectedNotice()
      }
    }
    this.emitStatus()
  }

  /** 连接成功后的一条富文本消息：连接提示 + 当前焦点会话与工作区（用行内代码渲染）。 */
  private async sendConnectedNotice(): Promise<void> {
    const focus = await this.focusTitle()
    const workspace = this.currentWorkspace()
    const lines = [
      "✅ 飞书远程已连接，可以在飞书里继续操作你计算机上的 OpenCode。",
      "如需关闭，请在OpenCode TUI中关闭“飞书远程”（OpenCode TUI指令：/feishuremote）。",
      "通常，请勿从远端关闭，因为无法从远端重新开启。",
      "*",
      `焦点会话：${focus ? `\`${focus}\`` : "未设置"}`,
      `工作区：${workspace ? `\`${workspace}\`` : "未设置"}`,
    ]
    await this.sendMarkdownRaw(lines.join("\n"))
  }

  private emitStatus(): void {
    const snapshot = this.status()
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot)
      } catch {
        // 监听器异常不影响主流程
      }
    }
    for (const entry of this.rpcEmitters.values()) {
      try {
        entry.emit(snapshot)
      } catch (error) {
        this.reportProblem("广播状态失败", error)
      }
    }
  }

  private persist(patch: Partial<RemoteState>): void {
    this.state = { ...this.state, ...patch }
    try {
      writeState(this.state)
    } catch (error) {
      this.reportProblem("写入状态文件失败", error)
    }
  }

  // ---------------------------------------------------------------- event bridge

  private async dispatch(event: PluginEvent): Promise<void> {
    if (!this.state.enabled) return
    if (!this.client || !this.options) return
    if (!event?.type) return
    if (event.id && this.seenEvents.seen(event.id)) return
    const config = this.getConfig()
    const data = event.data ?? {}
    const eventSessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    // 事件自带的 location 是会话归属的第一手证据，先于任何远程查询记录下来。
    if (eventSessionID && event.location?.directory) {
      this.rememberSessionDirectory(eventSessionID, event.location.directory)
    }

    try {
      switch (event.type) {
        case "session.execution.started":
          this.ensureProgress(data.sessionID)
          break
        case "session.text.started":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.appendText("", data.assistantMessageID))
          break
        case "session.text.delta":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.appendText(String(data.delta ?? ""), data.assistantMessageID))
          break
        case "session.reasoning.delta":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.appendReasoning(String(data.delta ?? "")))
          break
        case "session.tool.input.started":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.toolStarted(String(data.id ?? ""), String(data.name ?? "tool")))
          break
        case "session.tool.input.ended":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.toolInput(String(data.id ?? ""), data.text))
          break
        case "session.tool.called":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.toolCalled(String(data.id ?? ""), data.input))
          break
        case "session.tool.success":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.toolFinished(String(data.id ?? ""), false, data.content, config.mirror.toolOutputMaxChars))
          break
        case "session.tool.failed":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.toolFinished(String(data.id ?? ""), true, data.content ?? data.error, config.mirror.toolOutputMaxChars))
          break
        case "session.step.ended":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => {
            card.stepEnded()
            this.applyStepUsage(card, data)
          })
          break
        case "session.step.failed":
          this.withProgress(data.sessionID, (card) => {
            card.stepEnded()
            card.stepFailed(formatSessionError(data.error))
            this.applyStepUsage(card, data)
          })
          break
        case "session.retry.scheduled":
          this.onRetryScheduled(data, config)
          break
        case "session.step.started":
          this.withProgress(data.sessionID, (card) => {
            const model = data.model
            card.stepStarted(Number(data.started ?? 0))
            card.setMeta({
              model: model ? `${model.providerID}/${model.id}` : undefined,
              agent: data.agent ? String(data.agent) : undefined,
            })
            if (model) void this.applyModelContextLimit(data.sessionID, model)
          })
          break
        case "session.step.streamed":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.stepStreamed())
          break
        case "session.step.first-token":
          this.recoverRetry(data.sessionID)
          this.withProgress(data.sessionID, (card) => card.stepFirstToken())
          break
        case "experimental.job.updated":
          this.trackSubagentJob(data.info)
          break
        case "session.execution.succeeded":
          this.recoverRetry(data.sessionID)
          if ((await this.activeSubagentJobsFor(data.sessionID)).length > 0) {
            await this.onExecutionWaiting(data.sessionID, config)
          } else {
            await this.onExecutionEnd(data.sessionID, "done", undefined)
          }
          break
        case "session.execution.failed":
          await this.onExecutionEnd(data.sessionID, "error", formatSessionError(data.error))
          break
        case "session.execution.interrupted":
          await this.onExecutionEnd(data.sessionID, "cancelled", String(data.reason ?? "unknown"))
          break
        case "permission.asked":
          await this.onPermissionAsked(data, config)
          break
        case "permission.replied":
          await this.onPermissionReplied(data)
          break
        case "form.created":
          await this.onFormCreated(data, config)
          break
        case "form.replied":
          await this.onFormSettled(String(data.id ?? ""), "已回复", data.answer as FormView["answers"] | undefined)
          break
        case "form.cancelled":
          await this.onFormSettled(String(data.id ?? ""), "已取消")
          break
        case "session.inbox.enqueued":
          await this.onInbox(data, config)
          break
        case "session.created":
          if (typeof data.parentID === "string" && typeof data.sessionID === "string") {
            this.sessionParents.set(data.sessionID, data.parentID)
          }
          if (config.notifications.sessionCreated && !data.parentID) await this.onSessionCreated(data)
          break
        case "session.agent.selected":
          this.updateSessionAgent(data.sessionID, data.agent)
          this.updateProgressMeta(data.sessionID, { agent: data.agent })
          break
        case "session.model.selected":
          this.updateSessionModel(data.sessionID, data.model)
          break
        case "session.renamed":
          this.updateProgressMeta(data.sessionID, { title: String(data.title ?? "") })
          break
        case "session.moved": {
          if (!eventSessionID) break
          const target = typeof data.location?.directory === "string" ? data.location.directory : undefined
          if (target) {
            this.rememberSessionDirectory(eventSessionID, target)
            const cached = this.sessions.get(eventSessionID)
            if (cached) cached.info = { ...cached.info, location: { directory: target } }
          }
          this.updateProgressMeta(eventSessionID, target ? { directory: target } : {})
          break
        }
        case "session.archived": {
          if (!eventSessionID) break
          this.forgetSession(eventSessionID)
          if (this.state.focusSessionID === eventSessionID) {
            this.persist({ focusSessionID: undefined })
            this.emitStatus()
            await this.reportTargetFailure({ reason: "焦点会话已归档，已清空焦点" })
          }
          await this.forgetSessionFromLists(eventSessionID)
          break
        }
        case "session.deleted": {
          // /remove 已经给出结果回执，事件只做幂等清理，不再补一张“焦点丢失”卡片。
          const selfRemoved = eventSessionID ? this.selfRemovedSessions.delete(eventSessionID) : false
          if (eventSessionID) this.forgetSession(eventSessionID)
          if (this.state.focusSessionID === eventSessionID) {
            this.persist({ focusSessionID: undefined })
            this.emitStatus()
            if (!selfRemoved) await this.reportTargetFailure({ reason: "焦点会话已被删除，已清空焦点" })
          }
          if (eventSessionID) await this.forgetSessionFromLists(eventSessionID)
          break
        }
        default:
          break
      }
    } catch (error) {
      this.reportProblem(`处理事件 ${event.type} 失败`, error, { directory: event.location?.directory })
    }
  }

  private applyStepUsage(card: ProgressCard, data: Record<string, any>): void {
    const tokens = data.tokens ?? {}
    const cache = tokens.cache ?? {}
    card.setUsage({
      input: optionalNumber(tokens.input),
      output: optionalNumber(tokens.output),
      reasoning: optionalNumber(tokens.reasoning),
      cacheRead: optionalNumber(cache.read),
      cacheWrite: optionalNumber(cache.write),
      cost: optionalNumber(data.cost),
    })
  }

  /**
   * 模型请求失败并安排重试：过程卡同步展示重试状态；每轮执行首次重试额外发送一条提醒，
   * 后续重试只更新过程卡，避免 429 连续重试时刷屏。
   */
  private onRetryScheduled(data: Record<string, any>, config: RemoteConfig): void {
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : undefined
    if (!sessionID) return
    const message = formatSessionError(data.error)
    const attempt = optionalPositiveInt(data.attempt)
    const waitMs = retryWaitMs(data.error, data.at)
    this.withProgress(sessionID, (card) => card.retryScheduled({ attempt, message, waitMs }))
    if (!config.notifications.error) return
    const entry = this.progress.get(sessionID)
    if (!entry || entry.suppressed) return
    const existing = entry.retryNotice
    if (existing) {
      if (existing.outcome === undefined) {
        existing.attempt = attempt
        existing.message = message
        existing.waitMs = waitMs
      }
      return
    }
    const cached = this.sessions.get(sessionID)?.info
    const notice: RetryNoticeState = {
      sessionID,
      title: cached?.title?.trim() || sessionID.slice(0, 10),
      isFocus: this.state.focusSessionID === sessionID,
      directory: cached?.location?.directory ?? this.sessionDirectorySync(sessionID),
      model: entry.card.meta.model ?? (cached?.model ? `${cached.model.providerID}/${cached.model.id}` : undefined),
      attempt,
      message,
      waitMs,
      settled: false,
    }
    entry.retryNotice = notice
    void this.sendRetryNotice(entry, notice)
  }

  private async sendRetryNotice(entry: ProgressEntry, notice: RetryNoticeState): Promise<void> {
    const info = await this.getSessionInfo(notice.sessionID)
    if (info && !this.inScope(info)) {
      if (entry.retryNotice === notice) entry.retryNotice = undefined
      return
    }
    if (info) {
      notice.title = info.title?.trim() || notice.title
      notice.isFocus = this.state.focusSessionID === notice.sessionID
      notice.directory = info.location?.directory ?? notice.directory
      if (!notice.model && info.model) notice.model = `${info.model.providerID}/${info.model.id}`
    }
    if (this.progress.get(notice.sessionID) !== entry || entry.retryNotice !== notice) return
    const sentState: RetryCardState = notice.outcome ?? "retrying"
    const messageID = await this.sendCard(this.renderRetryCard(notice, sentState))
    if (!messageID) return
    notice.messageID = messageID
    if (notice.outcome && !notice.settled) {
      notice.settled = true
      if (notice.outcome === sentState) return
      const updated = await this.updateCard(messageID, this.renderRetryCard(notice, notice.outcome))
      if (updated) notice.messageID = updated
    }
  }

  private renderRetryCard(notice: RetryNoticeState, state: RetryCardState): Record<string, unknown> {
    return retryCard({
      sessionID: notice.sessionID,
      sessionTitle: notice.title,
      isFocus: notice.isFocus,
      directory: notice.directory,
      model: notice.model,
      attempt: notice.attempt,
      message: notice.message,
      waitMs: notice.waitMs,
      state,
    })
  }

  /** 成功推进（首 token、文本/工具输出或正常结束）后清除过程卡告警，并把提醒卡更新为已恢复。 */
  private recoverRetry(sessionID: string | undefined): void {
    if (!sessionID) return
    const entry = this.progress.get(sessionID)
    if (!entry) return
    if (entry.card.clearWarning() && !entry.suppressed) this.dirty.add(sessionID)
    this.settleRetryNotice(sessionID, "recovered")
  }

  private settleRetryNotice(sessionID: string | undefined, outcome: Exclude<RetryCardState, "retrying">): void {
    if (!sessionID) return
    const entry = this.progress.get(sessionID)
    const notice = entry?.retryNotice
    if (!notice || notice.outcome) return
    notice.outcome = outcome
    if (!notice.messageID || notice.settled) return
    notice.settled = true
    void this.updateCard(notice.messageID, this.renderRetryCard(notice, outcome))
      .then((id) => {
        if (id) notice.messageID = id
      })
      .catch((error) => this.reportProblem(`更新重试提醒卡片失败（${notice.sessionID}）`, error))
  }

  private withProgress(sessionID: string | undefined, apply: (card: ProgressCard) => void): void {
    if (!sessionID || !this.sessionInPushScope(sessionID)) return
    const entry = this.liveProgress(sessionID)
    apply(entry.card)
    if (!entry.suppressed) this.dirty.add(sessionID)
  }

  /**
   * 权限/提问卡片要附带的 AI 正文：只取过程卡里尚未投影的部分。
   * 思考内容不在正文里，因此不会被带进交互卡片。
   */
  private assistantContext(sessionID: string): { text: string; end: number } {
    const entry = this.progress.get(sessionID)
    if (!entry) return { text: "", end: 0 }
    const snapshot = entry.card.undeliveredText()
    return { text: snapshot.text.trim(), end: snapshot.end }
  }

  /** 正文已投影到交互卡片，过程卡立即刷新以移除重复内容。 */
  private markAssistantContextDelivered(sessionID: string, end: number): void {
    const entry = this.progress.get(sessionID)
    if (!entry || !entry.card.markTextDelivered(end)) return
    if (!entry.suppressed) this.dirty.add(sessionID)
    void this.flushProgressNow(sessionID)
  }

  /**
   * 把尚未投影的正文送到权限/提问卡片：短正文回传给调用方内嵌，
   * 长正文先按卡片预算拆成独立的「AI 回复」消息。
   */
  private async deliverAssistantContext(input: {
    sessionID: string
    sessionTitle: string
    isFocus: boolean
    config: RemoteConfig
    directory?: string
  }): Promise<{ text?: string; omittedImages?: OmittedImage[]; separate: boolean; delivered: boolean; end: number }> {
    const context = this.assistantContext(input.sessionID)
    if (!context.text) return { separate: false, delivered: false, end: context.end }
    const prepared = await this.prepareImages(context.text, input.directory)
    if (prepared.markdown.length <= CONTEXT_INLINE_MAX_CHARS) {
      return {
        text: prepared.markdown,
        omittedImages: prepared.omitted,
        separate: false,
        delivered: false,
        end: context.end,
      }
    }

    let sentAll = true
    const cards = assistantContextCards({
      sessionID: input.sessionID,
      sessionTitle: input.sessionTitle,
      isFocus: input.isFocus,
      text: prepared.markdown,
      config: input.config,
      directory: input.directory,
      omittedImages: prepared.omitted,
    })
    for (const card of cards) {
      if (!(await this.sendCard(card))) sentAll = false
    }
    return { separate: true, delivered: sentAll && cards.length > 0, end: context.end }
  }

  private ensureProgress(sessionID: string | undefined): void {
    if (!sessionID || !this.sessionInPushScope(sessionID)) return
    const current = this.progress.get(sessionID)
    if (current && !current.card.finished) {
      if (current.card.waitingForSubagent) {
        // 子任务完成后父会话被唤醒，继续沿用同一张过程卡，不能按“上一轮残留”封口。
        current.card.setSubagentWaiting(false)
        if (!current.suppressed) this.dirty.add(sessionID)
      } else {
        // 上一轮没有收到结束事件就开了新一轮：先把旧卡片封口，避免它永久停在“运行中”。
        this.settleRetryNotice(sessionID, "cancelled")
        current.card.finish("cancelled", "新一轮开始前已自动封口")
        void this.flushProgressNow(sessionID)
      }
    }
    const entry = this.liveProgress(sessionID)
    if (!entry.suppressed) this.dirty.add(sessionID)
  }

  /** 每轮一张过程卡：上一轮已结束时新建卡片，避免补丁打在停在旧位置的消息上。 */
  private liveProgress(sessionID: string): ProgressEntry {
    const current = this.progress.get(sessionID)
    if (current && !current.card.finished) return current
    if (current) {
      if (current.expiry) clearTimeout(current.expiry)
      this.progress.delete(sessionID)
    }
    return this.createProgress(sessionID)
  }

  private createProgress(sessionID: string): ProgressEntry {
    const cached = this.sessions.get(sessionID)
    const isFocus = this.state.focusSessionID === sessionID
    const card = new ProgressCard(sessionID, {
      title: cached?.info.title?.trim() || sessionID.slice(0, 10),
      isFocus,
      agent: cached?.info.agent,
      directory: cached?.info.location?.directory,
    })
    const entry: ProgressEntry = {
      card,
      ready: cached !== undefined,
      suppressed: false,
      lastPatchAt: 0,
      sending: false,
      sendUUID: randomUUID(),
    }
    this.progress.set(sessionID, entry)
    void this.resolveProgress(sessionID)
    return entry
  }

  private async resolveProgress(sessionID: string): Promise<void> {
    const info = await this.getSessionInfo(sessionID)
    const entry = this.progress.get(sessionID)
    if (!entry) return
    if (!info) {
      entry.ready = true
      return
    }
    entry.card.setMeta({
      title: info.title?.trim() || sessionID.slice(0, 10),
      isFocus: this.state.focusSessionID === sessionID,
      agent: info.agent,
      directory: info.location?.directory,
    })
    if (!this.inScope(info)) {
      entry.suppressed = true
      this.dirty.delete(sessionID)
      return
    }
    entry.ready = true
    this.dirty.add(sessionID)
  }

  private updateProgressMeta(sessionID: string | undefined, patch: { title?: string; agent?: string; model?: string; directory?: string }): void {
    if (!sessionID) return
    const entry = this.progress.get(sessionID)
    if (!entry) return
    entry.card.setMeta({ ...patch, isFocus: this.state.focusSessionID === sessionID })
    this.dirty.add(sessionID)
  }

  private updateSessionAgent(sessionID: string | undefined, agent: string): void {
    if (!sessionID) return
    const cached = this.sessions.get(sessionID)
    if (cached) cached.info = { ...cached.info, agent }
    this.updateProgressMeta(sessionID, {})
  }

  /** 模型切换会同时更新会话缓存，避免 15 秒内用旧值渲染“当前模型”。 */
  private updateSessionModel(sessionID: string | undefined, model: unknown): void {
    if (!sessionID) return
    const value = model as { providerID?: unknown; id?: unknown } | undefined
    const providerID = typeof value?.providerID === "string" ? value.providerID : ""
    const id = typeof value?.id === "string" ? value.id : ""
    if (!providerID || !id) return
    const cached = this.sessions.get(sessionID)
    if (cached) cached.info = { ...cached.info, model: { providerID, id } }
    this.updateProgressMeta(sessionID, { model: `${providerID}/${id}` })
  }

  /** 读取模型声明的上下文上限并补进当前过程卡；晚于本轮结束时不再新建卡片。 */
  private async applyModelContextLimit(
    sessionID: string | undefined,
    model: { providerID?: unknown; id?: unknown },
  ): Promise<void> {
    if (!sessionID) return
    const providerID = typeof model.providerID === "string" ? model.providerID : ""
    const modelID = typeof model.id === "string" ? model.id : ""
    if (!providerID || !modelID) return
    const directory = this.sessionDirectorySync(sessionID)
    const limit = await this.modelContextLimit(directory, providerID, modelID)
    const entry = this.progress.get(sessionID)
    if (!entry || entry.card.finished) return
    entry.card.setContextLimit(limit)
    this.dirty.add(sessionID)
  }

  private modelContextLimit(directory: string | undefined, providerID: string, modelID: string): Promise<number | undefined> {
    const ctx = this.ctxForDirectory(directory)
    if (!ctx || typeof ctx.model?.list !== "function") return Promise.resolve(undefined)
    const key = `${this.locations.keyOf(ctx)}|${providerID}/${modelID}`
    const cached = this.modelContextLimits.get(key)
    if (cached) return cached
    const promise = ctx.model
      .list(directory ? { location: { directory } } : undefined)
      .then((result) => {
        const info = result.data.find((item) => item.providerID === providerID && item.id === modelID)
        return info?.limit?.context
      })
      .catch((error) => {
        this.reportProblem(`读取模型上下文上限失败（${providerID}/${modelID}）`, error)
        return undefined
      })
    this.modelContextLimits.set(key, promise)
    return promise
  }

  // ---------------------------------------------------------------- progress flush

  private flushProgress(): void {
    if (!this.client || !this.state.enabled) return
    const config = this.getConfig()
    if (!config.progress.enabled) return
    const now = Date.now()

    for (const sessionID of [...this.dirty]) {
      const entry = this.progress.get(sessionID)
      if (!entry) {
        this.dirty.delete(sessionID)
        continue
      }
      if (!entry.ready || entry.suppressed) continue
      if (entry.sending) continue
      if (now - entry.lastPatchAt < config.progress.intervalMs) continue
      entry.sending = true
      entry.lastPatchAt = now
      this.dirty.delete(sessionID)
      const card = entry.card.render(config)
      void this.sender
        .enqueue(async () => {
          if (!entry.card.messageID) {
            const messageID = await this.client!.sendCard(card, entry.sendUUID)
            entry.card.messageID = messageID
          } else {
            await this.client!.patchCard(entry.card.messageID, card)
          }
        }, `session:${sessionID}`)
        .catch((error) => {
          this.reportProblem(`更新过程卡失败（${sessionID}）`, error)
          // 补丁失败（通常已超过可更新窗口）时，下一拍改为新发一张卡片，避免状态静默停止。
          entry.card.messageID = undefined
          entry.sendUUID = randomUUID()
        })
        .finally(() => {
          entry.sending = false
        })
    }
  }

  private async flushProgressNow(sessionID: string): Promise<void> {
    const entry = this.progress.get(sessionID)
    if (!entry || !this.client || !entry.ready || entry.suppressed) return
    const config = this.getConfig()
    // 关闭过程卡时不再新发；已经存在的卡片仍然封口，避免永远停在“运行中”。
    if (!config.progress.enabled && !entry.card.messageID) return
    const card = entry.card.render(config)
    const existingMessageID = entry.card.messageID
    try {
      if (!existingMessageID) {
        entry.card.messageID = await this.sender.enqueue(
          () => this.client!.sendCard(card, entry.sendUUID),
          `session:${sessionID}`,
        )
      } else {
        await this.sender.enqueue(() => this.client!.patchCard(existingMessageID, card), `session:${sessionID}`)
      }
    } catch (error) {
      this.reportProblem(`封口过程卡失败（${sessionID}）`, error)
      if (existingMessageID) {
        // 旧卡片已不可更新时补发一张最终态卡片；不会递归重试。
        entry.card.messageID = undefined
        entry.sendUUID = randomUUID()
        await this.flushProgressNow(sessionID)
      }
    }
  }

  // ---------------------------------------------------------------- interactions

  /** 清理长时间不用的会话缓存，避免多项目长期运行时无界增长。 */
  private pruneCaches(now: number): void {
    const focus = this.state.focusSessionID
    if (this.sessions.size > 2000) {
      for (const [id, entry] of this.sessions) {
        if (id !== focus && now - entry.at > 5 * 60_000) this.sessions.delete(id)
      }
    }
    if (this.sessionDirectories.size > 5000) {
      for (const id of [...this.sessionDirectories.keys()]) {
        if (this.sessionDirectories.size <= 4000) break
        if (id !== focus && !this.sessions.has(id)) this.sessionDirectories.delete(id)
      }
    }
    if (this.recentCommands.length > 100) this.recentCommands = this.recentCommands.slice(-100)
  }

  /** 周期性清理超时的输入模式与目录选择并提示用户；权限与提问的生命周期由服务端决定。 */
  private async reapInteractions(): Promise<void> {
    if (!this.client || !this.state.enabled) return
    const expiredPicker = this.picker.expire()
    if (expiredPicker) {
      logInfo(`工作区选择超时：${expiredPicker.directory}`)
      if (expiredPicker.messageID) {
        await this.updateCard(
          expiredPicker.messageID,
          workspaceResultCard({
            notice: "选择工作区已超时（10 分钟），未做任何改动。",
            directory: this.currentWorkspace(),
            title: "📂 选择已超时",
          }),
        )
      }
      await this.sendText("选择工作区已超时（10 分钟），已退出。没有切换工作区，也没有新建会话。")
    }
    for (const entry of this.interactions.expireInputs()) {
      const title = (entry.formID ? this.formViews.get(entry.formID)?.sessionTitle : undefined)
        ?? entry.sessionID.slice(0, 10)
      await this.sendText(`输入模式已超时（10 分钟），已退出。会话「${title}」的提问仍可点击输入按钮或使用 /answer。`)
    }
  }

  /** 会话结束、删除或归档时清理该会话的权限卡内容缓存。 */
  private forgetPermissionViews(sessionID: string): void {
    for (const [requestID, view] of this.permissionViews) {
      if (view.sessionID === sessionID) this.permissionViews.delete(requestID)
    }
  }

  /** 会话已不存在时清理缓存、待处理交互与会话列表序号。 */
  private forgetSession(sessionID: string): void {
    this.sessions.delete(sessionID)
    this.sessionDirectories.delete(sessionID)
    this.interactions.removeSession(sessionID)
    this.forgetPermissionViews(sessionID)
    this.lastSessions = []
  }

  /** 把该会话剩余的权限卡与提问卡标记为指定状态，并清空输入模式。 */
  private async clearSessionInteractions(sessionID: string, label: string): Promise<void> {
    const input = this.interactions.input(sessionID)
    if (input) this.interactions.clearInput(sessionID)
    for (const entry of this.interactions.pending(sessionID)) {
      if (entry.kind === "permission") await this.settlePermissionCard(entry.id, label, entry)
      else await this.onFormSettled(entry.id, label)
    }
  }

  private async cancelForm(entry: Interaction, message: string): Promise<void> {
    try {
      const ctx = this.ctxForSession(entry.sessionID)
      if (ctx) await ctx.session.form.cancel({ sessionID: entry.sessionID, formID: entry.id, message })
    } catch (error) {
      this.reportProblem(`取消提问失败（${entry.id}）`, error)
    }
    await this.onFormSettled(entry.id, "已取消")
  }

  /** /cancel 与中断按钮共用：拒绝待处理权限、取消提问、退出输入模式。 */
  async cancelInteractions(): Promise<string> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) return "当前没有焦点会话。"
    let count = 0
    for (const entry of [...this.interactions.pending(sessionID)]) {
      if (entry.kind === "permission") {
        try {
          await this.replyPermission({ sessionID, requestID: entry.id, decision: "reject" })
        } catch (error) {
          this.reportProblem(`取消权限请求失败（${entry.id}）`, error)
        }
        await this.settlePermissionCard(entry.id, "已取消", entry)
      } else {
        await this.cancelForm(entry, "用户取消")
      }
      count += 1
    }
    if (this.interactions.clearInput(sessionID)) count += 1
    return count > 0 ? `已取消 ${count} 个待处理交互。` : "当前没有待处理的交互。"
  }

  // ---------------------------------------------------------------- session lifecycle

  /** 记录后台子任务作业：只关心运行中的 subagent，结束事件按 job id 清理。 */
  private trackSubagentJob(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return
    const info = raw as Record<string, unknown>
    if (info.kind !== "subagent") return
    const id = typeof info.id === "string" ? info.id : ""
    const sessionID = typeof info.sessionID === "string" ? info.sessionID : ""
    if (!id || !sessionID) return
    if (info.status !== "running") {
      this.activeSubagentJobs.delete(id)
      return
    }
    this.activeSubagentJobs.set(id, {
      id,
      sessionID,
      childSessionID: typeof info.childSessionID === "string" ? info.childSessionID : undefined,
      agent: typeof info.agent === "string" ? info.agent : undefined,
      description: typeof info.description === "string" ? info.description : undefined,
    })
  }

  private sessionParentID(sessionID: string): string | undefined {
    return this.sessionParents.get(sessionID) ?? this.sessions.get(sessionID)?.info.parentID
  }

  private isDescendantSession(sessionID: string, ancestorID: string): boolean {
    let current: string | undefined = sessionID
    const seen = new Set<string>()
    while (current && !seen.has(current)) {
      if (current === ancestorID) return true
      seen.add(current)
      current = this.sessionParentID(current)
    }
    return false
  }

  /**
   * 找出仍在该会话（含其后代）运行的后台子任务。
   * 优先用实时 job 事件；插件中途加载错过事件时，再查直接子会话的 busy 状态兜底。
   */
  private async activeSubagentJobsFor(sessionID: string | undefined): Promise<SubagentJobState[]> {
    if (!sessionID) return []
    const tracked = [...this.activeSubagentJobs.values()].filter((job) => this.isDescendantSession(job.sessionID, sessionID))
    if (tracked.length > 0) return tracked

    const ctx = this.ctxForSession(sessionID)
    if (!ctx || typeof ctx.session?.list !== "function") return []
    const directory = this.sessions.get(sessionID)?.info.location?.directory ?? this.sessionDirectorySync(sessionID)
    try {
      const result = await ctx.session.list({
        parentID: sessionID,
        archived: false,
        limit: 50,
        order: "desc",
        ...(directory ? { directory } : {}),
      })
      const items = (result?.data ?? []) as unknown as SessionInfoLike[]
      return items
        .filter((info) => {
          const busy = info.time?.busy
          return typeof busy === "number" && (info.time?.idle ?? 0) < busy
        })
        .map((info) => ({
          id: `session:${info.id}`,
          sessionID,
          childSessionID: info.id,
          agent: info.agent,
          description: info.title,
        }))
    } catch (error) {
      logWarn(`检查运行中的子任务失败（${sessionID}）`, errorMessage(error))
      return []
    }
  }

  /**
   * 父会话只是在等待后台子任务：保持本轮未结束，不发完成结果、不释放反应、不清理交互。
   * 默认不把暂停文案推到卡片上；开启 `notifications.subagentRunning` 时过程卡显示「⚪ 子任务运行中」。
   */
  private async onExecutionWaiting(sessionID: string | undefined, config: RemoteConfig): Promise<void> {
    if (!sessionID) return
    const entry = this.progress.get(sessionID)
    if (!entry || entry.card.finished) return
    entry.card.setSubagentWaiting(true)
    let changed = false
    if (!config.notifications.subagentRunning) {
      // 默认不把暂停文案发出去；也清掉待发送文本，避免之后被当成最终结果复用。
      changed = entry.card.undeliveredText().text.trim().length > 0
      entry.card.resetText()
    }
    if (!entry.suppressed) this.dirty.add(sessionID)
    if (!entry.suppressed && (config.notifications.subagentRunning || (changed && entry.card.messageID))) {
      await this.flushProgressNow(sessionID)
    }
    logInfo(`会话等待后台子任务，保持运行状态（${sessionID}）`)
  }

  private async onExecutionEnd(sessionID: string | undefined, status: "done" | "error" | "cancelled", detail?: string): Promise<void> {
    if (!sessionID) return
    // 一轮结束后，仍挂着的权限/提问不会再被本轮处理，统一标记为失效。
    await this.clearSessionInteractions(sessionID, "已失效")
    const entry = this.progress.get(sessionID)
    const config = this.getConfig()
    const focus = this.state.focusSessionID === sessionID
    if (status === "error") this.settleRetryNotice(sessionID, "failed")
    else if (status === "cancelled") this.settleRetryNotice(sessionID, "cancelled")
    else this.recoverRetry(sessionID)
    const info = await this.getSessionInfo(sessionID)
    const title = info?.title?.trim() || sessionID.slice(0, 10)
    const directory = info?.location?.directory ?? this.sessionDirectorySync(sessionID)
    const inScope = info ? this.inScope(info) : true

    if (entry) {
      // 结果卡继承过程卡的上下文上限；模型列表请求若尚未结算，这里等它落定。
      if (info?.model) await this.applyModelContextLimit(sessionID, info.model)
      entry.card.finish(status, status === "error" ? detail : undefined)
      await this.flushProgressNow(sessionID)
    }

    if (inScope && this.client) {
      if (status === "done") {
        const text = entry?.card.finalText() || (await this.lastAssistantText(sessionID))
        const plan = (entry?.card.meta.agent ?? info?.agent) === "plan"
        const usage = entry?.card.usageInfo() ?? { durationMs: 0 }
        let delivered = false
        if (plan && config.notifications.plan) {
          const prepared = await this.prepareImages(text, directory)
          delivered = Boolean(await this.sendCard(planCard({
            sessionID,
            sessionTitle: title,
            isFocus: focus,
            text: prepared.markdown,
            config,
            usage,
            directory,
            omittedImages: prepared.omitted,
          })))
        } else if (config.result.notify && config.notifications.complete) {
          if (config.result.mode === "text") {
            delivered = await this.sendText(text.trim().length > 0 ? text : "（本轮没有文本输出）")
          } else {
            const prepared = await this.prepareImages(text, directory)
            const cards = resultCards({
              sessionID,
              sessionTitle: title,
              isFocus: focus,
              text: prepared.markdown,
              config,
              usage,
              directory,
              omittedImages: prepared.omitted,
            })
            for (const card of cards) {
              const sent = Boolean(await this.sendCard(card))
              delivered = delivered || sent
            }
          }
        }
        // 结果已经单独发出后，过程卡只保留思考与工具，去掉重复的回答正文。
        if (delivered && entry?.card.markResultDelivered()) {
          await this.flushProgressNow(sessionID)
        }
      } else if (status === "error" && config.notifications.error) {
        await this.sendCard(errorCard({ sessionID, sessionTitle: title, isFocus: focus, message: detail ?? "未知错误", directory }))
      } else if (status === "cancelled" && config.notifications.interrupted) {
        await this.sendCard(cancelledCard({ sessionID, sessionTitle: title, isFocus: focus, reason: detail ?? "unknown", directory }))
      }
    }

    if (entry) {
      this.dirty.delete(sessionID)
      if (entry.expiry) clearTimeout(entry.expiry)
      entry.expiry = setTimeout(() => {
        if (this.progress.get(sessionID) === entry) this.progress.delete(sessionID)
      }, 30_000)
    }
    await this.releaseReactions(sessionID)
  }

  private async onInbox(data: Record<string, any>, config: RemoteConfig): Promise<void> {
    const item = data.item ?? {}
    if (item.type !== "user") return
    if (!config.mirror.localUserMessages) return
    const payload = item.payload ?? {}
    if (payload.metadata && typeof payload.metadata === "object" && payload.metadata.feishu) return
    const sessionID = String(data.sessionID ?? "")
    if (!sessionID) return
    const info = await this.getSessionInfo(sessionID)
    if (!info || !this.inScope(info)) return
    const text = String(payload.text ?? "")
    const files = Array.isArray(payload.files) ? payload.files.map((file: any) => String(file?.name ?? file?.uri ?? "")) : []
    if (text.trim().length === 0 && files.length === 0) return
    const now = Date.now()
    const echoIndex = this.recentCommands.findIndex(
      (item) => item.sessionID === sessionID && now - item.at < 15_000 && text.trim().startsWith(item.text),
    )
    if (echoIndex >= 0) {
      this.recentCommands.splice(echoIndex, 1)
      return
    }
    this.lastSessions = []
    await this.sendCard(
      userMessageCard({
        sessionID,
        sessionTitle: info.title?.trim() || sessionID.slice(0, 10),
        isFocus: this.state.focusSessionID === sessionID,
        text: text.length > 1500 ? `${text.slice(0, 1500)}…` : text,
        files,
        directory: info.location?.directory,
      }),
    )
  }

  private async onSessionCreated(data: Record<string, any>): Promise<void> {
    const sessionID = String(data.sessionID ?? "")
    if (!sessionID) return
    const scope = this.getConfig().mirror.sessions
    if (scope === "none") return
    if (scope === "focus" && sessionID !== this.state.focusSessionID) return
    if (scope === "root" && data.parentID) return
    const info = await this.getSessionInfo(sessionID, true)
    const title = info?.title?.trim() || data.title || sessionID.slice(0, 10)
    await this.sendCard(
      userMessageCard({
        sessionID,
        sessionTitle: title,
        isFocus: this.state.focusSessionID === sessionID,
        text: "新会话已创建。",
        files: [],
        status: SESSION_STATUS.newSession,
        directory: info?.location?.directory,
      }),
    )
  }

  // ---------------------------------------------------------------- permissions

  private async onPermissionAsked(data: Record<string, any>, config: RemoteConfig): Promise<void> {
    if (!config.notifications.permission) return
    const sessionID = String(data.sessionID ?? "")
    const requestID = String(data.id ?? "")
    if (!sessionID || !requestID) return
    const info = await this.getSessionInfo(sessionID)
    if (info && !this.inScope(info)) return
    const title = info?.title?.trim() || sessionID.slice(0, 10)
    const directory = info?.location?.directory
    // 先登记再准备卡片：权限请求一旦出现就应拦截新输入，卡片晚到也不能让请求处于“未登记”状态。
    this.interactions.trackPermission({
      id: requestID,
      sessionID,
      directory: directory ?? this.sessionDirectorySync(sessionID),
    })
    logInfo(`权限请求已登记：${requestID}（会话 ${sessionID}）`)
    const context = await this.deliverAssistantContext({
      sessionID,
      sessionTitle: title,
      isFocus: this.state.focusSessionID === sessionID,
      config,
      directory,
    })
    const resources = Array.isArray(data.resources) ? data.resources.map(String) : []
    const metadata =
      typeof data.metadata === "object" && data.metadata !== null && !Array.isArray(data.metadata)
        ? (data.metadata as Record<string, unknown>)
        : undefined
    const wildcard = resources.length > 0 && resources.every((item) => item.trim() === "*")
    const hasMetadataDetail =
      metadata?.input !== undefined || (typeof metadata?.command === "string" && metadata.command.trim().length > 0)
    const toolCall =
      wildcard && !hasMetadataDetail ? await this.resolvePermissionToolCall(sessionID, data.source) : undefined
    const view: PermissionView = {
      requestID,
      sessionID,
      sessionTitle: title,
      isFocus: this.state.focusSessionID === sessionID,
      action: String(data.action ?? "unknown"),
      resources,
      message: typeof data.message === "string" ? data.message : undefined,
      metadata,
      toolCall,
      directory,
      context: context.text,
      contextSeparate: context.separate,
      contextOmittedImages: context.omittedImages,
    }
    this.permissionViews.set(requestID, view)
    const card = permissionCard(view)
    const messageID = await this.sendCard(card)
    if (!messageID) await this.sendText(`权限卡片发送失败（请求 ${requestID}），请在本地 TUI 处理，或发送 /cancel。`)
    else this.interactions.setPermissionMessage(requestID, messageID)
    logInfo(`权限卡片已发送：${requestID}（${messageID ?? "失败"}）`)
    const contextDelivered = context.delivered || Boolean(messageID && context.text)
    if (contextDelivered) this.markAssistantContextDelivered(sessionID, context.end)
  }

  /**
   * 通配符权限没有携带具体资源时，按事件里的工具调用来源还原 AI 实际尝试执行的内容。
   * 优先读过程卡已记录的输入（与 TUI 同源、早于消息持久化），进程内没有时再查会话消息。
   */
  private async resolvePermissionToolCall(
    sessionID: string,
    source: unknown,
  ): Promise<PermissionView["toolCall"]> {
    if (typeof source !== "object" || source === null) return undefined
    const record = source as Record<string, unknown>
    if (record.type !== "tool" || typeof record.id !== "string" || record.id.length === 0) return undefined
    const callID = record.id
    const recorded = this.progress.get(sessionID)?.card.toolCall(callID)
    if (recorded?.input !== undefined) return recorded
    const messageID = typeof record.messageID === "string" ? record.messageID : undefined
    try {
      const ctx = this.ctxForSession(sessionID)
      if (!ctx || typeof ctx.session.context !== "function") return undefined
      const result = await ctx.session.context({ sessionID })
      const messages = Array.isArray(result) ? result : []
      for (const raw of messages) {
        const message = raw as any
        if (message?.type !== "assistant" || (messageID && message.id !== messageID)) continue
        const content = Array.isArray(message.content) ? message.content : []
        for (const part of content) {
          if (part?.type !== "tool" || part.id !== callID) continue
          const name = typeof part.name === "string" && part.name.trim() ? part.name : "tool"
          return { name, input: part.state?.input }
        }
      }
    } catch (error) {
      this.reportProblem("读取权限对应的工具调用失败", error)
    }
    return recorded
  }

  permissionSession(requestID: string): string | undefined {
    return this.interactions.permission(requestID)?.sessionID
  }

  /** 卡片回调自带消息 ID；发送接口尚未返回时也先记住，保证结算能更新原卡片。 */
  rememberPermissionCard(requestID: string, messageID: string): void {
    if (messageID) this.interactions.setPermissionMessage(requestID, messageID)
  }

  private async onPermissionReplied(data: Record<string, any>): Promise<void> {
    const requestID = String(data.requestID ?? "")
    if (!requestID) return
    const entry = this.interactions.permission(requestID)
    const reply = String(data.reply ?? "")
    const label = reply === "once" ? "已允许一次" : reply === "always" ? "已始终允许" : "已拒绝"
    await this.settlePermissionCard(requestID, label, entry)
  }

  private async settlePermissionCard(requestID: string, label: string, entry = this.interactions.permission(requestID)): Promise<void> {
    this.interactions.removePermission(requestID)
    const view = this.permissionViews.get(requestID)
    this.permissionViews.delete(requestID)
    const messageID = entry?.messageID
    if (!messageID || !this.client) return
    const sessionID = entry?.sessionID
    if (sessionID && !this.sessionInPushScope(sessionID)) return
    const info = sessionID ? await this.getSessionInfo(sessionID) : undefined
    const sessionTitle = info?.title?.trim() || view?.sessionTitle || (sessionID ? sessionID.slice(0, 10) : "会话")
    const directory = info?.location?.directory ?? view?.directory
    const isFocus = sessionID === undefined || sessionID === this.state.focusSessionID
    let card: Record<string, unknown>
    if (view) {
      // 保留批准前看到的动作、路径、命令与改动内容，只去掉操作按钮。
      card = permissionCard({ ...view, sessionTitle, isFocus, directory }, label)
    } else {
      const elements: Record<string, unknown>[] = [
        { tag: "markdown", content: `**${label}**（可能来自本地 TUI 或其他客户端）` },
      ]
      const status = { icon: "⚪", label }
      const footer = sessionFooter({ sessionTitle, directory, isFocus, status })
      if (footer) elements.push(footer)
      if (!isFocus && sessionID) elements.push(focusButton(sessionID, sessionTitle))
      card = buildCard({
        title: sessionCardTitle({ isFocus, status, sessionTitle }),
        template: "grey",
        elements,
      })
    }
    try {
      await this.sender.enqueue(
        () => this.client!.patchCard(messageID, card),
        `session:${sessionID ?? "global"}`,
      )
    } catch (error) {
      this.reportProblem("更新权限卡片失败", error)
    }
  }

  async replyPermission(input: { sessionID: string; requestID: string; decision: "once" | "always" | "reject" }): Promise<void> {
    if (this.permissionInFlight.has(input.requestID)) throw new Error("该权限请求正在处理中")
    const ctx = this.requireCtxForSession(input.sessionID)
    this.permissionInFlight.add(input.requestID)
    try {
      await ctx.permission.reply(input)
    } finally {
      this.permissionInFlight.delete(input.requestID)
    }
  }

  // ---------------------------------------------------------------- forms

  private async onFormCreated(data: Record<string, any>, config: RemoteConfig): Promise<void> {
    if (!config.notifications.question) return
    const form = data.form ?? {}
    const formID = String(form.id ?? "")
    const sessionID = String(form.sessionID ?? "")
    if (!formID || !sessionID) return
    const info = await this.getSessionInfo(sessionID)
    if (info && !this.inScope(info)) return
    const directory = info?.location?.directory
    const sessionTitle = info?.title?.trim() || sessionID.slice(0, 10)
    // 先登记再准备卡片：提问一旦创建就应拦截新输入，卡片晚到也不能让问题处于“未登记”状态。
    this.interactions.trackForm({ id: formID, sessionID, directory })
    logInfo(`提问已登记：${formID}（会话 ${sessionID}）`)
    const context = await this.deliverAssistantContext({
      sessionID,
      sessionTitle,
      isFocus: this.state.focusSessionID === sessionID,
      config,
      directory,
    })
    const fields: FormFieldView[] = Array.isArray(form.fields)
      ? form.fields.map((field: any) => ({
        key: String(field.key ?? ""),
        title: String(field.title ?? field.key ?? ""),
        type: String(field.type ?? "string"),
        required: Boolean(field.required),
        description: typeof field.description === "string" ? field.description : undefined,
        options: Array.isArray(field.options)
          ? field.options.map((option: any) => ({
            value: String(option.value ?? ""),
            label: String(option.label ?? option.value ?? ""),
            description: typeof option.description === "string" ? option.description : undefined,
          }))
          : undefined,
        minItems: typeof field.minItems === "number" ? field.minItems : undefined,
        maxItems: typeof field.maxItems === "number" ? field.maxItems : undefined,
        custom: field.custom === true,
      }))
      : []

    const view: FormView = {
      formID,
      sessionID,
      sessionTitle,
      directory,
      title: String(form.title ?? "需要你回答问题"),
      fields,
      answers: {},
      selections: {},
      isFocus: this.state.focusSessionID === sessionID,
      context: context.text,
      contextSeparate: context.separate,
      contextOmittedImages: context.omittedImages,
    }
    this.formViews.set(formID, view)
    const messageID = await this.sendCard(questionCard(view))
    if (!messageID) await this.sendText("提问卡片发送失败，请使用 /answer <字段> <值> 回答。")
    else this.interactions.setFormMessage(formID, messageID)
    logInfo(`提问卡片已发送：${formID}（${messageID ?? "失败"}）`)
    const contextDelivered = context.delivered || Boolean(messageID && context.text)
    if (contextDelivered) this.markAssistantContextDelivered(sessionID, context.end)

    const firstField = fields[0]
    if (fields.length === 1 && firstField && ["string", "number", "integer"].includes(firstField.type)) {
      this.setPendingInput(formID, firstField.key)
    }
  }

  getForm(formID: string): FormView | undefined {
    return this.formViews.get(formID)
  }

  async refreshFormCard(formID: string, messageID?: string): Promise<void> {
    const view = this.formViews.get(formID)
    const target = messageID || this.interactions.form(formID)?.messageID
    if (!view || !target || !this.client) return
    try {
      await this.sender.enqueue(() => this.client!.patchCard(target, questionCard(view)), `session:${view.sessionID}`)
    } catch (error) {
      this.reportProblem("更新询问卡片失败", error)
    }
  }

  async answerField(formID: string, key: string, value: string | number | boolean | string[]): Promise<void> {
    const view = this.formViews.get(formID)
    if (!view) throw new Error("问题已过期")
    const field = view.fields.find((item) => item.key === key)
    if (!field) throw new Error(`未知字段：${key}`)
    // 多选字段只接受字符串数组，自定义输入的单个值先并入选择，提交时再合成为数组。
    if (field.type === "multiselect" && !Array.isArray(value)) {
      const current = view.selections[key] ?? []
      if (!current.includes(String(value))) view.selections[key] = [...current, String(value)]
      return
    }
    view.answers[key] = coerceValue(field, value)
    delete view.selections[key]
  }

  setSelection(formID: string, key: string, value: string): void {
    const view = this.formViews.get(formID)
    if (!view) return
    const field = view.fields.find((item) => item.key === key)
    const current = new Set(view.selections[key] ?? [])
    if (field?.type === "multiselect") {
      if (current.has(value)) current.delete(value)
      else current.add(value)
    } else {
      // 单选字段只保留最后一次选择：累积成数组会让服务端把答案当成多选而拒绝。
      current.clear()
      current.add(value)
    }
    view.selections[key] = [...current]
  }

  async submitForm(formID: string, messageID?: string): Promise<{ ok: boolean; missing: string[] }> {
    const view = this.formViews.get(formID)
    if (!view) throw new Error("问题已过期")
    if (this.formInFlight.has(formID)) throw new Error("该问题正在提交中")
    for (const [key, values] of Object.entries(view.selections)) {
      if (values.length === 0 || view.answers[key] !== undefined) continue
      const field = view.fields.find((item) => item.key === key)
      // 只有 multiselect 接受数组；带选项的 string 等字段只接受单个值。
      if (field?.type === "multiselect") view.answers[key] = [...values]
      else {
        const single = values[values.length - 1]
        if (single !== undefined) view.answers[key] = single
      }
    }
    const missing = view.fields.filter((field) => field.required && view.answers[field.key] === undefined).map((field) => field.title || field.key)
    if (missing.length > 0) return { ok: false, missing }
    const ctx = this.requireCtxForSession(view.sessionID)
    // 回调自带消息 ID 时优先使用，避免发送登记尚未回填就点击提交而无法结算原卡片。
    const target = messageID || this.interactions.form(formID)?.messageID
    this.formInFlight.add(formID)
    try {
      await ctx.session.form.reply({ sessionID: view.sessionID, formID: view.formID, answer: view.answers })
    } finally {
      this.formInFlight.delete(formID)
    }
    this.formViews.delete(formID)
    this.interactions.removeForm(formID)
    this.interactions.clearInput(view.sessionID)
    await this.finishFormCard(view, target, "已回复")
    return { ok: true, missing: [] }
  }

  setPendingInput(formID: string, key: string): void {
    const view = this.formViews.get(formID)
    if (!view) return
    this.interactions.setInput({
      sessionID: view.sessionID,
      formID,
      key,
      directory: view.directory,
      ttlMs: FORM_INPUT_TIMEOUT_MS,
    })
  }

  /**
   * 输入模式的持久提示：toast 一闪而过，用户需要一条能回看的消息确认时限。
   * 卡片上已经写明会话与字段，这里只提醒 10 分钟，不重复会话信息。
   */
  inputModeNotice(formID: string): string | undefined {
    if (!this.formViews.has(formID)) return undefined
    const minutes = Math.round(FORM_INPUT_TIMEOUT_MS / 60_000)
    return `请在 ${minutes} 分钟内发送你的答案，超时会自动退出输入模式。`
  }

  private async onFormSettled(formID: string, label: string, answers?: FormView["answers"]): Promise<void> {
    const view = this.formViews.get(formID)
    const messageID = this.interactions.form(formID)?.messageID
    this.formViews.delete(formID)
    this.interactions.removeForm(formID)
    if (view) {
      this.interactions.clearInput(view.sessionID)
      // 在 TUI 里回答时事件带回答案，镜像卡片也能显示用户选了什么。
      if (answers) Object.assign(view.answers, answers)
    }
    await this.finishFormCard(view, messageID, label)
  }

  /** 提问结束后把原卡片就地改成灰卡：保留题目与答案，回答类按钮全部置灰不可点。 */
  private async finishFormCard(view: FormView | undefined, messageID: string | undefined, label: string): Promise<void> {
    if (!view || !messageID || !this.client) return
    if (!this.sessionInPushScope(view.sessionID)) return
    view.isFocus = view.sessionID === this.state.focusSessionID
    const card = questionCard(view, label)
    const lane = `session:${view.sessionID}`
    // 结算可能发生在卡片回调里：patch 必须等应答帧写出后再发，否则飞书会返回成功但把卡片复原。
    setTimeout(() => {
      void this.sender
        .enqueue(() => this.client!.patchCard(messageID, card), lane)
        .catch((error) => this.reportProblem("更新询问卡片失败", error))
    }, 0)
  }

  // ---------------------------------------------------------------- inbound messages

  private async handleIncoming(message: IncomingMessage): Promise<void> {
    if (!this.state.enabled) return
    if (this.isStaleInbound(message.createTime, `消息 ${message.messageID || "?"}`)) return
    const config = this.getConfig()
    if (!message.senderOpenID?.trim()) {
      this.reportProblem("拒绝缺少发送者 open_id 的消息", "消息事件缺少 sender.sender_id.open_id，无法校验发送者身份，已拒绝处理。")
      return
    }
    if (!this.identityMatches(message)) {
      logWarn(`忽略非配置用户的消息（${message.senderOpenID ?? message.senderUserID ?? "unknown"}）`)
      return
    }
    if (message.messageID && this.seenMessages.duplicate(message.messageID)) {
      logInfo(`忽略重复投递的消息 ${message.messageID}`)
      return
    }
    const firstAdoption = this.state.receiverOpenId === undefined
    if (message.senderOpenID && this.state.receiverOpenId !== message.senderOpenID) {
      this.persist({ receiverOpenId: message.senderOpenID })
    }
    if (message.chatID && this.state.lastChatId !== message.chatID) {
      this.persist({ lastChatId: message.chatID })
      if (this.client) this.client.chatID = message.chatID
    }
    // 首次采纳接收者时回显 open_id，方便用户固化到凭据文件（auto 引导模式的核心体验）。
    if (firstAdoption && message.senderOpenID) {
      logInfo(`已采纳首个私聊发送者为接收者：${message.senderOpenID}`)
      await this.sendText(
        `✅ 已绑定你为接收者。\n你的 open_id：${message.senderOpenID}\n` +
        `建议在凭据文件中固化，避免换设备或清状态后绑错人：\n` +
        `"receiverId": "${message.senderOpenID}",\n"receiverType": "open_id"`,
      )
    }
    if (
      message.messageType
      && !["text", "post", "image", "file"].includes(message.messageType)
      && !message.text
      && message.attachments.length === 0
    ) {
      await this.sendText(`暂不支持 ${message.messageType} 类型消息，请发送文字、图片或文件。`)
      return
    }

    await this.beginReaction(message.messageID)
    let held = false
    try {
      held = await this.processMessage(message, config)
    } finally {
      if (!held) await this.endReaction(message.messageID)
    }
  }

  /** 返回 true 表示消息已交给会话执行，表情保留到本轮执行结束。 */
  private async processMessage(message: IncomingMessage, config: RemoteConfig): Promise<boolean> {
    const text = message.text.trim()
    const focus = this.state.focusSessionID

    if (config.commands.enabled && text.startsWith("/")) {
      const parsed = parseCommand(text)
      if (!parsed) return false
      const nativeCommands = await this.listCommands()
      const resolution = resolveCommandName(parsed.name, nativeCommands.map((command) => command.name))
      const name = resolution.status === "ok" ? resolution.match.name : parsed.name
      const arg = parsed.arg
      // 目录选择期间目标工作区尚未确定：只放行 /cancel（含唯一前缀），避免指令落到未知会话。
      if (this.picker.get()) {
        if (name === "cancel") {
          await this.cancelPicker()
          await this.sendText("已退出工作区选择。")
          return false
        }
        await this.sendText(this.pickerBlockedText())
        return false
      }
      if (focus && name !== "cancel") {
        // 输入模式下收到指令：先退出输入模式，避免下一条普通文本继续被当成旧答案。
        if (this.interactions.input(focus)) {
          this.interactions.clearInput(focus)
          await this.sendText("已退出输入模式，继续执行指令。")
        }
        if (this.interactions.hasPending(focus) && isSessionCommand(name, arg)) {
          await this.sendText("当前有未处理的权限请求或提问，请先处理，或发送 /cancel 取消。")
          return false
        }
      }
      await handleCommand(this, text, message)
      return false
    }

    // 选择期间普通文本、附件与图片一律拒绝：此时没有明确的目标会话。
    if (this.picker.get()) {
      await this.sendText(this.pickerBlockedText())
      return false
    }

    // 输入模式只消费与当前焦点会话匹配的答案；其他会话的输入留给 TTL 或它自己的焦点。
    if (text.length > 0 && focus) {
      const input = this.interactions.input(focus)
      if (input) {
        if (input.expiresAt !== undefined && input.expiresAt <= Date.now()) {
          this.interactions.clearInput(focus)
          await this.sendText("输入模式已超时，已退出。这条消息将按普通消息处理。")
        } else {
          const view = input.formID ? this.formViews.get(input.formID) : undefined
          if (view && input.key && input.formID) {
            await this.answerField(input.formID, input.key, text)
            this.interactions.clearInput(focus)
            await this.refreshFormCard(input.formID)
            await this.sendText("已记录，请点击卡片底部的「提交回答」继续。")
            return false
          }
          this.interactions.clearInput(focus)
        }
      }
    }

    if (text.length === 0 && message.attachments.length === 0) return false

    const sessionID = focus
    if (!sessionID) {
      if (this.currentWorkspace()) {
        await this.sendSessions(0)
        await this.sendText("当前没有焦点会话，请先选择或新建会话。")
      } else {
        await this.sendText("当前没有焦点会话，也没有选择工作区。请先发送 /workspace 选择工作区，再新建会话。")
      }
      return false
    }

    if (this.interactions.hasPending(sessionID)) {
      await this.sendText("当前会话有未处理的权限请求或提问，请先处理，或发送 /cancel 取消。")
      return false
    }

    const lookup = await this.lookupSession(sessionID)
    if (lookup.status === "missing") {
      this.persist({ focusSessionID: undefined })
      await this.reportTargetFailure({ reason: "焦点会话已不存在，已清空焦点" })
      return false
    }
    if (lookup.status === "error") {
      // 瞬时读取失败不得清焦点，避免把用户“踢回”会话列表。
      await this.sendText(`读取焦点会话失败，请稍后重试：${errorMessage(lookup.error)}`)
      return false
    }

    const directory = lookup.info.location?.directory ?? this.sessionDirectorySync(sessionID)
    if (!directory) {
      await this.sendText("无法确定会话所在目录，请重新选择会话。")
      return false
    }

    let attachments: CollectedAttachment[] = []
    try {
      attachments = await this.collectAttachments(message, directory, config)
    } catch (error) {
      await this.sendText(`附件处理失败：${errorMessage(error)}`)
      return false
    }

    try {
      const ctx = this.requireCtxForSession(sessionID)
      // 图片直接作为图片输入；其余文件只给路径，让模型需要时自己读取，避免把大文件塞进上下文。
      const images = attachments.filter((item) => item.mime !== undefined)
      await ctx.session.prompt({
        sessionID,
        text: this.attachmentPromptText(text, attachments),
        files: images.length > 0
          ? images.map((item) => ({ uri: pathToFileURL(item.path).href, name: item.name }))
          : undefined,
        metadata: { feishu: { messageID: message.messageID, chatID: message.chatID } },
      })
      this.holdReaction(message.messageID, sessionID)
      return true
    } catch (error) {
      await this.sendText(`发送到 OpenCode 失败：${errorMessage(error)}`)
      return false
    }
  }

  private identityMatches(message: IncomingMessage): boolean {
    const config = this.getConfig()
    if (message.chatType !== "p2p" && config.chat.dmOnly) return false
    if (this.state.receiverOpenId && message.senderOpenID) {
      return this.state.receiverOpenId === message.senderOpenID
    }
    const type = this.options?.receiverType
    switch (type) {
      case "auto":
        // 引导模式：尚未绑定接收者时，采纳首个私聊发送者。
        return message.chatType === "p2p"
      case "open_id":
        return message.senderOpenID === this.options?.receiverId
      case "user_id":
        return message.senderUserID === this.options?.receiverId
      case "union_id":
        return message.senderUnionID === this.options?.receiverId
      case "chat_id":
        return message.chatID === this.options?.receiverId
      default:
        // 邮箱配置尚未解析出本应用 open_id 且未降级时拒绝，避免把首个陌生私聊当成配置用户；
        // 解析失败（emailFallback）后降级为采纳首个私聊发送者。
        if (type === "email" && !this.state.receiverOpenId && !this.emailFallback) return false
        return message.chatType === "p2p"
    }
  }

  /**
   * 把消息里的图片与文件下载到会话目录下的上传目录。
   * 图片按字节识别 MIME，供后续直接作为图片输入；识别不了的文件只保留路径。
   */
  private async collectAttachments(
    message: IncomingMessage,
    directory: string,
    config: RemoteConfig,
  ): Promise<CollectedAttachment[]> {
    if (!this.client || message.attachments.length === 0) return []
    const targetDir = isAbsolute(config.media.uploadDir) ? config.media.uploadDir : join(directory, config.media.uploadDir)
    mkdirSync(targetDir, { recursive: true })
    const limit = config.media.maxDownloadMb * 1024 * 1024

    const collected: CollectedAttachment[] = []
    for (const attachment of message.attachments) {
      const fallback = attachment.kind === "image" ? "image.png" : `file-${Date.now()}`
      const original = attachment.name?.trim() || fallback
      const ext = extname(original) || (attachment.kind === "image" ? ".png" : "")
      const stamp = new Date().toISOString().replace(/[:.]/g, "-")
      const name = safeName(`${stamp}-${original}${ext && !original.endsWith(ext) ? ext : ""}`)
      const destination = uniquePath(targetDir, name)

      await this.client.downloadResource({
        messageID: message.messageID,
        fileKey: attachment.key,
        type: attachment.kind,
        destination,
      })
      if (statSync(destination).size > limit) {
        rmSync(destination, { force: true })
        throw new Error(`${original} 超过 ${config.media.maxDownloadMb}MB`)
      }
      collected.push({
        path: destination,
        name: original,
        kind: attachment.kind,
        mime: attachment.kind === "image" ? imageMimeOf(destination) : undefined,
      })
    }
    return collected
  }

  /**
   * 组装提示词：`[图片]` / `[附件]` 标记由 `parsePost()` 留在附件原来的位置，这里就地替换成
   * `[IMAGE n]` 或带路径的 `[附件]`；顶层图片/文件消息没有位置，标记追加到末尾。
   * 已经原生送达的图片不再给路径或读取提示，避免模型把同一张图再读一遍。
   */
  private attachmentPromptText(text: string, attachments: CollectedAttachment[]): string {
    if (attachments.length === 0) return text
    const placed = attachments.map((item) => ({ item, placed: false }))
    const take = (kind: CollectedAttachment["kind"]): CollectedAttachment | undefined => {
      const entry = placed.find((candidate) => !candidate.placed && candidate.item.kind === kind)
      if (!entry) return undefined
      entry.placed = true
      return entry.item
    }

    let images = 0
    let needsRead = false
    const mark = (item: CollectedAttachment): string => {
      if (item.mime) {
        images += 1
        return `[IMAGE ${images}]`
      }
      needsRead = true
      return `[附件] \`${item.path}\``
    }

    const segments = text.split(/\[(图片|附件)\]/)
    const body: string[] = []
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index]!
      if (index % 2 === 0) {
        body.push(segment)
        continue
      }
      const item = take(segment === "图片" ? "image" : "file")
      if (item) body.push(mark(item))
    }

    const appended = placed
      .filter((entry) => !entry.placed)
      .map((entry) => mark(entry.item))
    let note = body.join("")
    if (appended.length > 0) {
      note = note.length > 0 ? `${note}\n\n${appended.join("\n")}` : appended.join("\n")
    }
    if (needsRead) {
      const hint = "请使用读取工具查看需要的文件，不要假设附件内容。"
      note = note.length > 0 ? `${note}\n\n${hint}` : hint
    }
    return note
  }

  // ---------------------------------------------------------------- sessions & workspaces

  /** 读取会话并区分“不存在”与“读取失败”；调用方据此决定是否清理焦点。 */
  async lookupSession(sessionID: string, fresh = false): Promise<SessionLookup> {
    const ctx = this.ctxForSession(sessionID)
    if (!ctx) return { status: "error", error: new Error("无法确定该会话所属项目") }
    const cached = this.sessions.get(sessionID)
    if (!fresh && cached && Date.now() - cached.at < SESSION_CACHE_MS) return { status: "ok", info: cached.info }
    const inflight = this.inflightSessions.get(sessionID)
    if (inflight) return inflight
    const promise: Promise<SessionLookup> = ctx.session
      .get({ sessionID })
      .then((info): SessionLookup => {
        if (!info) return { status: "missing" }
        const value = info as unknown as SessionInfoLike
        this.sessions.set(sessionID, { info: value, at: Date.now() })
        this.rememberSessionDirectory(sessionID, value.location?.directory)
        if (typeof value.parentID === "string" && value.parentID) this.sessionParents.set(sessionID, value.parentID)
        return { status: "ok", info: value }
      })
      .catch((error): SessionLookup => {
        if (isMissingSessionError(error)) return { status: "missing" }
        this.reportProblem(`读取会话 ${sessionID} 失败`, error)
        return { status: "error", error }
      })
      .finally(() => {
        this.inflightSessions.delete(sessionID)
      })
    this.inflightSessions.set(sessionID, promise)
    return promise
  }

  async getSessionInfo(sessionID: string, fresh = false): Promise<SessionInfoLike | undefined> {
    const result = await this.lookupSession(sessionID, fresh)
    return result.status === "ok" ? result.info : undefined
  }

  async sessionDirectory(sessionID: string): Promise<string | undefined> {
    const info = await this.getSessionInfo(sessionID)
    // 不回落工作区：会话目录未知时宁可让调用方报错，也不把文件读写带到别的项目。
    return info?.location?.directory ?? this.sessionDirectorySync(sessionID)
  }

  private inScope(info: SessionInfoLike): boolean {
    const config = this.getConfig()
    if (config.mirror.sessions === "none") return false
    if (config.mirror.sessions === "all") return true
    if (config.mirror.sessions === "focus") return info.id === this.state.focusSessionID
    // root 范围只排除子会话，不按工作区过滤：用户明确不需要跨项目过滤。
    return !info.parentID
  }

  /**
   * 统计当前工作区的根会话总数。
   * 服务端游标不是“是否还有下一页”的标记：末页也会返回 next，翻到界外才是空页，
   * 所以这里一直翻到不足一批或空页为止。
   */
  private async countSessions(directory?: string): Promise<number> {
    const ctx = this.ctxForDirectory(directory)
    if (!ctx) return 0
    let cursor: string | undefined
    let total = 0
    for (let batch = 0; batch < SESSION_COUNT_MAX_PAGES; batch += 1) {
      const result = await ctx.session.list({
        parentID: null,
        archived: false,
        limit: SESSION_COUNT_CHUNK,
        order: "desc",
        ...(directory ? { directory } : {}),
        ...(cursor ? { cursor } : {}),
      })
      const items = (result.data ?? []) as unknown as SessionInfoLike[]
      total += items.length
      const next = result.cursor?.next ?? undefined
      if (!next || items.length < SESSION_COUNT_CHUNK) break
      cursor = next
    }
    return total
  }

  /**
   * 按游标读取第 page 页（从 0 开始）；超出总页数时返回最后一页。
   * all 为 true 时不带 directory，读取所有项目的根会话；
   * directoryOverride 用于刷新历史卡片时保持它原本的工作区范围。
   */
  private async fetchSessionPage(page: number, all = false, directoryOverride?: string): Promise<SessionPageData> {
    const directory = all ? undefined : directoryOverride ?? this.currentWorkspace()
    if (!all && !directory) {
      throw new Error("尚未选择工作区，请先用 /workspace 选择，或用 /sessions all 查看全部会话")
    }
    const ctx = this.ctxForDirectory(directory)
    if (!ctx) throw new Error(all ? "飞书插件尚未加载，无法读取会话列表" : "工作区对应的飞书插件未加载，无法读取会话列表")
    const total = await this.countSessions(directory)
    const totalPages = sessionPageCount(total)
    const target = Math.min(Math.max(0, Math.floor(page)), totalPages - 1)
    let cursor: string | undefined
    for (let index = 0; index <= target; index += 1) {
      const result = await ctx.session.list({
        parentID: null,
        archived: false,
        limit: SESSION_PAGE_SIZE,
        order: "desc",
        ...(directory ? { directory } : {}),
        ...(cursor ? { cursor } : {}),
      })
      const next = result.cursor?.next ?? undefined
      const items = (result.data ?? []) as unknown as SessionInfoLike[]
      for (const item of items) this.rememberSessionDirectory(item.id, item.location?.directory)
      if (index < target) {
        if (!next) {
          this.lastSessions = []
          return { sessions: [], page: index, directory, total }
        }
        cursor = next
        continue
      }
      const sessions = this.toSessionSummaries(items, directory)
      this.lastSessions = sessions
      return {
        sessions,
        page: target,
        directory,
        total,
        previous: target > 0 ? (result.cursor?.previous ?? undefined) : undefined,
        next: target + 1 < totalPages ? next : undefined,
      }
    }
    return { sessions: [], page: target, directory, total }
  }

  private toSessionSummaries(items: SessionInfoLike[], directory?: string): SessionSummary[] {
    return items.map((info) => ({
      id: info.id,
      title: info.title?.trim() || info.id.slice(0, 10),
      directory: info.location?.directory ?? directory ?? "",
      agent: info.agent,
      busy: typeof info.time?.busy === "number" && (info.time?.idle ?? 0) < (info.time?.busy ?? 0),
    }))
  }

  async listSessions(page: number): Promise<SessionSummary[]> {
    try {
      return (await this.fetchSessionPage(page)).sessions
    } catch (error) {
      this.reportProblem("读取会话列表失败", error)
      return []
    }
  }

  cachedSessions(): SessionSummary[] {
    return this.lastSessions
  }

  private rememberSessionPage(messageID: string, state: SessionPageState): void {
    this.sessionPages.delete(messageID)
    this.sessionPages.set(messageID, state)
    if (this.sessionPages.size > SESSION_PAGE_CACHE_LIMIT) {
      const oldest = this.sessionPages.keys().next().value
      if (oldest) this.sessionPages.delete(oldest)
    }
  }

  /** updateCard 补发新卡片后，翻页状态要跟到新消息 ID，否则新卡上的按钮会全部失效。 */
  private rebindSessionPage(from: string, to: string): void {
    if (from === to) return
    const state = this.sessionPages.get(from)
    if (!state) return
    this.sessionPages.delete(from)
    this.rememberSessionPage(to, state)
  }

  /** 读取全局会话并汇总活跃情况；失败时返回 undefined，由状态卡显示“读取失败”。 */
  async activity(): Promise<ActivityStats | undefined> {
    const ctx = this.primaryCtx()
    if (!ctx) return undefined
    try {
      const all: SessionInfoLike[] = []
      let cursor: string | undefined
      for (let batch = 0; batch < SESSION_COUNT_MAX_PAGES; batch += 1) {
        const result = await ctx.session.list({
          parentID: null,
          archived: false,
          limit: SESSION_COUNT_CHUNK,
          order: "desc",
          ...(cursor ? { cursor } : {}),
        })
        const items = (result.data ?? []) as unknown as SessionInfoLike[]
        all.push(...items)
        cursor = result.cursor?.next ?? undefined
        if (!cursor || items.length < SESSION_COUNT_CHUNK) break
      }
      return summarizeActivity(all)
    } catch (error) {
      this.reportProblem("读取活跃统计失败", error)
      return undefined
    }
  }

  async listCommands(force = false): Promise<{ name: string; description?: string }[]> {
    const directory = (await this.focusDirectory()) ?? this.currentWorkspace() ?? this.primaryCtx()?.location?.directory ?? ""
    const ctx = this.ctxForDirectory(directory)
    if (!ctx) return []
    const cached = this.commandCache.get(directory)
    if (!force && cached && Date.now() - cached.at < 30_000) return cached.list
    try {
      const result = await ctx.command.list({ location: { directory } })
      const list = (result.data ?? []).map((command) => ({
        name: command.name,
        description: command.description,
      }))
      this.commandCache.set(directory, { at: Date.now(), list })
      return list
    } catch (error) {
      this.reportProblem("读取 OpenCode 指令列表失败", error)
      return cached?.list ?? []
    }
  }

  private async focusDirectory(): Promise<string | undefined> {
    const focus = this.state.focusSessionID
    if (!focus) return this.currentWorkspace()
    const info = await this.getSessionInfo(focus)
    return info?.location?.directory ?? this.currentWorkspace()
  }

  async findCommand(name: string): Promise<{ name: string; description?: string } | undefined> {
    const list = await this.listCommands()
    const lower = name.toLowerCase()
    return list.find((command) => command.name === name) ?? list.find((command) => command.name.toLowerCase() === lower)
  }

  async runCommand(name: string, text: string): Promise<void> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    const ctx = this.requireCtxForSession(sessionID)
    const command = await this.findCommand(name)
    if (!command) throw new Error(`OpenCode 指令不存在：/${name}`)
    await ctx.session.command({ sessionID, name: command.name, text })
    const now = Date.now()
    this.recentCommands = this.recentCommands.filter((item) => now - item.at < 15_000)
    this.recentCommands.push({ sessionID, text: `/${command.name}`, at: now })
  }

  resolveSessionRef(ref: string): string | undefined {
    const value = ref.trim()
    if (!value) return undefined
    if (value.startsWith("ses")) return value
    const index = Number(value)
    if (Number.isInteger(index) && index > 0 && index <= this.lastSessions.length) {
      return this.lastSessions[index - 1]?.id
    }
    const match = this.lastSessions.find((session) => session.title.includes(value))
    return match?.id
  }

  /** 已确认存在的会话直接设为焦点，避免新建会话后再远程查询一次。 */
  private applyFocus(info: SessionInfoLike, fallbackDirectory?: string): void {
    const directory = info.location?.directory ?? fallbackDirectory
    this.rememberSessionDirectory(info.id, directory)
    // 焦点、工作区与会话目录保持一致：切换焦点时把工作区指向该会话所在目录。
    this.persist(directory ? { focusSessionID: info.id, workspaceDirectory: directory } : { focusSessionID: info.id })
    // 仅焦点模式下旧焦点立即失效；不留旧卡片，避免后续事件继续补丁它。
    if (this.getConfig().mirror.sessions === "focus") this.resetNonFocusProgress()
    for (const [id, entry] of this.progress) {
      entry.card.setMeta({ isFocus: id === info.id })
      if (!entry.suppressed) this.dirty.add(id)
    }
    this.emitStatus()
    this.notifyTargetSwitch()
  }

  /**
   * 切换焦点会话或工作区后补发状态卡，让用户确认切换已经生效。
   * 必须异步发送：活跃统计要翻很多页，同步等待会拖垮 3 秒内的卡片回调应答。
   */
  private notifyTargetSwitch(): void {
    void this.sendStatus()
  }

  async setFocus(sessionID: string | undefined): Promise<void> {
    if (!sessionID) {
      this.persist({ focusSessionID: undefined })
      this.emitStatus()
      return
    }
    const lookup = await this.lookupSession(sessionID, true)
    if (lookup.status === "missing") throw new Error("会话不存在")
    if (lookup.status === "error") throw new Error(`读取会话失败：${errorMessage(lookup.error)}`)
    this.applyFocus(lookup.info)
  }

  /**
   * 已知工作区按最近会话活跃时间倒序排列；没有会话或活跃时间相同的按路径字典序。
   * 活跃时间取该目录下会话 `time.updated` 的最大值，与 `/sessions` 的近期活跃口径一致。
   */
  async listWorkspaces(): Promise<string[]> {
    const activity = new Map<string, number>()
    const record = (directory: string | undefined, updatedAt = 0): void => {
      if (!directory) return
      activity.set(directory, Math.max(activity.get(directory) ?? 0, updatedAt))
    }
    const sessionActivity = (info: SessionInfoLike): number =>
      info.time?.updated ?? info.time?.idle ?? info.time?.busy ?? info.time?.created ?? 0

    for (const directory of this.locations.directories()) record(directory)
    for (const directory of this.state.workspaces) record(directory)
    record(this.state.workspaceDirectory)
    for (const cached of this.sessions.values()) {
      record(cached.info.location?.directory, sessionActivity(cached.info))
    }
    if (this.workspaceCache && Date.now() - this.workspaceCache.at < 30_000) {
      for (const [directory, updatedAt] of this.workspaceCache.activity) record(directory, updatedAt)
    } else if (this.primaryCtx()) {
      try {
        const ctx = this.primaryCtx()!
        const discovered = new Map<string, number>()
        let cursor: string | undefined
        for (let batch = 0; batch < SESSION_COUNT_MAX_PAGES; batch += 1) {
          const result = await ctx.session.list({
            limit: SESSION_COUNT_CHUNK,
            order: "desc",
            ...(cursor ? { cursor } : {}),
          })
          const items = (result.data ?? []) as unknown as SessionInfoLike[]
          for (const item of items) {
            const directory = item.location?.directory
            if (directory) {
              discovered.set(directory, Math.max(discovered.get(directory) ?? 0, sessionActivity(item)))
            }
            this.rememberSessionDirectory(item.id, directory)
          }
          cursor = result.cursor?.next ?? undefined
          if (!cursor || items.length < SESSION_COUNT_CHUNK) break
        }
        this.workspaceCache = { at: Date.now(), activity: discovered }
        for (const [directory, updatedAt] of discovered) record(directory, updatedAt)
      } catch (error) {
        this.reportProblem("读取工作区列表失败", error)
      }
    }
    return [...activity.entries()]
      .sort(([directoryA, updatedA], [directoryB, updatedB]) => {
        if (updatedA !== updatedB) return updatedB - updatedA
        return directoryA < directoryB ? -1 : directoryA > directoryB ? 1 : 0
      })
      .map(([directory]) => directory)
  }

  async addWorkspace(directory: string): Promise<void> {
    const absolute = resolve(directory)
    if (!existsSync(absolute) || !statSync(absolute).isDirectory()) {
      throw new Error(`目录不存在：${directory}`)
    }
    const workspaces = [...new Set([...this.state.workspaces, absolute])]
    this.persist({ workspaces })
  }

  /** 新建会话；directory 省略时使用当前工作区。成功后焦点与工作区由 applyFocus 同步。 */
  async createSession(title?: string, directory = this.currentWorkspace()): Promise<string> {
    if (!directory) throw new Error("尚未选择工作区，请先用 /workspace 选择，或用 /ls 浏览目录")
    const ctx = this.ctxForDirectory(directory)
    if (!ctx) throw new Error("工作区对应的飞书插件未加载，无法新建会话")
    const created = await ctx.session.create({
      title: title && title.trim().length > 0 ? title.trim() : undefined,
      location: { directory },
    })
    const info = created as unknown as SessionInfoLike
    this.sessions.set(info.id, { info, at: Date.now() })
    this.applyFocus(info, directory)
    this.lastSessions = []
    return info.id
  }

  // ---------------------------------------------------------------- workspace picker

  /** 选择期间的统一拒绝文案，保证各入口给出一致指引。 */
  private pickerBlockedText(): string {
    return "正在选择工作区：请先在目录选择卡片上完成确认，或发送 /cancel 放弃选择。"
  }

  /** 目录选择的默认起点：当前工作区 → 主 location 目录 → 用户主目录。 */
  private pickerBase(): string {
    return this.currentWorkspace() ?? this.primaryCtx()?.location?.directory ?? homedir()
  }

  /**
   * 目录选择的起点：显式路径 → 当前工作区 → 主 location 目录 → 用户主目录。
   * 这里只是浏览起点，未确认前不会写入状态，也不回落到工作区指针。
   */
  private pickerStart(target?: string): string {
    const base = this.pickerBase()
    return target ? resolveDirectory(target, base) : resolveDirectory(base, base)
  }

  /** /ls：打开目录浏览器。浏览只改插件内状态，不切换工作区、不新建会话。 */
  async openDirectoryBrowser(target?: string, command?: CommandEcho): Promise<void> {
    const directory = this.pickerStart(target)
    const messageID = await this.sendCard(
      directoryBrowserCard({ ...listDirectories(directory), workspace: this.currentWorkspace(), command }),
    )
    if (!messageID) {
      await this.reportTargetFailure({ reason: "目录浏览器发送失败", detail: "未做任何改动，请重试", command })
      return
    }
    this.picker.begin({ messageID, stage: "browse", directory })
    logInfo(`开始选择工作区：${directory}（卡片 ${messageID}）`)
  }

  /**
   * 进入确认阶段。传 messageID 时把发起选择的那张卡片原地更新为确认卡片，
   * 避免“工作区列表”和“确认工作区”各留一张卡片；命令入口没有来源卡片，才新发一张。
   */
  async openWorkspaceConfirm(target: string, command?: CommandEcho, messageID?: string): Promise<void> {
    const directory = this.pickerStart(target)
    const history = await this.workspaceHistory(directory)
    const card = workspaceConfirmCard({ directory, workspace: this.currentWorkspace(), ...history, command })
    const current = messageID ? await this.updateCard(messageID, card) : await this.sendCard(card)
    if (!current) {
      await this.reportTargetFailure({ reason: "工作区确认卡片发送失败", detail: "未做任何改动，请重试", command })
      return
    }
    this.picker.begin({ messageID: current, stage: "confirm", directory })
    logInfo(`确认工作区：${directory}（卡片 ${current}）`)
  }

  /** 只读统计该目录的根会话数量与最近几个会话，供确认卡片展示历史。 */
  private async workspaceHistory(directory: string): Promise<{ total: number; recent: SessionSummary[]; historyError?: string }> {
    const ctx = this.ctxForDirectory(directory)
    if (!ctx) return { total: 0, recent: [], historyError: "当前没有已加载的项目" }
    try {
      const total = await this.countSessions(directory)
      const result = await ctx.session.list({
        parentID: null,
        archived: false,
        limit: 4,
        order: "desc",
        directory,
      })
      const items = (result.data ?? []) as unknown as SessionInfoLike[]
      for (const item of items) this.rememberSessionDirectory(item.id, item.location?.directory)
      return { total, recent: this.toSessionSummaries(items, directory) }
    } catch (error) {
      this.reportProblem(`读取工作区历史失败（${directory}）`, error)
      return { total: 0, recent: [], historyError: errorMessage(error) }
    }
  }

  /** 补丁失败时 updateCard 会补发新卡片，选择器必须跟到新消息上，否则后续按钮全部失效。 */
  private async patchPicker(messageID: string, card: Record<string, unknown>): Promise<boolean> {
    const current = await this.updateCard(messageID, card)
    if (!current) return false
    this.picker.move(current)
    return true
  }

  /** 浏览阶段：进入子目录或上级目录，只更新候选路径。 */
  async pickerNavigate(messageID: string, target: string): Promise<{ ok: boolean; message?: string }> {
    const state = this.picker.accept(messageID)
    if (!state) return { ok: false, message: "该目录卡片已过期，请重新发送 /ls" }
    let listing
    try {
      listing = listDirectories(target)
    } catch (error) {
      return { ok: false, message: `无法读取目录：${errorMessage(error)}` }
    }
    this.picker.update({ stage: "browse", directory: listing.directory })
    const ok = await this.patchPicker(
      messageID,
      directoryBrowserCard({ ...listing, workspace: this.currentWorkspace() }),
    )
    return ok ? { ok: true } : { ok: false, message: "卡片更新失败，请重新发送 /ls" }
  }

  /** 从浏览进入确认：展示该目录的历史，仍然不产生任何副作用。 */
  async pickerChoose(messageID: string): Promise<{ ok: boolean; message?: string }> {
    const state = this.picker.accept(messageID)
    if (!state) return { ok: false, message: "该目录卡片已过期，请重新发送 /ls" }
    const history = await this.workspaceHistory(state.directory)
    this.picker.update({ stage: "confirm" })
    const ok = await this.patchPicker(
      messageID,
      workspaceConfirmCard({ directory: state.directory, workspace: this.currentWorkspace(), ...history }),
    )
    return ok ? { ok: true } : { ok: false, message: "卡片更新失败，请重新发送 /ls" }
  }

  /** 确认阶段返回浏览。 */
  async pickerBack(messageID: string): Promise<{ ok: boolean; message?: string }> {
    const state = this.picker.accept(messageID)
    if (!state) return { ok: false, message: "该卡片已过期，请重新发送 /ls" }
    let listing
    try {
      listing = listDirectories(state.directory)
    } catch (error) {
      return { ok: false, message: `无法读取目录：${errorMessage(error)}` }
    }
    this.picker.update({ stage: "browse", directory: listing.directory })
    const ok = await this.patchPicker(
      messageID,
      directoryBrowserCard({ ...listing, workspace: this.currentWorkspace() }),
    )
    return ok ? { ok: true } : { ok: false, message: "卡片更新失败，请重新发送 /ls" }
  }

  /** 退出选择器；不清空状态文件，因为选择过程从未写入状态。 */
  async cancelPicker(): Promise<boolean> {
    const state = this.picker.get()
    if (!state) return false
    this.picker.clear()
    logInfo(`取消工作区选择：${state.directory}`)
    if (state.messageID) {
      await this.updateCard(
        state.messageID,
        workspaceResultCard({
          notice: "已取消选择工作区，未做任何改动。",
          directory: this.currentWorkspace(),
          title: "📂 已取消选择",
        }),
      )
    }
    return true
  }

  /** 卡片上的取消按钮：只接受当前卡片，旧卡片的取消不会终止新选择。 */
  async pickerCancel(messageID: string): Promise<{ ok: boolean; message?: string }> {
    if (!this.picker.accept(messageID)) return { ok: false, message: "该选择已结束" }
    await this.cancelPicker()
    return { ok: true }
  }

  /** 选择结束后冻结卡片：当前工作区标为已选择，其余按钮置灰，并说明可以开始对话。 */
  private async freezeWorkspacesCard(messageID: string): Promise<void> {
    const workspaces = await this.listWorkspaces()
    await this.updateCard(messageID, workspacesCard({ workspaces, current: this.state.workspaceDirectory, done: true }))
  }

  /** 二次确认后新建会话并打开工作区；失败时保留选择器，用户可以重试或取消。 */
  async pickerOpenNew(messageID: string): Promise<{ ok: boolean; title?: string; message?: string }> {
    const state = this.picker.accept(messageID)
    if (!state) return { ok: false, message: "该选择已过期，请重新发送 /ls 或 /cd" }
    if (this.pickerOpening) return { ok: false, message: "正在打开工作区，请稍候再试" }
    this.pickerOpening = true
    try {
      let sessionID: string
      try {
        sessionID = await this.createSession(undefined, state.directory)
      } catch (error) {
        return { ok: false, message: `新建会话失败：${errorMessage(error)}` }
      }
      const info = await this.getSessionInfo(sessionID, true)
      const title = info?.title?.trim() || sessionID.slice(0, 10)
      this.picker.clear()
      logInfo(`已新建会话并打开工作区：${state.directory}（${sessionID}）`)
      await this.freezeWorkspacesCard(messageID)
      return { ok: true, title }
    } finally {
      this.pickerOpening = false
    }
  }

  /** 二次确认后打开该目录已有的会话；setFocus 会把工作区同步到会话目录。 */
  async pickerOpenSession(messageID: string, sessionID: string): Promise<{ ok: boolean; title?: string; message?: string }> {
    const state = this.picker.accept(messageID)
    if (!state) return { ok: false, message: "该选择已过期，请重新发送 /ls 或 /cd" }
    if (this.pickerOpening) return { ok: false, message: "正在打开工作区，请稍候再试" }
    this.pickerOpening = true
    try {
      try {
        await this.setFocus(sessionID)
      } catch (error) {
        return { ok: false, message: `打开会话失败：${errorMessage(error)}` }
      }
      const info = await this.getSessionInfo(sessionID)
      const title = info?.title?.trim() || sessionID.slice(0, 10)
      this.picker.clear()
      this.lastSessions = []
      logInfo(`已打开已有会话：${sessionID}`)
      await this.freezeWorkspacesCard(messageID)
      return { ok: true, title }
    } finally {
      this.pickerOpening = false
    }
  }

  async switchAgent(agent: string): Promise<void> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    const ctx = this.requireCtxForSession(sessionID)
    await ctx.session.switchAgent({ sessionID, agent })
    this.updateSessionAgent(sessionID, agent)
  }

  /** 读取当前焦点会话（没有焦点时用当前工作区）可用的模型目录，并合并 TUI 的最近使用顺序。 */
  private async modelCatalog(): Promise<{ models: ModelSummary[]; recent: ModelRef[] }> {
    let directory: string | undefined
    try {
      directory = (await this.focusDirectory()) ?? this.currentWorkspace()
    } catch (error) {
      this.reportProblem("读取焦点会话目录失败，模型列表回落到当前工作区", error)
      directory = this.currentWorkspace()
    }
    directory ??= this.primaryCtx()?.location?.directory
    const ctx = this.ctxForDirectory(directory)
    if (!ctx || typeof ctx.model?.list !== "function") throw new Error("飞书插件尚未加载，无法读取模型列表")
    const result = await ctx.model.list(directory ? { location: { directory } } : undefined)
    const models: ModelSummary[] = (result.data ?? [])
      .filter((item) => item.status !== "deprecated" && item.enabled !== false)
      .map((item) => ({
        providerID: item.providerID,
        id: item.id,
        name: item.name || item.id,
        context: item.limit?.context,
      }))
    return { models, recent: readRecentModels() }
  }

  private async currentModelRef(): Promise<ModelRef | undefined> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) return undefined
    try {
      const info = await this.getSessionInfo(sessionID)
      if (!info?.model) return undefined
      return { providerID: info.model.providerID, id: info.model.id }
    } catch (error) {
      this.reportProblem("读取当前模型失败", error)
      return undefined
    }
  }

  private rememberModelPage(messageID: string, state: ModelPageState): void {
    this.modelPages.delete(messageID)
    this.modelPages.set(messageID, state)
    if (this.modelPages.size > MODEL_PAGE_CACHE_LIMIT) {
      const oldest = this.modelPages.keys().next().value
      if (oldest) this.modelPages.delete(oldest)
    }
  }

  private async renderModelsPage(messageID: string, state: ModelPageState): Promise<boolean> {
    const current = await this.currentModelRef()
    const updated = await this.updateCard(
      messageID,
      modelsCard({ models: state.models, current, recent: state.recent, page: state.page }),
    )
    if (!updated) return false
    if (updated !== messageID) this.modelPages.delete(messageID)
    this.rememberModelPage(updated, state)
    return true
  }

  /** 发送模型列表卡片；最近使用优先，其余保持服务端目录顺序。 */
  async sendModels(page = 0, command?: CommandEcho): Promise<void> {
    let catalog: { models: ModelSummary[]; recent: ModelRef[] }
    try {
      catalog = await this.modelCatalog()
    } catch (error) {
      const message = `读取模型列表失败：${errorMessage(error)}`
      await this.sendText(command ? `${commandEchoText(command)}\n\n${message}` : message)
      return
    }
    const models = orderModels(catalog.models, catalog.recent)
    const target = Math.min(Math.max(0, Math.floor(page)), modelPageCount(models.length) - 1)
    const current = await this.currentModelRef()
    const messageID = await this.sendCard(
      modelsCard({ models, current, recent: catalog.recent, page: target, command }),
    )
    if (messageID) this.rememberModelPage(messageID, { page: target, models, recent: catalog.recent })
  }

  /** 翻页只 patch 原卡片，不重新请求模型目录。 */
  async turnModelPage(messageID: string, direction: "prev" | "next"): Promise<{ ok: boolean; message?: string }> {
    if (!this.client || !this.state.enabled) return { ok: false, message: "飞书远程已关闭" }
    const state = this.modelPages.get(messageID)
    if (!state) return { ok: false, message: "翻页信息已过期，请重新发送 /models" }
    const totalPages = modelPageCount(state.models.length)
    const page = direction === "next" ? state.page + 1 : state.page - 1
    if (page < 0) return { ok: false, message: "已经是第一页" }
    if (page >= totalPages) return { ok: false, message: "已经是最后一页" }
    const next = { ...state, page }
    if (!(await this.renderModelsPage(messageID, next))) return { ok: false, message: "更新模型列表失败" }
    return { ok: true }
  }

  /** 焦点变化后原地刷新模型列表的“已选择”状态；不是模型卡片时返回 false。 */
  async refreshModelsCard(messageID: string): Promise<boolean> {
    const state = this.modelPages.get(messageID)
    if (!state) return false
    return this.renderModelsPage(messageID, state)
  }

  private unavailableModelMessage(ref: string, candidates: string[]): string {
    const shown = candidates.slice(0, 10)
    const more = candidates.length > shown.length ? ` 等 ${candidates.length} 个` : ""
    return `模型「${ref}」匹配多个：${shown.join("、")}${more}。请使用 /models 中的序号或完整 provider/model。`
  }

  private async applyModel(sessionID: string, model: ModelRef): Promise<void> {
    const ctx = this.requireCtxForSession(sessionID)
    await ctx.session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.id } })
    this.updateSessionModel(sessionID, model)
    void this.applyModelContextLimit(sessionID, model)
  }

  /** 卡片按钮使用精确的 provider/id，不再做名称解析。 */
  async switchModelByKey(providerID: string, modelID: string, messageID?: string): Promise<void> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    await this.applyModel(sessionID, { providerID, id: modelID })
    if (messageID) await this.refreshModelsCard(messageID)
  }

  /**
   * 按列表序号、完整 provider/id、模型 ID 或名称切换模型。
   * 模型 ID 本身可能包含 `/`，因此先对完整目录做匹配，再决定 provider 与 id。
   */
  async switchModel(ref: string): Promise<ModelSummary> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    const { models, recent } = await this.modelCatalog()
    const resolution = resolveModelRef(ref, orderModels(models, recent))
    if (resolution.status === "none") throw new Error(`找不到模型：${ref}。发送 /models 查看可用模型。`)
    if (resolution.status === "ambiguous") throw new Error(this.unavailableModelMessage(ref, resolution.candidates))
    await this.applyModel(sessionID, resolution.model)
    return resolution.model
  }

  async interrupt(): Promise<void> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    const ctx = this.requireCtxForSession(sessionID)
    await ctx.session.interrupt({ sessionID, resume: false })
    // 中断后旧卡片不再可用，立即清理，避免用户点击一个服务端已失效的请求。
    await this.clearSessionInteractions(sessionID, "已中断")
  }

  async compact(): Promise<void> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    const ctx = this.requireCtxForSession(sessionID)
    await ctx.session.compact({ sessionID })
  }

  async rename(title: string): Promise<void> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    if (!title.trim()) throw new Error("标题不能为空")
    const ctx = this.requireCtxForSession(sessionID)
    await ctx.session.update({ sessionID, title: title.trim() })
    this.sessions.delete(sessionID)
  }

  /** /remove：删除焦点会话并清空焦点；只处理焦点，不支持指定其他会话。 */
  async removeFocusSession(): Promise<{ id: string; title: string }> {
    const sessionID = this.state.focusSessionID
    if (!sessionID) throw new Error("当前没有焦点会话")
    const ctx = this.requireCtxForSession(sessionID)
    const info = await this.getSessionInfo(sessionID)
    this.selfRemovedSessions.add(sessionID)
    try {
      await ctx.session.remove({ sessionID })
      this.forgetSession(sessionID)
      this.persist({ focusSessionID: undefined })
      this.emitStatus()
      // 清空焦点后再刷新列表卡片，这一行会消失且不再带“已选择”。
      await this.forgetSessionFromLists(sessionID)
      return { id: sessionID, title: info?.title?.trim() || sessionID.slice(0, 10) }
    } finally {
      this.selfRemovedSessions.delete(sessionID)
    }
  }

  async answerByKey(key: string, value: string, command?: CommandEcho): Promise<void> {
    const view = [...this.formViews.values()][0]
    if (!view) throw new Error("当前没有待回答的问题")
    const field = view.fields.find((item) => item.key === key)
    if (!field) throw new Error(`未知字段：${key}`)
    const reply = (text: string) => this.sendText(command ? `${commandEchoText(command)}\n\n${text}` : text)
    await this.answerField(view.formID, key, value)
    await this.refreshFormCard(view.formID)
    const result = await this.submitForm(view.formID).catch(async (error) => {
      await reply(`提交回答失败：${errorMessage(error)}`)
      return { ok: true, missing: [] }
    })
    if (!result.ok) await reply(`还需要回答：${result.missing.join("、")}`)
    else await reply("↑ 此问题已回答，将继续任务。")
  }

  // ---------------------------------------------------------------- sending helpers

  /** 统一错误出口：完整原因写日志，并按开关投递到飞书告警通道。 */
  private reportProblem(scene: string, error: unknown, extra: { sessionTitle?: string; directory?: string } = {}): void {
    const detail = errorMessage(error)
    logWarn(scene, detail)
    if (this.client) void this.alertNotifier.report({ scene, detail, ...extra })
  }

  /** 准备正文里的本地图片：成功则内嵌 image_key，失败则保留占位符并返回缺失清单。 */
  private async prepareImages(markdown: string, directory?: string): Promise<PreparedCardImages> {
    try {
      return await this.cardImages.prepare(markdown, directory)
    } catch (error) {
      this.reportProblem("准备卡片图片失败", error)
      const sanitized = sanitizeMarkdownImages(markdown)
      return {
        markdown: sanitized.text,
        omitted: sanitized.removed.map((image) => ({
          path: image.target,
          alt: image.alt || undefined,
          reason: "图片处理失败",
        })),
        embedded: 0,
      }
    }
  }

  private async prepareHistoryTurns(turns: HistoryTurn[], directory?: string): Promise<OmittedImage[]> {
    const omitted: OmittedImage[] = []
    for (const turn of turns) {
      if (turn.assistant.length === 0) continue
      const prepared = await this.prepareImages(turn.assistant.join("\n\n"), directory)
      turn.assistant = [prepared.markdown]
      omitted.push(...prepared.omitted)
    }
    return omitted
  }

  private cloneCard(card: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(JSON.stringify(card)) as Record<string, unknown>
  }

  private isImageKeyRejection(error: unknown): boolean {
    return /200570|invalid image key|image key|imagekey/i.test(errorMessage(error))
  }

  private hasResendAction(card: Record<string, unknown>): boolean {
    try {
      return JSON.stringify(card).includes(`"a":"${ACTION.resendImages}"`)
    } catch {
      return false
    }
  }

  private rememberResendCard(messageID: string | undefined, card: Record<string, unknown>): void {
    if (!messageID || !this.hasResendAction(card)) return
    this.resendCards.delete(messageID)
    this.resendCards.set(messageID, this.cloneCard(card))
    while (this.resendCards.size > 32) {
      const oldest = this.resendCards.keys().next().value
      if (oldest === undefined) break
      this.resendCards.delete(oldest)
    }
  }

  /** 卡片发送失败时的文本降级：清洗掉图片语法后发富文本，再失败尝试纯文本错误提示。 */
  private async sendCardFallback(card: Record<string, unknown>, detail: string): Promise<string | undefined> {
    if (!this.client) return undefined
    const body = sanitizeMarkdownImages(cardToMarkdown(card), { stripKeys: true }).text.trim()
    const notice = [
      "⚠️ 卡片包含无效内容，未完全解析。",
      "显示的内容为降级发送的文本，可能存在缺失。",
      "如确实是 bug 可反映 issue。",
      `报错：${detail}`,
    ].join("\n")
    const content = body ? `${body}\n\n---\n${notice}` : notice
    try {
      const uuid = randomUUID()
      const id = await this.sender.enqueue(() => this.client!.sendMarkdown(content, uuid))
      return id || undefined
    } catch (error) {
      logWarn("卡片降级发送失败，尝试纯文本错误提示", errorMessage(error))
    }
    try {
      const uuid = randomUUID()
      const id = await this.sender.enqueue(() => this.client!.sendText(`⚠️ 飞书消息发送失败。\n原因：${detail}`, uuid))
      return id || undefined
    } catch (error) {
      logWarn("发送错误提示文本失败", errorMessage(error))
      return undefined
    }
  }

  /**
   * 工作区与会话类失败的唯一出口：说明原因，并给出重新选择工作区/会话的入口。
   * 卡片发送失败时退回文本，保证失败一定对用户可见。
   */
  async reportTargetFailure(input: { reason: string; detail?: string; directory?: string; command?: CommandEcho }): Promise<void> {
    logWarn(`需要重新选择工作区或会话：${input.reason}${input.detail ? ` :: ${input.detail}` : ""}`)
    const workspace = this.currentWorkspace()
    const messageID = await this.sendCard(
      targetFailureCard({
        reason: input.reason,
        detail: input.detail,
        directory: input.directory ?? workspace,
        hasWorkspace: Boolean(workspace),
        command: input.command,
      }),
    )
    if (messageID) return
    const advice = "请发送 /ls 或 /workspace 重新选择工作区。"
    await this.sendText(`${input.command ? `${commandEchoText(input.command)}\n\n` : ""}${input.reason}${input.detail ? `：${input.detail}` : ""}。${advice}`)
  }

  async sendCard(card: Record<string, unknown>): Promise<string | undefined> {
    if (!this.client || !this.state.enabled) return undefined
    const uuid = randomUUID()
    try {
      const id = await this.sender.enqueue(() => this.client!.sendCard(card, uuid))
      this.rememberResendCard(id, card)
      return id
    } catch (error) {
      const detail = errorMessage(error)
      logWarn("发送飞书卡片失败", detail)
      if (this.isImageKeyRejection(error)) {
        this.cardImages.clear()
        try {
          const stripped = sanitizeCard(this.cloneCard(card), { stripKeys: true })
          const retryID = await this.sender.enqueue(() => this.client!.sendCard(stripped, randomUUID()))
          this.rememberResendCard(retryID, stripped)
          return retryID
        } catch (retryError) {
          logWarn("去图后重试发送飞书卡片失败", errorMessage(retryError))
        }
      }
      const fallbackID = await this.sendCardFallback(card, detail)
      if (fallbackID) return fallbackID
      this.reportProblem("发送飞书卡片失败", error)
      return undefined
    }
  }

  /** 更新已有卡片；补丁失败时降级为新发一张，返回之后可以继续更新的消息 ID。 */
  async updateCard(messageID: string, card: Record<string, unknown>): Promise<string | undefined> {
    if (!messageID || !this.client || !this.state.enabled) return undefined
    try {
      await this.sender.enqueue(() => this.client!.patchCard(messageID, card))
      this.rememberResendCard(messageID, card)
      return messageID
    } catch (error) {
      logWarn(`更新飞书卡片失败（${messageID}），改为新发卡片`, errorMessage(error))
      if (this.isImageKeyRejection(error)) {
        this.cardImages.clear()
        try {
          const stripped = sanitizeCard(this.cloneCard(card), { stripKeys: true })
          await this.sender.enqueue(() => this.client!.patchCard(messageID, stripped))
          this.rememberResendCard(messageID, stripped)
          return messageID
        } catch (retryError) {
          logWarn(`去图后重试更新飞书卡片失败（${messageID}）`, errorMessage(retryError))
        }
      }
    }
    const sent = await this.sendCard(card)
    return sent || undefined
  }

  async sendText(text: string): Promise<boolean> {
    if (!this.state.enabled || !this.client) return false
    const uuid = randomUUID()
    try {
      await this.sender.enqueue(() => this.client!.sendText(text, uuid))
      return true
    } catch (error) {
      this.reportProblem("发送飞书文本失败", error)
      return false
    }
  }

  /** 富文本提示，不受开关状态约束：关闭前的最后一条消息也要能发出去。 */
  private async sendMarkdownRaw(markdown: string): Promise<void> {
    if (!this.client) return
    const uuid = randomUUID()
    try {
      await this.sender.enqueue(() => this.client!.sendMarkdown(markdown, uuid))
    } catch (error) {
      this.reportProblem("发送飞书富文本失败", error)
    }
  }

  /**
   * 以用户口吻向原会话发送指令，让模型用 send_feishu 工具重新投递缺失图片。
   * 成功后把原卡片上的快捷回复按钮置灰，避免重复触发。
   */
  async requestResendImages(
    sessionID: string,
    paths: string[],
    messageID?: string,
  ): Promise<{ ok: boolean; message: string; cardUpdated?: boolean }> {
    if (!this.client || !this.state.enabled) return { ok: false, message: "飞书远程当前未开启。" }
    const unique = [...new Set(paths.map((path) => path.trim()).filter((path) => path.length > 0))].slice(0, 20)
    if (unique.length === 0) return { ok: false, message: "缺少要重新发送的图片路径。" }
    const key = `${sessionID}|${messageID ?? ""}`
    if (this.resendInFlight.has(key)) return { ok: false, message: "正在请求 AI 重新发送图片，请稍候。" }
    if (this.interactions.hasPending(sessionID)) {
      return { ok: false, message: "当前会话有未处理的权限请求或提问，请先处理，或发送 /cancel 取消。" }
    }
    this.resendInFlight.add(key)
    try {
      const lookup = await this.lookupSession(sessionID)
      if (lookup.status === "missing") return { ok: false, message: "会话已不存在，无法重新发送图片。" }
      if (lookup.status === "error") {
        return { ok: false, message: `读取会话失败：${errorMessage(lookup.error)}` }
      }
      const ctx = this.requireCtxForSession(sessionID)
      const list = unique.map((path) => `- ${markdownInlineCode(path)}`).join("\n")
      const text = [
        "刚才的回复中有图片未能在飞书中显示：",
        list,
        "请调用 send_feishu 工具把上述图片发送到飞书，让用户看到。若图片不在项目目录内、格式不支持或超过 10MB，请先压缩、转换或复制到项目目录后再发送，并向用户说明处理结果。",
      ].join("\n\n")
      await ctx.session.prompt({
        sessionID,
        text,
        metadata: { feishu: { imageResend: true } },
      })
      let cardUpdated = false
      if (messageID) {
        const stored = this.resendCards.get(messageID)
        if (stored) {
          const updated = this.disableResendButtons(this.cloneCard(stored))
          const current = await this.updateCard(messageID, updated)
          if (current) {
            cardUpdated = true
            this.rememberResendCard(current, updated)
          }
        }
      }
      return { ok: true, message: "已请求 AI 将图片发送到飞书。", cardUpdated }
    } catch (error) {
      this.reportProblem("重新发送图片请求失败", error)
      return { ok: false, message: `重新发送图片请求失败：${errorMessage(error)}` }
    } finally {
      this.resendInFlight.delete(key)
    }
  }

  private disableResendButtons(card: Record<string, unknown>): Record<string, unknown> {
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item)
        return
      }
      if (typeof value !== "object" || value === null) return
      const record = value as Record<string, unknown>
      if (record.tag === "button" && Array.isArray(record.behaviors)) {
        const target = record.behaviors.some((behavior: any) => behavior?.value?.a === ACTION.resendImages)
        if (target) {
          record.disabled = true
          record.disabled_tips = { tag: "plain_text", content: "已请求 AI 重新发送图片" }
          if (typeof record.text === "object" && record.text !== null) {
            ;(record.text as Record<string, unknown>).content = "📨 已请求 AI 重新发送图片"
          }
        }
      }
      for (const key of Object.keys(record)) walk(record[key])
    }
    walk(card)
    return card
  }

  private addMessageReaction(messageID: string, emoji: string): Promise<string | undefined> {
    if (!this.client) return Promise.resolve(undefined)
    return this.sender.enqueue(() => this.client!.addReaction(messageID, emoji), "reaction", { retry: false })
  }

  private removeMessageReaction(messageID: string, reactionID: string): Promise<void> {
    if (!this.client) return Promise.resolve()
    return this.sender.enqueue(() => this.client!.removeReaction(messageID, reactionID), "reaction", { retry: false })
  }

  private async beginReaction(messageID: string): Promise<void> {
    const config = this.getConfig()
    if (!config.reaction.enabled) return
    try {
      await this.reactions.begin(messageID, config.reaction.emoji)
    } catch (error) {
      this.reportProblem("添加消息表情失败", error)
    }
  }

  private holdReaction(messageID: string, sessionID: string): void {
    this.reactions.hold(messageID, sessionID)
  }

  private async endReaction(messageID: string): Promise<void> {
    try {
      await this.reactions.end(messageID)
    } catch (error) {
      this.reportProblem("移除消息表情失败", error)
    }
  }

  private async clearReactions(): Promise<void> {
    try {
      await this.reactions.clear()
    } catch (error) {
      this.reportProblem("清理消息表情失败", error)
    }
  }

  private async releaseReactions(sessionID: string): Promise<void> {
    try {
      await this.reactions.release(sessionID)
    } catch (error) {
      this.reportProblem(`清理会话表情失败（${sessionID}）`, error)
    }
  }

  /** 发送状态卡：`/status` 与切换会话/工作区后的回执都用同一张卡，内容保持一致。 */
  async sendStatus(options: { command?: CommandEcho } = {}): Promise<void> {
    const activity = await this.activity()
    await this.sendCard(
      statusCard({
        focus: await this.focusTitle(),
        workspace: this.currentWorkspace(),
        error: this.runtimeError?.message,
        pluginVersion: VERSION,
        opencodeVersion: this.appVersion,
        activity,
        memory: readSystemMemory(),
        thinking: this.cardOption("thinking").value,
        pushScope: MIRROR_SCOPE_LABELS[this.pushScope().value],
        errorAlerts: this.errorAlerts(),
        command: options.command,
      }),
    )
  }

  async focusTitle(): Promise<string | undefined> {
    const focus = this.state.focusSessionID
    if (!focus) return undefined
    const info = await this.getSessionInfo(focus)
    return info?.title?.trim() || focus
  }

  async sendSessions(page: number, all = false, command?: CommandEcho): Promise<void> {
    let result: SessionPageData
    try {
      result = await this.fetchSessionPage(page, all)
    } catch (error) {
      this.reportProblem("读取会话列表失败", error)
      const message = `读取会话列表失败：${errorMessage(error)}`
      await this.sendText(command ? `${commandEchoText(command)}\n\n${message}` : message)
      return
    }
    const messageID = await this.sendCard(
      sessionsCard({
        sessions: result.sessions,
        focusSessionID: this.state.focusSessionID,
        page: result.page,
        total: result.total,
        hasPrevious: Boolean(result.previous),
        hasNext: Boolean(result.next),
        all: result.directory === undefined,
        workspace: result.directory,
        command,
      }),
    )
    if (messageID) {
      this.rememberSessionPage(messageID, {
        directory: result.directory,
        page: result.page,
        previous: result.previous,
        next: result.next,
        sessions: result.sessions,
        total: result.total,
      })
    }
  }

  /** 翻页时只patch原卡片，保证会话列表始终停留在同一个消息里。 */
  async turnSessionPage(messageID: string, direction: "prev" | "next"): Promise<{ ok: boolean; message?: string }> {
    if (!this.client || !this.state.enabled) return { ok: false, message: "飞书远程已关闭" }
    const state = this.sessionPages.get(messageID)
    if (!state) return { ok: false, message: "翻页信息已过期，请重新发送 /sessions" }
    const ctx = this.ctxForDirectory(state.directory)
    if (!ctx) return { ok: false, message: "飞书插件尚未加载，无法翻页" }
    const totalPages = sessionPageCount(state.total)
    const page = direction === "next" ? state.page + 1 : state.page - 1
    if (page < 0) return { ok: false, message: "已经是第一页" }
    if (page >= totalPages) return { ok: false, message: "没有更旧的会话了" }
    const cursor = direction === "next" ? state.next : state.previous
    if (!cursor) return { ok: false, message: "翻页信息已过期，请重新发送 /sessions" }
    try {
      const result = await ctx.session.list({
        parentID: null,
        archived: false,
        limit: SESSION_PAGE_SIZE,
        order: "desc",
        ...(state.directory ? { directory: state.directory } : {}),
        cursor,
      })
      const sessions = this.toSessionSummaries((result.data ?? []) as unknown as SessionInfoLike[], state.directory)
      const next = page + 1 < totalPages ? (result.cursor?.next ?? undefined) : undefined
      const previous = page > 0 ? (result.cursor?.previous ?? undefined) : undefined
      this.lastSessions = sessions
      this.rememberSessionPage(messageID, {
        directory: state.directory,
        page,
        previous,
        next,
        sessions,
        total: state.total,
      })
      const current = await this.updateCard(
        messageID,
        sessionsCard({
          sessions,
          focusSessionID: this.state.focusSessionID,
          page,
          total: state.total,
          hasPrevious: page > 0,
          hasNext: page + 1 < totalPages,
          all: state.directory === undefined,
          workspace: state.directory,
        }),
      )
      if (current) this.rebindSessionPage(messageID, current)
      return { ok: true }
    } catch (error) {
      this.reportProblem("会话翻页失败", error)
      return { ok: false, message: `翻页失败：${errorMessage(error)}` }
    }
  }

  /** 用给定页数据原地渲染列表卡片，并让翻页状态跟到实际消息 ID。 */
  private async renderSessionsPage(messageID: string, result: SessionPageData): Promise<boolean> {
    const current = await this.updateCard(
      messageID,
      sessionsCard({
        sessions: result.sessions,
        focusSessionID: this.state.focusSessionID,
        page: result.page,
        total: result.total,
        hasPrevious: result.page > 0,
        hasNext: result.page + 1 < sessionPageCount(result.total),
        all: result.directory === undefined,
        workspace: result.directory,
      }),
    )
    if (!current) return false
    if (current !== messageID) this.sessionPages.delete(messageID)
    this.rememberSessionPage(current, {
      directory: result.directory,
      page: result.page,
      previous: result.previous,
      next: result.next,
      sessions: result.sessions,
      total: result.total,
    })
    return true
  }

  /** 焦点变化后原地刷新会话列表卡片的勾选状态；不是列表卡片时返回 false。 */
  async refreshSessionsCard(messageID: string): Promise<boolean> {
    const state = this.sessionPages.get(messageID)
    if (!state) return false
    return this.renderSessionsPage(messageID, state)
  }

  /**
   * 重读列表卡片的一页并原地渲染。page 省略时保持卡片当前页，
   * 新建会话这类“新内容在最新一页”的场景才显式传 0。
   * 读取失败时退回缓存页，至少先把勾选状态更新掉。
   */
  async reloadSessionsCard(messageID: string, page?: number): Promise<boolean> {
    const state = this.sessionPages.get(messageID)
    if (!state) return false
    try {
      const result = await this.fetchSessionPage(page ?? state.page, state.directory === undefined, state.directory)
      return await this.renderSessionsPage(messageID, result)
    } catch (error) {
      this.reportProblem("刷新会话列表失败", error)
      return this.refreshSessionsCard(messageID)
    }
  }

  /** 删除或归档会话后刷新包含它的列表卡片：该行必须消失，旧的勾选也不能残留。 */
  private async forgetSessionFromLists(sessionID: string): Promise<void> {
    const targets = [...this.sessionPages.entries()]
      .filter(([, state]) => state.sessions.some((session) => session.id === sessionID))
      .map(([messageID]) => messageID)
    for (const messageID of targets) {
      const state = this.sessionPages.get(messageID)
      if (!state) continue
      // 先本地剔除再重读：即使读取失败走缓存兜底，这一行也不会残留。
      this.rememberSessionPage(messageID, {
        ...state,
        sessions: state.sessions.filter((session) => session.id !== sessionID),
        total: Math.max(0, state.total - 1),
      })
      await this.reloadSessionsCard(messageID)
    }
  }

  async sendWorkspaces(command?: CommandEcho): Promise<void> {
    const workspaces = await this.listWorkspaces()
    await this.sendCard(workspacesCard({ workspaces, current: this.state.workspaceDirectory, command }))
  }

  async sendHelp(command?: CommandEcho, topic?: string): Promise<void> {
    const native = await this.listCommands()
    if (!topic) {
      await this.sendCard(helpCard(native, command))
      return
    }
    const builtin = BUILTIN_HELP.find(
      (entry) => entry.name === topic || entry.aliases?.includes(topic),
    )
    if (builtin) {
      await this.sendCard(builtinHelpCard(builtin, command))
      return
    }
    const nativeCommand = native.find(
      (entry) => entry.name === topic || entry.name.toLowerCase() === topic.toLowerCase(),
    )
    if (nativeCommand) {
      await this.sendCard(nativeHelpCard(nativeCommand, command))
      return
    }
    const text = `未知指令：/${topic}。发送 /help 查看全部指令。`
    await this.sendText(command ? `${commandEchoText(command)}\n\n${text}` : text)
  }

  /** 当前焦点会话的历史轮次摘要；超长时按 result.maxChars 拆成多张带页码的卡片。 */
  async sendHistory(command?: CommandEcho): Promise<void> {
    const sessionID = this.state.focusSessionID
    const reply = (text: string) => this.sendText(command ? `${commandEchoText(command)}\n\n${text}` : text)
    if (!sessionID) {
      await reply("当前没有焦点会话。")
      return
    }

    let messages: unknown[]
    try {
      const ctx = this.requireCtxForSession(sessionID)
      if (typeof ctx.session.context !== "function") throw new Error("当前 OpenCode 版本不支持读取会话上下文")
      const result = await ctx.session.context({ sessionID })
      messages = Array.isArray(result) ? result : []
    } catch (error) {
      await reply(`读取会话历史失败：${errorMessage(error)}`)
      return
    }

    const info = await this.getSessionInfo(sessionID)
    const turns = collectHistory(messages)
    const directory = info?.location?.directory ?? this.sessionDirectorySync(sessionID)
    const omittedImages = await this.prepareHistoryTurns(turns, directory)
    const cards = historyCards({
      sessionID,
      sessionTitle: info?.title?.trim() || sessionID.slice(0, 10),
      isFocus: true,
      turns,
      config: this.getConfig(),
      directory,
      command,
      omittedImages,
    })
    for (const card of cards) {
      // 单张失败已由 sendCard 降级为文本并告警；继续发送后续页，不能静默中断整份历史。
      await this.sendCard(card)
    }
  }

  async handleCardAction(action: IncomingCardAction): Promise<{ toast?: { type: "success" | "error" | "info"; content: string } }> {
    if (!this.state.enabled) return toast("info", "飞书远程已关闭")
    if (this.isStaleInbound(action.createTime, `卡片回调 ${action.messageID || "?"}`)) return {}
    if (this.state.receiverOpenId && action.operatorOpenID && action.operatorOpenID !== this.state.receiverOpenId) {
      return toast("error", "无权操作")
    }
    const kind = typeof action.value.a === "string" ? action.value.a : ""
    // 选择工作区期间目标尚未确定，除选择卡片与失败恢复入口外一律拒绝。
    if (this.picker.get() && !isPickerAction(kind) && !isRecoveryAction(kind)) {
      return toast("info", "正在选择工作区：请先完成确认，或点击选择卡片上的「取消」。")
    }
    // 待处理权限/提问期间，与文本路径一致地阻止换焦点、换工作区与新建会话。
    const focus = this.state.focusSessionID
    if (focus && isTargetChangeAction(kind, action.value) && this.interactions.hasPending(focus)) {
      return toast("info", "当前有未处理的权限请求或提问，请先处理，或发送 /cancel 取消。")
    }
    if (kind === ACTION.resendImages) {
      const target = typeof action.value.sid === "string" ? action.value.sid : ""
      if (target && this.interactions.hasPending(target)) {
        return toast("info", "当前有未处理的权限请求或提问，请先处理，或发送 /cancel 取消。")
      }
    }
    try {
      const result = await handleCardAction(this, action)
      logInfo(`卡片操作 ${kind || "?"}（${action.messageID || "?"}）：${result.toast?.content ?? "无提示"}`)
      return result
    } catch (error) {
      logWarn(`卡片操作失败（${kind || "?"}）`, errorMessage(error))
      if (isTargetChangeAction(kind, action.value)) {
        void this.reportTargetFailure({ reason: "切换会话或工作区失败", detail: errorMessage(error) })
        return toast("error", "操作未完成，已给出重新选择入口")
      }
      return toast("error", errorMessage(error))
    }
  }

  private async lastAssistantText(sessionID: string): Promise<string> {
    try {
      const ctx = this.ctxForSession(sessionID)
      if (!ctx) return ""
      const messages = await ctx.session.context({ sessionID })
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index] as any
        if (message?.type !== "assistant" || !Array.isArray(message.content)) continue
        const text = message.content
          .filter((part: any) => part?.type === "text" && typeof part.text === "string")
          .map((part: any) => part.text)
          .join("\n\n")
        if (text.trim().length > 0) return text
      }
    } catch (error) {
      this.reportProblem("读取最终回答失败", error)
    }
    return ""
  }

  get senderQueue(): Sender {
    return this.sender
  }
}

/** 只有明确的“不存在”才允许清焦点；超时、断线等其余错误保持现状。 */
function isMissingSessionError(error: unknown): boolean {
  const record = error as { status?: unknown; statusCode?: unknown; code?: unknown } | undefined
  const status = record?.status ?? record?.statusCode ?? record?.code
  if (status === 404 || status === "404") return true
  const message = errorMessage(error).toLowerCase()
  return message.includes("not found") || message.includes("不存在") || message.includes("no such session")
}

function coerceValue(field: FormFieldView, value: string | number | boolean | string[]): string | number | boolean | string[] {
  if (Array.isArray(value)) return value
  if (field.type === "number") {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : value
  }
  if (field.type === "integer") {
    const parsed = Number.parseInt(String(value), 10)
    return Number.isFinite(parsed) ? parsed : value
  }
  if (field.type === "boolean") {
    if (typeof value === "boolean") return value
    return String(value).toLowerCase() === "true" || value === "1" || value === "yes"
  }
  return String(value)
}

// -------------------------------------------------------------------- singleton

const REGISTRY_KEY = Symbol.for("opencode-feishu-remote.registry")

interface Registry {
  hub?: Hub
}

function registry(): Registry {
  const scope = globalThis as unknown as Record<symbol, Registry | undefined>
  const existing = scope[REGISTRY_KEY]
  if (existing) return existing
  const created: Registry = {}
  scope[REGISTRY_KEY] = created
  return created
}

export function getHub(): Hub {
  const current = registry()
  if (!current.hub) current.hub = new Hub()
  return current.hub
}
