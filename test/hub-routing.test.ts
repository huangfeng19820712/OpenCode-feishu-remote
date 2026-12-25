import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { DEFAULT_STATE, type RemoteState } from "../src/state"
import { DEFAULT_CONFIG } from "../src/config"
import type { SessionInfoLike } from "../src/types"
import { Hub } from "../src/hub"
import { ACTION } from "../src/cards/actions"
import { createFakeLocation } from "./support/fake-context"

const root = resolve(".temp", `hub-routing-${crypto.randomUUID()}`)
const dirA = join(root, "a")
const dirB = join(root, "b")
const missingDir = join(root, "missing")
const secretsFile = join(root, "secrets.json")

beforeAll(() => {
  mkdirSync(dirA, { recursive: true })
  mkdirSync(dirB, { recursive: true })
  process.env.OPENCODE_FEISHU_REMOTE_STATE = join(root, "state.json")
  process.env.OPENCODE_FEISHU_REMOTE_CONFIG = join(root, "config.json")
  process.env.OPENCODE_FEISHU_REMOTE_LOG = join(root, "test.log")
  process.env.OPENCODE_FEISHU_REMOTE_SECRETS = secretsFile
  process.env.OPENCODE_FEISHU_REMOTE_MODEL_STATE = join(root, "model.json")
  writeFileSync(
    process.env.OPENCODE_FEISHU_REMOTE_STATE,
    JSON.stringify({ schemaVersion: 1, enabled: false, workspaces: [], updatedAt: 0 }),
  )
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  delete process.env.OPENCODE_FEISHU_REMOTE_STATE
  delete process.env.OPENCODE_FEISHU_REMOTE_CONFIG
  delete process.env.OPENCODE_FEISHU_REMOTE_LOG
  delete process.env.OPENCODE_FEISHU_REMOTE_SECRETS
  delete process.env.OPENCODE_FEISHU_REMOTE_MODEL_STATE
})

function seedSessions(): Map<string, SessionInfoLike> {
  return new Map<string, SessionInfoLike>([
    ["ses_a", { id: "ses_a", title: "A 项目会话", location: { directory: dirA } }],
    ["ses_b", { id: "ses_b", title: "B 项目会话", location: { directory: dirB } }],
  ])
}

function makeHub(state: Partial<RemoteState> = {}) {
  const sessions = seedSessions()
  const counter = { value: 0 }
  const a = createFakeLocation(dirA, sessions, counter)
  const b = createFakeLocation(dirB, sessions, counter)
  const hub = new Hub()
  ;(hub as any).state = { ...DEFAULT_STATE, workspaces: [], ...state }
  ;(hub as any).locations.register(a.ctx)
  ;(hub as any).locations.register(b.ctx)
  return { hub, a, b, sessions }
}

function fakeClient() {
  return {
    sendCard: async () => "om_card",
    patchCard: async () => undefined,
    sendText: async () => undefined,
    sendMarkdown: async () => undefined,
    addReaction: async () => "reaction",
    removeReaction: async () => undefined,
    resolveOpenIdByEmail: async () => undefined,
    start: async () => undefined,
    stop: () => undefined,
    downloadResource: async () => undefined,
    sendImage: async () => "om_image",
    sendFile: async () => "om_file",
  }
}

describe("多 location 路由", () => {
  test("B 目录的权限回复命中 B 的 ctx", async () => {
    const { hub, a, b } = makeHub()
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)

    await hub.replyPermission({ sessionID: "ses_b", requestID: "req_b", decision: "once" })

    expect(b.calls.permissionReply).toEqual([{ sessionID: "ses_b", requestID: "req_b", decision: "once" }])
    expect(a.calls.permissionReply).toHaveLength(0)
  })

  test("权限事件用事件 location 记录归属，回复不串到首个 location", async () => {
    const { hub, a, b } = makeHub({ focusSessionID: "ses_a" })
    ;(hub as any).client = fakeClient()
    ;(hub as any).options = {}

    await (hub as any).dispatch({
      id: "ev_permission",
      type: "permission.asked",
      location: { directory: dirB },
      data: { sessionID: "ses_b", id: "req_b", action: "edit", resources: ["src/b.ts"] },
    })
    await hub.replyPermission({ sessionID: "ses_b", requestID: "req_b", decision: "reject" })

    expect(b.calls.permissionReply).toEqual([{ sessionID: "ses_b", requestID: "req_b", decision: "reject" }])
    expect(a.calls.permissionReply).toHaveLength(0)
  })

  test("权限事件把元数据带进卡片", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b" })
    let captured: Record<string, unknown> | undefined
    ;(hub as any).client = {
      ...fakeClient(),
      sendCard: async (card: Record<string, unknown>) => {
        captured = card
        return "om_card"
      },
    }
    ;(hub as any).options = {}

    await (hub as any).dispatch({
      id: "ev_permission_meta",
      type: "permission.asked",
      location: { directory: dirB },
      data: {
        sessionID: "ses_b",
        id: "req_meta",
        action: "edit",
        resources: ["src/b.ts"],
        metadata: {
          files: [{ file: "src/b.ts", patch: "@@ -1 +1 @@\n-old\n+new", additions: 1, deletions: 1 }],
        },
      },
    })

    const text = JSON.stringify(captured)
    expect(text).toContain("src/b.ts")
    expect(text).toContain("改动内容")
    expect(text).toContain("+new")
  })

  test("焦点会话在 B 时普通消息投递到 B 的 ctx", async () => {
    const { hub, a, b } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).client = fakeClient()
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)

    const held = await (hub as any).processMessage(
      { messageID: "om_1", chatID: "oc_1", chatType: "p2p", messageType: "text", text: "继续修复", attachments: [] },
      hub.getConfig(),
    )

    expect(held).toBe(true)
    expect(b.calls.sessionPrompt).toHaveLength(1)
    expect(b.calls.sessionPrompt[0]?.sessionID).toBe("ses_b")
    expect(a.calls.sessionPrompt).toHaveLength(0)
  })

  test("会话列表读取当前工作区，并使用对应 location", async () => {
    const { hub, a, b } = makeHub({ workspaceDirectory: dirB })

    const list = await hub.listSessions(0)

    expect(list.map((session) => session.id)).toEqual(["ses_b"])
    expect(b.calls.sessionList.length).toBeGreaterThan(0)
    expect(b.calls.sessionList.every((args) => args.directory === dirB)).toBe(true)
    expect(a.calls.sessionList).toHaveLength(0)
  })

  test("新建会话在当前工作区用对应 ctx，并同步焦点与工作区", async () => {
    const { hub, a, b } = makeHub({ workspaceDirectory: dirB })

    const sessionID = await hub.createSession("新会话")

    expect(b.calls.sessionCreate).toHaveLength(1)
    expect(b.calls.sessionCreate[0]?.location).toEqual({ directory: dirB })
    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(hub.focusSessionID()).toBe(sessionID)
    expect(hub.getState().workspaceDirectory).toBe(dirB)
  })

  test("切换焦点时工作区跟随会话目录", async () => {
    const { hub } = makeHub({ workspaceDirectory: dirA })
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)

    await hub.setFocus("ses_b")

    expect(hub.focusSessionID()).toBe("ses_b")
    expect(hub.getState().workspaceDirectory).toBe(dirB)
  })

  test("首个 location 卸载后仍能路由到剩余 location", async () => {
    const { hub, a, b } = makeHub()
    ;(hub as any).locations.unregister(a.ctx)
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)

    await hub.replyPermission({ sessionID: "ses_b", requestID: "req_b", decision: "always" })

    expect(b.calls.permissionReply).toHaveLength(1)
  })

  test("会话目录没有对应 location 时报错，而不是串到主 ctx", async () => {
    const { hub } = makeHub()
    ;(hub as any).rememberSessionDirectory("ses_x", missingDir)

    await expect(
      hub.replyPermission({ sessionID: "ses_x", requestID: "req_x", decision: "once" }),
    ).rejects.toThrow("无法确定该会话所属项目")
  })
})

