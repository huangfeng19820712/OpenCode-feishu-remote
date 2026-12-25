import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { DEFAULT_STATE, type RemoteState } from "../src/state"
import type { SessionInfoLike } from "../src/types"
import type { IncomingMessage } from "../src/feishu/client"
import type { ListeningGate } from "../src/feishu/time"
import { Sender } from "../src/feishu/sender"
import { Hub } from "../src/hub"
import { createFakeLocation } from "./support/fake-context"

const root = resolve(".temp", `receiver-bootstrap-${crypto.randomUUID()}`)
const dir = join(root, "workspace")

beforeAll(() => {
  mkdirSync(dir, { recursive: true })
  process.env.OPENCODE_FEISHU_REMOTE_STATE = join(root, "state.json")
  process.env.OPENCODE_FEISHU_REMOTE_CONFIG = join(root, "config.json")
  process.env.OPENCODE_FEISHU_REMOTE_LOG = join(root, "test.log")
  process.env.OPENCODE_FEISHU_REMOTE_MODEL_STATE = join(root, "model.json")
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  delete process.env.OPENCODE_FEISHU_REMOTE_STATE
  delete process.env.OPENCODE_FEISHU_REMOTE_CONFIG
  delete process.env.OPENCODE_FEISHU_REMOTE_LOG
  delete process.env.OPENCODE_FEISHU_REMOTE_MODEL_STATE
})

const hubs: Hub[] = []

afterEach(() => {
  while (hubs.length > 0) {
    const hub = hubs.pop()!
    ;(hub as any).stopTicker()
    ;(hub as any).client?.stop?.()
  }
})

function fakeClient(overrides: { resolveOpenIdByEmail?: () => Promise<string | undefined> } = {}) {
  const calls = {
    sendText: [] as string[],
  }
  const client = {
    start: async () => undefined,
    stop: () => undefined,
    addReaction: async () => "rx_1",
    removeReaction: async () => undefined,
    sendText: async (text: string) => {
      calls.sendText.push(text)
      return "om_text"
    },
    sendMarkdown: async (text: string) => {
      calls.sendText.push(text)
      return "om_md"
    },
    sendCard: async () => "om_card",
    patchCard: async () => undefined,
    resolveOpenIdByEmail: overrides.resolveOpenIdByEmail ?? (async () => undefined),
  }
  return { client, calls }
}

function makeHub(input: {
  state?: Partial<RemoteState>
  receiverType?: "auto" | "email" | "open_id"
  receiverId?: string
  resolveOpenIdByEmail?: () => Promise<string | undefined>
} = {}) {
  const sessions = new Map<string, SessionInfoLike>([
    ["ses_1", { id: "ses_1", title: "测试会话", location: { directory: dir } }],
  ])
  const counter = { value: 0 }
  const location = createFakeLocation(dir, sessions, counter)
  const gate: ListeningGate = { since: 0, calibrated: true }
  const hub = new Hub(async () => gate)
  ;(hub as any).state = {
    ...DEFAULT_STATE,
    workspaces: [],
    enabled: true,
    focusSessionID: "ses_1",
    workspaceDirectory: dir,
    receiverOpenId: undefined,
    ...input.state,
  }
  ;(hub as any).locations.register(location.ctx)
  ;(hub as any).options = {
    appId: "cli_test",
    appSecret: "secret",
    receiverId: input.receiverId ?? "",
    receiverType: input.receiverType ?? "auto",
    baseUrl: "https://open.feishu.cn",
    logLevel: "error",
  }
  const fake = fakeClient({ resolveOpenIdByEmail: input.resolveOpenIdByEmail })
  ;(hub as any).client = fake.client
  ;(hub as any).sender = new Sender(0)
  hubs.push(hub)
  return { hub, location, calls: fake.calls }
}

function message(overrides: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    messageID: "om_1",
    chatID: "oc_1",
    chatType: "p2p",
    messageType: "text",
    text: "你好",
    attachments: [],
    senderOpenID: "ou_stranger",
    ...overrides,
  }
}