describe("切换后的状态卡", () => {
  /** 切换回执是异步补发的，等发送队列跑完再断言。 */
  function settle(ms = 20): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  /** 卡片里的 Windows 路径在 JSON 中带转义，比较时统一转义。 */
  function escaped(directory: string): string {
    return JSON.stringify(directory).slice(1, -1)
  }

  test("切换焦点后补发状态卡，展示新的焦点与会话标题", async () => {
    const { hub, a, b } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.setFocus("ses_b")
    await settle()

    expect(rec.sentCards).toHaveLength(1)
    const card = JSON.stringify(rec.sentCards[0])
    expect(card).toContain("ℹ️ 状态")
    expect(card).toContain("B 项目会话")
    expect(card).toContain(escaped(dirB))
    // 切换回执与 /status 用同一张卡，同样带全局活跃统计。
    expect(card).toContain("执行中：会话 0 个")
    expect(a.calls.sessionList).toHaveLength(1)
  })

  test("新建会话后补发状态卡，工作区跟着新会话", async () => {
    const { hub } = makeHub({ workspaceDirectory: dirB })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.createSession("新会话")
    await settle()

    expect(rec.sentCards).toHaveLength(1)
    const card = JSON.stringify(rec.sentCards[0])
    expect(card).toContain("新会话")
    expect(card).toContain(escaped(dirB))
  })

  test("卡片切换焦点只补发一张状态卡", async () => {
    const { hub } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    const result = await hub.handleCardAction({
      messageID: "om_list",
      chatID: "oc_1",
      value: { a: ACTION.focus, sid: "ses_b" },
    })
    await settle()

    expect(result.toast?.content).toBe("已切换焦点会话")
    expect(rec.sentCards).toHaveLength(1)
  })
})

describe("会话读取失败的区分", () => {
  test("瞬时读取失败不清空焦点", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).client = fakeClient()
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)
    b.ctx.session.get = async () => {
      throw new Error("request timeout")
    }

    const held = await (hub as any).processMessage(
      { messageID: "om_1", chatID: "oc_1", chatType: "p2p", messageType: "text", text: "继续", attachments: [] },
      hub.getConfig(),
    )

    expect(held).toBe(false)
    expect(hub.focusSessionID()).toBe("ses_b")
    expect(b.calls.sessionPrompt).toHaveLength(0)
  })

  test("明确不存在时才清空焦点", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).client = fakeClient()
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)
    b.ctx.session.get = async () => undefined

    const held = await (hub as any).processMessage(
      { messageID: "om_1", chatID: "oc_1", chatType: "p2p", messageType: "text", text: "继续", attachments: [] },
      hub.getConfig(),
    )

    expect(held).toBe(false)
    expect(hub.focusSessionID()).toBeUndefined()
  })
})

describe("镜像范围", () => {
  test("root 范围镜像所有根会话，不按工作区过滤", () => {
    const { hub } = makeHub({ workspaceDirectory: dirB })

    expect((hub as any).inScope({ id: "ses_b", location: { directory: dirB } })).toBe(true)
    expect((hub as any).inScope({ id: "ses_a", location: { directory: dirA } })).toBe(true)
    expect((hub as any).inScope({ id: "ses_x", location: { directory: missingDir } })).toBe(true)
    expect((hub as any).inScope({ id: "ses_child", parentID: "ses_b", location: { directory: dirB } })).toBe(false)
  })

  test("focus 范围只镜像焦点会话", () => {
    const { hub } = makeHub({ focusSessionID: "ses_a", workspaceDirectory: dirB })
    const config = { ...DEFAULT_CONFIG, mirror: { ...DEFAULT_CONFIG.mirror, sessions: "focus" as const } }
    ;(hub as any).getConfig = () => config

    expect((hub as any).inScope({ id: "ses_a", location: { directory: dirA } })).toBe(true)
    expect((hub as any).inScope({ id: "ses_b", location: { directory: dirB } })).toBe(false)
  })

  test("none 范围不镜像任何会话", () => {
    const { hub } = makeHub({ focusSessionID: "ses_a", workspaceDirectory: dirB })
    const config = { ...DEFAULT_CONFIG, mirror: { ...DEFAULT_CONFIG.mirror, sessions: "none" as const } }
    ;(hub as any).getConfig = () => config

    expect((hub as any).inScope({ id: "ses_a", location: { directory: dirA } })).toBe(false)
    expect((hub as any).inScope({ id: "ses_b", location: { directory: dirB } })).toBe(false)
    expect((hub as any).sessionInPushScope("ses_a")).toBe(false)
  })
})