describe("auto 引导模式", () => {
  test("首个私聊发送者被采纳为接收者，并回显 open_id", async () => {
    const { hub, location, calls } = makeHub()

    await (hub as any).handleIncoming(message({ senderOpenID: "ou_first", messageID: "om_1" }))

    expect(hub.getState().receiverOpenId).toBe("ou_first")
    expect(location.calls.sessionPrompt).toHaveLength(1)
    const echo = calls.sendText.find((text) => text.includes("已绑定你为接收者"))
    expect(echo).toBeDefined()
    expect(echo).toContain("ou_first")
    expect(echo).toContain('"receiverType": "open_id"')
  })

  test("采纳后只回显一次，后续消息正常处理且其他发送者被拒绝", async () => {
    const { hub, location, calls } = makeHub()

    await (hub as any).handleIncoming(message({ senderOpenID: "ou_first", messageID: "om_1" }))
    await (hub as any).handleIncoming(message({ senderOpenID: "ou_first", messageID: "om_2", text: "第二条" }))
    await (hub as any).handleIncoming(message({ senderOpenID: "ou_other", messageID: "om_3", text: "陌生人" }))

    const echoes = calls.sendText.filter((text) => text.includes("已绑定你为接收者"))
    expect(echoes).toHaveLength(1)
    expect(location.calls.sessionPrompt.map((item) => item.text)).toEqual(["你好", "第二条"])
    expect(hub.getState().receiverOpenId).toBe("ou_first")
  })

  test("群聊消息不触发采纳（dmOnly 默认开启）", async () => {
    const { hub, location, calls } = makeHub()

    await (hub as any).handleIncoming(message({
      chatType: "group",
      chatID: "oc_group",
      senderOpenID: "ou_group_user",
      messageID: "om_g1",
    }))

    expect(hub.getState().receiverOpenId).toBeUndefined()
    expect(location.calls.sessionPrompt).toHaveLength(0)
    expect(calls.sendText).toEqual([])
  })
})

describe("email 解析失败降级", () => {
  test("邮箱解析不出 open_id 时降级采纳首个私聊发送者", async () => {
    const { hub, location, calls } = makeHub({
      receiverType: "email",
      receiverId: "nobody@example.com",
      resolveOpenIdByEmail: async () => undefined,
    })

    await (hub as any).resolveReceiverIdentity()
    expect((hub as any).emailFallback).toBe(true)

    await (hub as any).handleIncoming(message({ senderOpenID: "ou_first", messageID: "om_1" }))

    expect(hub.getState().receiverOpenId).toBe("ou_first")
    expect(location.calls.sessionPrompt).toHaveLength(1)
    expect(calls.sendText.some((text) => text.includes("ou_first"))).toBe(true)
  })

  test("邮箱解析失败前拒绝所有入站消息，不采纳发送者", async () => {
    const { hub, location, calls } = makeHub({
      receiverType: "email",
      receiverId: "nobody@example.com",
    })

    await (hub as any).handleIncoming(message({ senderOpenID: "ou_first", messageID: "om_1" }))

    expect(hub.getState().receiverOpenId).toBeUndefined()
    expect(location.calls.sessionPrompt).toHaveLength(0)
    expect(calls.sendText).toEqual([])
  })

  test("邮箱解析成功时直接固化 open_id，不走采纳回显", async () => {
    const { hub, location, calls } = makeHub({
      receiverType: "email",
      receiverId: "me@example.com",
      resolveOpenIdByEmail: async () => "ou_resolved",
    })

    await (hub as any).resolveReceiverIdentity()
    expect(hub.getState().receiverOpenId).toBe("ou_resolved")
    expect((hub as any).emailFallback).toBe(false)

    await (hub as any).handleIncoming(message({ senderOpenID: "ou_resolved", messageID: "om_1" }))

    expect(location.calls.sessionPrompt).toHaveLength(1)
    expect(calls.sendText.some((text) => text.includes("已绑定你为接收者"))).toBe(false)
  })
})