describe("工作区选择器", () => {
  test("没有显式工作区时拒绝新建会话", async () => {
    const { hub } = makeHub()
    await expect(hub.createSession()).rejects.toThrow("尚未选择工作区")
  })

  test("没有显式工作区时也能开始浏览，且不写入任何状态", async () => {
    const { hub, a, b } = makeHub()
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openDirectoryBrowser()

    expect((hub as any).picker.get()).toMatchObject({ stage: "browse", directory: resolve(dirA) })
    expect(hub.getState().workspaceDirectory).toBeUndefined()
    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(b.calls.sessionCreate).toHaveLength(0)
    expect(rec.sentCards).toHaveLength(1)
    expect(JSON.stringify(rec.sentCards[0])).toContain("选择工作区")
  })

  test("浏览与确认只改候选路径，不切换工作区、不新建会话", async () => {
    const { hub, a, b } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openDirectoryBrowser()
    const picker = (hub as any).picker.get()
    const navigated = await hub.pickerNavigate(picker.messageID, dirB)
    expect(navigated.ok).toBe(true)

    const confirmed = await hub.pickerChoose(picker.messageID)
    expect(confirmed.ok).toBe(true)

    expect((hub as any).picker.get()).toMatchObject({ stage: "confirm", directory: resolve(dirB) })
    expect(hub.getState().workspaceDirectory).toBe(dirA)
    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(b.calls.sessionCreate).toHaveLength(0)
    expect(JSON.stringify(rec.patched.at(-1)?.card)).toContain("B 项目会话")
  })

  test("工作区列表点进确认时原地更新同一张卡片", async () => {
    const { hub } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openWorkspaceConfirm(dirB, undefined, "om_ws")

    expect(rec.sentCards).toHaveLength(0)
    expect(rec.patched).toHaveLength(1)
    expect(rec.patched[0]?.messageID).toBe("om_ws")
    expect(JSON.stringify(rec.patched[0]?.card)).toContain("确认工作区")
    expect((hub as any).picker.get()).toMatchObject({ messageID: "om_ws", stage: "confirm", directory: resolve(dirB) })
  })

  test("二次确认后新建会话并同步焦点与工作区", async () => {
    const { hub, a, b } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openWorkspaceConfirm(dirB)
    const messageID = (hub as any).picker.get().messageID
    const result = await hub.pickerOpenNew(messageID)

    expect(result.ok).toBe(true)
    expect(result.title).toBe("ses_new_1")
    expect(b.calls.sessionCreate).toEqual([{ title: undefined, location: { directory: dirB } }])
    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(hub.focusSessionID()).toBe("ses_new_1")
    expect(hub.getState().workspaceDirectory).toBe(dirB)
    expect((hub as any).picker.get()).toBeUndefined()
    // 成功后只冻结原卡片，不再补发“工作区已就绪”卡片。
    const terminal = JSON.stringify(rec.patched.at(-1)?.card)
    expect(terminal).toContain("✅ 已选择")
    expect(terminal).toContain("已切换到指定工作区，现在可以直接发送消息开始对话。")
    expect(terminal).toContain('"disabled":true')
  })

  test("确认后可以打开该目录已有的会话", async () => {
    const { hub, b } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openWorkspaceConfirm(dirB)
    const messageID = (hub as any).picker.get().messageID
    const result = await hub.pickerOpenSession(messageID, "ses_b")

    expect(result.ok).toBe(true)
    expect(result.title).toBe("B 项目会话")
    expect(hub.focusSessionID()).toBe("ses_b")
    expect(hub.getState().workspaceDirectory).toBe(dirB)
    expect((hub as any).picker.get()).toBeUndefined()
    expect(b.calls.sessionCreate).toHaveLength(0)
    expect(JSON.stringify(rec.patched.at(-1)?.card)).toContain("已切换到指定工作区")
  })

  test("取消选择不产生任何改动", async () => {
    const { hub, a } = makeHub()
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openDirectoryBrowser()
    const messageID = (hub as any).picker.get().messageID
    const result = await hub.pickerCancel(messageID)

    expect(result.ok).toBe(true)
    expect((hub as any).picker.get()).toBeUndefined()
    expect(hub.getState().workspaceDirectory).toBeUndefined()
    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(JSON.stringify(rec.patched.at(-1)?.card)).toContain("未做任何改动")
  })

  test("取消选择后卡片只显示当前工作区，不显示浏览到的候选目录", async () => {
    const { hub } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openDirectoryBrowser()
    const messageID = (hub as any).picker.get().messageID
    await hub.pickerNavigate(messageID, dirB)
    await hub.pickerChoose(messageID)
    await hub.pickerCancel(messageID)

    const card = JSON.stringify(rec.patched.at(-1)?.card)
    expect(card).toContain(JSON.stringify(dirA).slice(1, -1))
    expect(card).not.toContain(JSON.stringify(dirB).slice(1, -1))
    expect(card).toContain("未做任何改动")
  })

  test("旧卡片的操作不会作用于进行中的选择", async () => {
    const { hub } = makeHub()
    ;(hub as any).client = recordingClient().client

    await hub.openWorkspaceConfirm(dirB)
    const result = await hub.pickerNavigate("om_old", dirA)

    expect(result.ok).toBe(false)
    expect(result.message).toContain("已过期")
    expect((hub as any).picker.get()?.directory).toBe(resolve(dirB))
  })

  test("卡片按钮走完浏览、确认、新建的完整流程", async () => {
    const { hub, a, b } = makeHub()
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    await hub.openDirectoryBrowser()
    const messageID = (hub as any).picker.get().messageID

    const click = async (value: Record<string, unknown>) => {
      const result = await hub.handleCardAction({ messageID, chatID: "oc_1", value })
      await new Promise((done) => setTimeout(done, 5))
      return result
    }

    expect((await click({ a: ACTION.dirNavigate, dir: dirB })).toast?.content).toContain("正在进入")
    expect((hub as any).picker.get()).toMatchObject({ stage: "browse", directory: resolve(dirB) })

    await click({ a: ACTION.dirChoose })
    expect((hub as any).picker.get()).toMatchObject({ stage: "confirm", directory: resolve(dirB) })

    await click({ a: ACTION.dirOpenNew })
    expect((hub as any).picker.get()).toBeUndefined()
    expect(b.calls.sessionCreate).toHaveLength(1)
    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(hub.getState().workspaceDirectory).toBe(dirB)
    expect(hub.focusSessionID()).toBe("ses_new_1")
  })

  test("卡片补丁失败降级为新消息时，选择器跟随新卡片", async () => {
    const { hub } = makeHub()
    const rec = recordingClient()
    rec.client.patchCard = async () => {
      throw new Error("not patchable")
    }
    ;(hub as any).client = rec.client

    await hub.openDirectoryBrowser()
    const picker = (hub as any).picker.get()
    const result = await hub.pickerNavigate(picker.messageID, dirB)

    expect(result.ok).toBe(true)
    expect((hub as any).picker.get()?.messageID).toBe("om_card_2")
    expect(rec.sentCards).toHaveLength(2)
  })

  test("模型列表卡片按 TUI 最近使用排序，翻页原地刷新并标记切换结果", async () => {
    const { hub, a } = makeHub({ focusSessionID: "ses_a", workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).state = { ...(hub as any).state, enabled: true }
    a.ctx.model.list = async () => ({
      data: Array.from({ length: 25 }, (_, index) => ({
        id: `m${index + 1}`,
        providerID: "p",
        name: `Model ${index + 1}`,
        status: "active",
        enabled: true,
        limit: { context: 1_048_576 },
      })),
    })
    const modelState = join(root, "model.json")
    writeFileSync(modelState, JSON.stringify({ recent: [{ providerID: "p", modelID: "m25" }] }))
    try {
      await hub.sendModels(0)
      let card = JSON.stringify(rec.sentCards[0])
      expect(card).toContain("第 1 / 3 页")
      expect(card).toContain("1. `p/m25` 🕘")

      await hub.switchModelByKey("p", "m2", "om_card_1")
      expect(a.calls.sessionSwitchModel).toEqual([{ sessionID: "ses_a", model: { providerID: "p", id: "m2" } }])
      card = JSON.stringify(rec.patched.at(-1)?.card)
      expect(card).toContain("`p/m2`")
      expect(card).toContain("当前已在该模型")

      const turned = await hub.turnModelPage("om_card_1", "next")
      expect(turned.ok).toBe(true)
      card = JSON.stringify(rec.patched.at(-1)?.card)
      expect(card).toContain("第 2 / 3 页")
      expect((hub as any).modelPages.get("om_card_1")).toMatchObject({ page: 1 })
    } finally {
      rmSync(modelState, { force: true })
    }
  })

  test("模型列表补丁失败降级为新消息时，翻页状态跟随新卡片", async () => {
    const { hub, a } = makeHub({ focusSessionID: "ses_a", workspaceDirectory: dirA })
    const rec = recordingClient()
    let patches = 0
    rec.client.patchCard = async (messageID: string, card: Record<string, any>) => {
      patches += 1
      if (patches === 1) throw new Error("not patchable")
      rec.patched.push({ messageID, card })
    }
    ;(hub as any).client = rec.client
    ;(hub as any).state = { ...(hub as any).state, enabled: true }
    a.ctx.model.list = async () => ({
      data: Array.from({ length: 15 }, (_, index) => ({
        id: `m${index + 1}`,
        providerID: "p",
        name: `Model ${index + 1}`,
        status: "active",
        enabled: true,
      })),
    })

    await hub.sendModels(0)
    const turned = await hub.turnModelPage("om_card_1", "next")

    expect(turned.ok).toBe(true)
    expect((hub as any).modelPages.has("om_card_1")).toBe(false)
    expect((hub as any).modelPages.get("om_card_2")).toMatchObject({ page: 1 })
    // 新卡片上的按钮必须还能继续翻页。
    const again = await hub.turnModelPage("om_card_2", "prev")
    expect(again.ok).toBe(true)
  })

  test("列表卡片补丁失败降级为新消息时，翻页状态跟随新卡片", async () => {
    const { hub, a } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    let patches = 0
    rec.client.patchCard = async (messageID: string, card: Record<string, any>) => {
      patches += 1
      if (patches === 1) throw new Error("not patchable")
      rec.patched.push({ messageID, card })
    }
    ;(hub as any).client = rec.client
    // 25 个根会话拼出 3 页，游标分页与真实服务端一致：末页也带 next。
    const all = Array.from({ length: 25 }, (_, index) => ({
      id: `ses_${index + 1}`,
      title: `会话 ${index + 1}`,
      location: { directory: dirA },
    }))
    a.ctx.session.list = async (input: Record<string, any>) => {
      if (input.limit === 500) return { data: all, cursor: { next: "ghost" } }
      const start = input.cursor ? Number(String(input.cursor).slice(1)) : 0
      return {
        data: all.slice(start, start + 10),
        cursor: { next: `c${start + 10}`, previous: `p${start}` },
      }
    }

    await hub.sendSessions(0)
    expect((hub as any).sessionPages.has("om_card_1")).toBe(true)

    const turned = await hub.turnSessionPage("om_card_1", "next")

    expect(turned.ok).toBe(true)
    expect((hub as any).sessionPages.has("om_card_1")).toBe(false)
    expect((hub as any).sessionPages.get("om_card_2")).toMatchObject({ page: 1 })
    // 新卡片上的按钮必须还能继续翻页。
    const again = await hub.turnSessionPage("om_card_2", "next")
    expect(again.ok).toBe(true)
    expect(JSON.stringify(rec.patched.at(-1)?.card)).toContain("第 3 / 3 页")
  })

  test("新建会话后重读列表首页，旧的已选择状态被新会话替换", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_a", workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).state = { ...(hub as any).state, enabled: true }

    await hub.sendSessions(0)
    expect(JSON.stringify(rec.sentCards[0])).toContain("✅ 已选择")

    await hub.createSession()
    const reloaded = await hub.reloadSessionsCard("om_card_1")

    expect(reloaded).toBe(true)
    const card = JSON.stringify(rec.patched.at(-1)?.card)
    expect(rec.patched.at(-1)?.messageID).toBe("om_card_1")
    // 新会话在最新一页；旧焦点会话不能继续带勾选。
    expect(card).toContain("ses_new_1")
    expect(card.match(/✅ 已选择/g)).toHaveLength(1)
    expect((hub as any).sessionPages.get("om_card_1")).toMatchObject({ page: 0 })
  })

  test("/rm 后列表卡片删除该会话并清空已选择状态", async () => {
    const { hub, a } = makeHub({ focusSessionID: "ses_a", workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).state = { ...(hub as any).state, enabled: true }

    await hub.sendSessions(0)
    expect(JSON.stringify(rec.sentCards[0])).toContain("✅ 已选择")

    const removed = await hub.removeFocusSession()

    expect(removed.id).toBe("ses_a")
    expect(a.calls.sessionRemove).toEqual([{ sessionID: "ses_a" }])
    const card = JSON.stringify(rec.patched.at(-1)?.card)
    expect(rec.patched.at(-1)?.messageID).toBe("om_card_1")
    expect(card).not.toContain("A 项目会话")
    expect(card).not.toContain("✅ 已选择")
    expect(card).toContain("共 0 个会话")
  })

  test("选择期间普通输入与 /status 被阻止，/cancel 退出选择", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openDirectoryBrowser()
    const message = (text: string) => ({
      messageID: "om_in",
      chatID: "oc_1",
      chatType: "p2p",
      messageType: "text",
      text,
      attachments: [],
    })

    const held = await (hub as any).processMessage(message("继续"), hub.getConfig())
    expect(held).toBe(false)
    expect(b.calls.sessionPrompt).toHaveLength(0)
    expect(rec.sentText.join()).toContain("正在选择工作区")

    await (hub as any).processMessage(message("/status"), hub.getConfig())
    expect(rec.sentCards).toHaveLength(1)

    await (hub as any).processMessage(message("/cancel"), hub.getConfig())
    expect((hub as any).picker.get()).toBeUndefined()
    expect(rec.sentText.join()).toContain("已退出工作区选择")
  })

  test("选择期间其他卡片的按钮被拒绝", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).client = recordingClient().client
    await hub.openDirectoryBrowser()

    const result = await hub.handleCardAction({ messageID: "om_other", chatID: "oc_1", value: { a: "focus", sid: "ses_b" } })

    expect(result.toast?.type).toBe("info")
    expect(result.toast?.content).toContain("正在选择工作区")
  })

  test("连续点击新建会话只创建一个会话", async () => {
    const { hub, b } = makeHub({ workspaceDirectory: dirA })
    ;(hub as any).client = recordingClient().client
    const create = b.ctx.session.create
    b.ctx.session.create = async (input: Record<string, any>) => {
      await new Promise((done) => setTimeout(done, 20))
      return create(input)
    }

    await hub.openWorkspaceConfirm(dirB)
    const messageID = (hub as any).picker.get().messageID
    const first = hub.pickerOpenNew(messageID)
    const second = await hub.pickerOpenNew(messageID)
    expect(second.ok).toBe(false)
    expect(second.message).toContain("正在打开工作区")
    await first

    expect(b.calls.sessionCreate).toHaveLength(1)
  })

  test("选择超时会退出并提示，卡片只显示当前工作区", async () => {
    const { hub, a } = makeHub({ workspaceDirectory: dirA })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await hub.openDirectoryBrowser()
    const messageID = (hub as any).picker.get().messageID
    await hub.pickerNavigate(messageID, dirB)
    ;(hub as any).picker.update({}, Date.now() - 11 * 60_000)
    await (hub as any).reapInteractions()

    expect((hub as any).picker.get()).toBeUndefined()
    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(rec.sentText.join()).toContain("已超时")
    const card = JSON.stringify(rec.patched.at(-1)?.card)
    expect(card).toContain(JSON.stringify(dirA).slice(1, -1))
    expect(card).not.toContain(JSON.stringify(dirB).slice(1, -1))
  })
})

function recordingClient() {
  const sentText: string[] = []
  const sentCards: Record<string, any>[] = []
  const patched: { messageID: string; card: Record<string, any> }[] = []
  const client = {
    ...fakeClient(),
    sendText: async (text: string) => {
      sentText.push(text)
    },
    sendCard: async (card: Record<string, any>) => {
      sentCards.push(card)
      return `om_card_${sentCards.length}`
    },
    patchCard: async (messageID: string, card: Record<string, any>) => {
      patched.push({ messageID, card })
    },
  }
  return { client, sentText, sentCards, patched }
}

describe("待处理交互门禁", () => {
  function formView(): Record<string, any> {
    return {
      formID: "form_1",
      sessionID: "ses_b",
      sessionTitle: "B 项目会话",
      directory: dirB,
      title: "确认参数",
      fields: [
        { key: "name", title: "名称", type: "string", required: false },
        { key: "count", title: "数量", type: "number", required: true },
      ],
      answers: {},
      selections: {},
      isFocus: true,
    }
  }

  const message = (text: string) => ({
    messageID: "om_in",
    chatID: "oc_1",
    chatType: "p2p",
    messageType: "text",
    text,
    attachments: [],
  })

  test("权限待处理时普通文本被阻止并提示 /cancel", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b", messageID: "om_perm" })

    const held = await (hub as any).processMessage(message("继续"), hub.getConfig())

    expect(held).toBe(false)
    expect(b.calls.sessionPrompt).toHaveLength(0)
    expect(rec.sentText.join()).toContain("未处理")
    expect(rec.sentText.join()).toContain("/cancel")
  })

  test("权限待处理时只读指令放行", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b" })

    const held = await (hub as any).processMessage(message("/status"), hub.getConfig())

    expect(held).toBe(false)
    expect(rec.sentText.join()).not.toContain("未处理")
    expect(rec.sentCards.length).toBeGreaterThan(0)
  })

  test("权限待处理时会话级指令被阻止", async () => {
    const { hub, a, b } = makeHub({ focusSessionID: "ses_b", workspaceDirectory: dirB })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b" })

    await (hub as any).processMessage(message("/new 新会话"), hub.getConfig())

    expect(a.calls.sessionCreate).toHaveLength(0)
    expect(b.calls.sessionCreate).toHaveLength(0)
    expect(rec.sentText.join()).toContain("未处理")
  })

  test("输入模式下发送指令会先退出输入模式，下一条文本不再被当成旧答案", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).formViews.set("form_1", formView())
    ;(hub as any).interactions.setInput({
      sessionID: "ses_b",
      formID: "form_1",
      key: "name",
      directory: dirB,
      ttlMs: 10_000,
    })

    await (hub as any).processMessage(message("/status"), hub.getConfig())
    expect(rec.sentText.join()).toContain("已退出输入模式")
    expect((hub as any).interactions.input("ses_b")).toBeUndefined()

    await (hub as any).processMessage(message("你好"), hub.getConfig())
    expect(b.calls.sessionPrompt).toHaveLength(1)
    expect(b.calls.sessionPrompt[0]?.text).toBe("你好")
  })

  test("输入模式下的普通文本作为答案写入表单", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    const view = formView()
    ;(hub as any).formViews.set("form_1", view)
    ;(hub as any).interactions.setInput({
      sessionID: "ses_b",
      formID: "form_1",
      key: "name",
      directory: dirB,
      ttlMs: 10_000,
    })

    await (hub as any).processMessage(message("张三"), hub.getConfig())

    expect(view.answers.name).toBe("张三")
    expect(b.calls.sessionPrompt).toHaveLength(0)
    expect((hub as any).interactions.input("ses_b")).toBeUndefined()
  })

  test("输入模式超时后提示并按普通消息处理", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)
    ;(hub as any).interactions.setInput({
      sessionID: "ses_b",
      formID: "form_1",
      key: "name",
      directory: dirB,
      ttlMs: 0,
    })

    await (hub as any).processMessage(message("你好"), hub.getConfig())

    expect(rec.sentText.join()).toContain("输入模式已超时")
    expect(b.calls.sessionPrompt).toHaveLength(1)
  })

  test("/cancel 拒绝待处理权限并清空输入模式", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b", messageID: "om_perm" })
    ;(hub as any).interactions.setInput({
      sessionID: "ses_b",
      formID: "form_1",
      key: "name",
      directory: dirB,
      ttlMs: 10_000,
    })

    const result = await hub.cancelInteractions()

    expect(result).toBe("已取消 2 个待处理交互。")
    expect(b.calls.permissionReply).toEqual([{ sessionID: "ses_b", requestID: "req_1", decision: "reject" }])
    expect((hub as any).interactions.pending("ses_b")).toHaveLength(0)
    expect((hub as any).interactions.input("ses_b")).toBeUndefined()
    expect(rec.patched.some((item) => item.messageID === "om_perm")).toBe(true)
  })

  test("重复点击权限按钮时第二次直接拒绝", async () => {
    const { hub, b } = makeHub()
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)
    b.ctx.permission.reply = async () => {
      await new Promise((done) => setTimeout(done, 20))
    }

    const first = hub.replyPermission({ sessionID: "ses_b", requestID: "req_1", decision: "once" })
    await expect(
      hub.replyPermission({ sessionID: "ses_b", requestID: "req_1", decision: "once" }),
    ).rejects.toThrow("正在处理中")
    await first
  })

  test("重复提交同一表单时第二次直接拒绝", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)
    const view = formView()
    view.answers = { count: 3 }
    ;(hub as any).formViews.set("form_1", view)
    b.ctx.session.form.reply = async () => {
      await new Promise((done) => setTimeout(done, 20))
    }

    const first = hub.submitForm("form_1")
    await expect(hub.submitForm("form_1")).rejects.toThrow("正在提交中")
    await first
  })

  test("执行结束会清理该会话遗留的交互", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).client = recordingClient().client
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b" })
    ;(hub as any).interactions.setInput({
      sessionID: "ses_b",
      formID: "form_1",
      key: "name",
      directory: dirB,
      ttlMs: 10_000,
    })

    await (hub as any).onExecutionEnd("ses_b", "done")

    expect((hub as any).interactions.pending("ses_b")).toHaveLength(0)
    expect((hub as any).interactions.input("ses_b")).toBeUndefined()
    expect(b.calls.sessionGet.length).toBeGreaterThan(0)
  })

  test("周期清理超时的输入模式并提示", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).interactions.setInput({
      sessionID: "ses_b",
      formID: "form_1",
      key: "name",
      directory: dirB,
      ttlMs: 0,
    })

    await (hub as any).reapInteractions()

    expect(rec.sentText.join()).toContain("输入模式已超时")
    expect((hub as any).interactions.input("ses_b")).toBeUndefined()
  })
})

describe("卡片动作的待处理门禁", () => {
  test("焦点待处理时，切换焦点、新建会话与打开工作区都被阻止", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b", workspaceDirectory: dirB })
    ;(hub as any).client = recordingClient().client
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b" })

    for (const value of [
      { a: ACTION.focus, sid: "ses_a" },
      { a: ACTION.newSession },
      { a: ACTION.workspace, dir: dirA },
    ]) {
      const result = await hub.handleCardAction({ messageID: "om_1", chatID: "oc_1", value })
      expect(result.toast?.type).toBe("info")
      expect(result.toast?.content).toContain("未处理")
    }

    expect(hub.focusSessionID()).toBe("ses_b")
    expect(hub.getState().workspaceDirectory).toBe(dirB)
  })

  test("只列出工作区的按钮在待处理期间仍可用", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b", workspaceDirectory: dirB })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b" })

    const result = await hub.handleCardAction({
      messageID: "om_1",
      chatID: "oc_1",
      value: { a: ACTION.workspace },
    })

    expect(result.toast?.content).toContain("已列出工作区")
  })

  test("恢复卡片按钮不受待处理门禁影响", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b", workspaceDirectory: dirB })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).interactions.trackPermission({ id: "req_1", sessionID: "ses_b" })

    const result = await hub.handleCardAction({
      messageID: "om_1",
      chatID: "oc_1",
      value: { a: ACTION.recoverSessions },
    })

    expect(result.toast?.content).toContain("已列出会话")
    await new Promise((done) => setTimeout(done, 5))
    expect(rec.sentCards.length).toBeGreaterThan(0)
  })

  test("切换焦点失败时给出统一的重新选择卡片", async () => {
    const { hub, a } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    a.ctx.session.get = async () => {
      throw new Error("会话读取超时")
    }

    const result = await hub.handleCardAction({
      messageID: "om_1",
      chatID: "oc_1",
      value: { a: ACTION.focus, sid: "ses_a" },
    })

    expect(result.toast?.type).toBe("error")
    await new Promise((done) => setTimeout(done, 5))
    const text = JSON.stringify(rec.sentCards)
    expect(text).toContain("需要重新选择")
    expect(text).toContain("会话读取超时")
  })
})

describe("过程卡轮次", () => {
  test("上一轮未结束就开新一轮时先自动封口旧卡", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).client = recordingClient().client
    ;(hub as any).options = {}
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)

    await (hub as any).dispatch({
      id: "ev_start_1",
      type: "session.execution.started",
      location: { directory: dirB },
      data: { sessionID: "ses_b" },
    })
    const first = (hub as any).progress.get("ses_b").card

    await (hub as any).dispatch({
      id: "ev_start_2",
      type: "session.execution.started",
      location: { directory: dirB },
      data: { sessionID: "ses_b" },
    })
    const second = (hub as any).progress.get("ses_b").card

    expect(first).not.toBe(second)
    expect(first.finished).toBe(true)
    expect(first.status).toBe("cancelled")
  })

  test("step.started 从模型列表解析上下文上限，step.ended 记录本次上下文占用", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).client = fakeClient()
    ;(hub as any).options = {}
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)

    await (hub as any).dispatch({
      id: "ev_ctx_start",
      type: "session.execution.started",
      location: { directory: dirB },
      data: { sessionID: "ses_b" },
    })
    await (hub as any).dispatch({
      id: "ev_ctx_step",
      type: "session.step.started",
      location: { directory: dirB },
      data: { sessionID: "ses_b", model: { providerID: "lbz", id: "deepseek-v4.1-flash" }, agent: "build" },
    })
    await (hub as any).dispatch({
      id: "ev_ctx_ended",
      type: "session.step.ended",
      location: { directory: dirB },
      data: {
        sessionID: "ses_b",
        tokens: { input: 1000, output: 100, reasoning: 50, cache: { read: 3000, write: 0 } },
        cost: 0.01,
      },
    })

    const card = (hub as any).progress.get("ses_b").card
    // 上下文上限是异步补充的，等一次模型列表请求结算。
    await (hub as any).modelContextLimit(dirB, "lbz", "deepseek-v4.1-flash")
    await new Promise((done) => setTimeout(done, 0))

    expect(b.calls.modelList).toHaveLength(1)
    expect(card.usageInfo()).toMatchObject({ contextUsed: 4150, contextLimit: 1_048_576 })
    expect(JSON.stringify(card.render(DEFAULT_CONFIG))).toContain("上下文 4,150/1,048,576")
  })
})

describe("会话归档与移动", () => {
  test("session.moved 更新会话目录后按新 location 路由", async () => {
    const { hub, a, b } = makeHub()
    ;(hub as any).client = fakeClient()
    ;(hub as any).options = {}

    await (hub as any).dispatch({
      id: "ev_moved",
      type: "session.moved",
      location: { directory: dirB },
      data: { sessionID: "ses_m", location: { directory: dirB } },
    })
    await hub.replyPermission({ sessionID: "ses_m", requestID: "req_m", decision: "once" })

    expect(b.calls.permissionReply).toHaveLength(1)
    expect(a.calls.permissionReply).toHaveLength(0)
  })

  test("焦点会话归档时清空焦点并给出重新选择入口", async () => {
    const { hub } = makeHub({ focusSessionID: "ses_b" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).options = {}

    await (hub as any).dispatch({
      id: "ev_archived",
      type: "session.archived",
      location: { directory: dirB },
      data: { sessionID: "ses_b" },
    })

    expect(hub.focusSessionID()).toBeUndefined()
    expect(JSON.stringify(rec.sentCards)).toContain("已归档")
    expect(JSON.stringify(rec.sentCards)).toContain("选择工作区")
  })
})

describe("发送降级与资源上限", () => {
  test("卡片补丁失败时降级为新发卡片", async () => {
    const { hub } = makeHub()
    const rec = recordingClient()
    rec.client.patchCard = async () => {
      throw new Error("message not patchable")
    }
    ;(hub as any).client = rec.client

    const updated = await hub.updateCard("om_old", { schema: "2.0" })

    expect(updated).toBe("om_card_1")
    expect(rec.sentCards).toHaveLength(1)
  })

  test("一次发送超过 10 个附件时明确报错", async () => {
    const { hub } = makeHub()
    ;(hub as any).client = fakeClient()
    ;(hub as any).rememberSessionDirectory("ses_b", dirB)

    const files = Array.from({ length: 11 }, (_item, index) => `f${index}.txt`)
    await expect(
      (hub as any).sendToUser({ sessionID: "ses_b", files }),
    ).rejects.toThrow("一次最多发送 10 个附件")
  })
})

describe("身份与消息类型", () => {
  test("换 appId 时清理旧的 open_id 与会话标识", async () => {
    const { hub } = makeHub({
      enabled: true,
      receiverAppId: "cli_old",
      receiverOpenId: "ou_old",
      lastChatId: "oc_old",
    })

    ;(hub as any).syncReceiverApp("cli_new")

    expect(hub.getState().receiverAppId).toBe("cli_new")
    expect(hub.getState().receiverOpenId).toBeUndefined()
    expect(hub.getState().lastChatId).toBeUndefined()
  })

  test("邮箱未解析出 open_id 时拒绝陌生私聊", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b" })
    ;(hub as any).options = { receiverType: "email", receiverId: "me@example.com" }

    await (hub as any).handleIncoming({
      messageID: "om_1",
      chatID: "oc_1",
      chatType: "p2p",
      messageType: "text",
      text: "你好",
      attachments: [],
      senderOpenID: "ou_stranger",
    })

    expect(b.calls.sessionPrompt).toHaveLength(0)
  })

  test("消息缺少发送者 open_id 时直接拒绝并向飞书告警", async () => {
    const { hub, b } = makeHub({ focusSessionID: "ses_b", receiverOpenId: "ou_owner" })
    const rec = recordingClient()
    ;(hub as any).client = rec.client
    ;(hub as any).options = { receiverType: "email", receiverId: "me@example.com" }

    await (hub as any).handleIncoming({
      messageID: "om_1",
      chatID: "oc_1",
      chatType: "p2p",
      messageType: "text",
      text: "你好",
      attachments: [],
    })
    await new Promise((resolve) => setTimeout(resolve, 10))

    expect(b.calls.sessionPrompt).toHaveLength(0)
    expect(hub.getState().lastChatId).toBeUndefined()
    expect(rec.sentText.join()).toContain("飞书远程发生错误")
    expect(rec.sentText.join()).toContain("sender.sender_id.open_id")
  })

  test("未知消息类型给出明确提示而不是静默忽略", async () => {
    const { hub } = makeHub({ workspaceDirectory: dirB })
    const rec = recordingClient()
    ;(hub as any).client = rec.client

    await (hub as any).handleIncoming({
      messageID: "om_1",
      chatID: "oc_1",
      chatType: "p2p",
      messageType: "audio",
      text: "",
      attachments: [],
      senderOpenID: "ou_owner",
    })

    expect(rec.sentText.join()).toContain("暂不支持 audio")
  })
})

describe("location 生命周期", () => {
  test("首个 location 缺凭据时，后续 location 仍能建立飞书客户端", () => {
    const hub = new Hub()
    ;(hub as any).state = { ...DEFAULT_STATE, enabled: false, workspaces: [] }
    const sessions = seedSessions()
    const counter = { value: 0 }
    const a = createFakeLocation(dirA, sessions, counter)
    const b = createFakeLocation(dirB, sessions, counter)

    const disposeA = hub.attach(a.ctx as any)
    expect((hub as any).client).toBeUndefined()

    writeFileSync(
      secretsFile,
      JSON.stringify({ appId: "cli_test", appSecret: "secret", receiverId: "ou_owner", receiverType: "open_id" }),
    )
    const disposeB = hub.attach(b.ctx as any)

    expect((hub as any).client).toBeDefined()
    expect((hub as any).options?.appId).toBe("cli_test")
    expect((hub as any).phase).not.toBe("on")

    disposeA()
    disposeB()
    ;(hub as any).dispose()
    rmSync(secretsFile, { force: true })
  })
})
