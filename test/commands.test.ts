import { describe, expect, test } from "bun:test"
import { handleCommand } from "../src/bridge/commands"
import { builtinHelpCard, helpCard, nativeHelpCard } from "../src/cards/events"
import { BUILTIN_HELP } from "../src/help"
import type { Hub } from "../src/hub"

interface Calls {
  replies: string[]
  commands: { name: string; text: string }[]
  help: number
  helpCommands: unknown[]
  helpTopics: (string | undefined)[]
  statuses: unknown[]
  sessionEchoes: unknown[]
  focus: string[]
  directories: string[]
  browsed: (string | undefined)[]
  pages: { page: number; all: boolean }[]
  cardModes: { key: string; mode: string }[]
  pushModes: string[]
  histories: unknown[]
  alertModes: boolean[]
  failures: { reason: string; detail?: string; command?: unknown }[]
  removals: number
  models: { page: number; command?: unknown }[]
}

function fakeHub(native: string[] = ["review", "init"]) {
  const calls: Calls = { replies: [], commands: [], help: 0, helpCommands: [], helpTopics: [], statuses: [], sessionEchoes: [], focus: [], directories: [], browsed: [], pages: [], cardModes: [], pushModes: [], histories: [], alertModes: [], failures: [], removals: 0, models: [] }
  const cardOptions: Record<string, { value: boolean; overridden: boolean }> = {
    progress: { value: true, overridden: false },
    thinking: { value: false, overridden: true },
    tools: { value: true, overridden: false },
    thinkingExpanded: { value: true, overridden: false },
    toolsExpanded: { value: true, overridden: false },
  }
  let pushScope: { value: "focus" | "root" | "all" | "none"; overridden: boolean } = { value: "root", overridden: false }
  let errorAlerts = true
  const hub = {
    sendText: async (text: string) => {
      calls.replies.push(text)
    },
    reportTargetFailure: async (input: { reason: string; detail?: string; command?: unknown }) => {
      calls.failures.push(input)
    },
    sendHelp: async (command?: unknown, topic?: string) => {
      calls.help += 1
      calls.helpCommands.push(command)
      calls.helpTopics.push(topic)
    },
    runCommand: async (name: string, text: string) => {
      calls.commands.push({ name, text })
    },
    findCommand: async (name: string) => (native.includes(name) ? { name } : undefined),
    listCommands: async () => native.map((name) => ({ name })),
    sendStatus: async (options?: unknown) => {
      calls.statuses.push(options)
    },
    focusSessionID: () => "ses_1",
    getSessionInfo: async () => ({ id: "ses_1", agent: "build", model: { providerID: "p", id: "m" } }),
    switchAgent: async () => {},
    switchModel: async (ref: string) => {
      const [providerID, ...rest] = ref.split("/")
      const id = rest.join("/") || ref
      return { providerID: providerID || "lbz", id, name: id }
    },
    sendModels: async (page: number, command?: unknown) => {
      calls.models.push({ page, command })
    },
    interrupt: async () => {},
    compact: async () => {},
    cardOption: (key: string) => cardOptions[key] ?? { value: true, overridden: false },
    setCardOption: (key: string, mode: string) => {
      calls.cardModes.push({ key, mode })
      cardOptions[key] = { value: mode === "on", overridden: mode !== "auto" }
    },
    pushScope: () => pushScope,
    setPushScope: (mode: "focus" | "root" | "all" | "none" | "auto") => {
      calls.pushModes.push(mode)
      pushScope = mode === "auto"
        ? { value: "root", overridden: false }
        : { value: mode, overridden: true }
    },
    sendHistory: async (command?: unknown) => {
      calls.histories.push(command)
    },
    errorAlerts: () => errorAlerts,
    setErrorAlerts: (enabled: boolean) => {
      errorAlerts = enabled
      calls.alertModes.push(enabled)
    },
    rename: async () => {},
    removeFocusSession: async () => {
      calls.removals += 1
      return { id: "ses_1", title: "修复登录" }
    },
    createSession: async () => "ses_2",
    openWorkspaceConfirm: async (target: string) => {
      calls.directories.push(target)
    },
    openDirectoryBrowser: async (directory?: string) => {
      calls.browsed.push(directory)
    },
    pickerNavigate: async () => ({ ok: true }),
    pickerChoose: async () => ({ ok: true }),
    pickerBack: async () => ({ ok: true }),
    pickerCancel: async () => ({ ok: true }),
    pickerOpenNew: async () => ({ ok: true, title: "新会话" }),
    pickerOpenSession: async () => ({ ok: true, title: "旧会话" }),
    turnSessionPage: async () => ({ ok: true }),
    updateCard: async () => "om_1",
    setFocus: async (id: string) => {
      calls.focus.push(id)
    },
    resolveSessionRef: () => "ses_9",
    cachedSessions: () => [],
    listSessions: async () => [],
    sendSessions: async (page: number, all = false, command?: unknown) => {
      calls.pages.push({ page, all })
      calls.sessionEchoes.push(command)
    },
    listWorkspaces: async () => [],
    sendWorkspaces: async () => {},
    setWorkspace: async () => {},
    addWorkspace: async () => {},
    answerByKey: async () => {},
    cancelInteractions: async () => "已取消 1 个待处理交互。",
  }
  return { hub: hub as unknown as Hub, raw: hub, calls }
}

const message = {} as any

describe("飞书指令路由", () => {
  test("/cancel 清理待处理交互并返回结果", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/cancel", message)
    expect(calls.replies).toEqual(["已执行 /cancel\n\n已取消 1 个待处理交互。"])
  })

  test("/help 不带参数发送总览帮助卡片", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/help", message)
    expect(calls.help).toBe(1)
    expect(calls.helpTopics).toEqual([undefined])
  })

  test("/help <指令名> 进入对应指令的详情，并支持别名与唯一前缀", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/help card", message)
    await handleCommand(hub, "/help /alerts", message)
    await handleCommand(hub, "/help ale", message)
    await handleCommand(hub, "/hel review", message)
    expect(calls.helpTopics).toEqual(["card", "alert", "alert", "review"])
    expect(calls.replies).toHaveLength(0)
  })

  test("/help 未知指令或歧义前缀只回复提示或候选", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/help nope", message)
    await handleCommand(hub, "/help s", message)
    expect(calls.help).toBe(0)
    expect(calls.replies[0]).toContain("未知指令：/nope")
    expect(calls.replies[1]).toContain("匹配多个指令")
    expect(calls.replies[1]).toContain("/status")
    expect(calls.replies[1]).toContain("/sessions")
  })

  test("未知指令在 OpenCode 指令列表中存在时直接执行", async () => {
    const { hub, calls } = fakeHub(["review"])
    await handleCommand(hub, "/review --staged", message)
    expect(calls.commands).toEqual([{ name: "review", text: "--staged" }])
    expect(calls.replies.join()).toContain("已执行")
  })

  test("/oc 强制走 OpenCode 指令", async () => {
    const { hub, calls } = fakeHub(["review"])
    await handleCommand(hub, "/oc review --staged", message)
    expect(calls.commands).toEqual([{ name: "review", text: "--staged" }])
  })

  test("完全不存在的指令给出提示", async () => {
    const { hub, calls } = fakeHub([])
    await handleCommand(hub, "/nope", message)
    expect(calls.replies.join()).toContain("未知指令")
  })

  test("/on 与 /off 不再作为飞书指令", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/on", message)
    await handleCommand(hub, "/off", message)
    expect(calls.replies).toHaveLength(2)
    expect(calls.replies.every((text) => text.includes("未知指令"))).toBe(true)
  })

  test("唯一前缀补全为对应指令，并在结果开头回显", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/stat", message)
    expect(calls.statuses).toEqual([{ command: { name: "status", typed: "stat" } }])
  })

  test("别名组内的前缀不会判成歧义", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/sess 2", message)
    expect(calls.pages).toEqual([{ page: 1, all: false }])
    expect(calls.sessionEchoes).toEqual([{ name: "sessions", typed: "sess" }])
  })

  test("多个候选的前缀会列出全部匹配项", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/s", message)
    expect(calls.replies).toHaveLength(1)
    expect(calls.replies[0]).toContain("匹配多个指令")
    expect(calls.replies[0]).toContain("/status")
    expect(calls.replies[0]).toContain("/sessions")
    expect(calls.replies[0]).toContain("/stop")
  })

  test("OpenCode 指令也支持唯一前缀", async () => {
    const { hub, calls } = fakeHub(["review"])
    await handleCommand(hub, "/rev --staged", message)
    expect(calls.commands).toEqual([{ name: "review", text: "--staged" }])
    expect(calls.replies[0]).toStartWith("已执行 /review（由 /rev 匹配）")
  })

  test("帮助卡与文本结果都从执行的指令开始", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/hel", message)
    expect(calls.helpCommands).toEqual([{ name: "help", typed: "hel" }])
    await handleCommand(hub, "/card thinking on", message)
    expect(calls.replies[0]).toStartWith("已执行 /card")
  })

  test("/cd 只打开确认阶段，不直接新建会话", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/cd ../project", message)
    expect(calls.directories).toEqual(["../project"])
    expect(calls.replies.join()).toContain("确认卡片")
    expect(calls.replies.join()).not.toContain("已切换到工作区")
  })

  test("/cd 缺少路径时只回复用法", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/cd", message)
    expect(calls.directories).toHaveLength(0)
    expect(calls.replies.join()).toContain("用法：/cd")
  })

  test("/ls 打开当前工作区目录浏览器，可带起始路径", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/ls", message)
    await handleCommand(hub, "/ls ..", message)
    expect(calls.browsed).toEqual([undefined, ".."])
  })

  test("/workspace <路径> 也先进入确认阶段", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/workspace E:/repo", message)
    expect(calls.directories).toEqual(["E:/repo"])
    expect(calls.replies.join()).toContain("确认卡片")
  })

  test("切换焦点失败时走统一的重新选择出口", async () => {
    const { hub, raw, calls } = fakeHub()
    raw.setFocus = async () => {
      throw new Error("会话不存在")
    }
    await handleCommand(hub, "/use ses_missing", message)
    expect(calls.failures).toEqual([
      { reason: "指令 /use 未完成", detail: "会话不存在", command: { name: "use", typed: "use" } },
    ])
    expect(calls.replies.join()).not.toContain("指令执行失败")
  })

  test("非目标类指令失败仍用普通文本回执", async () => {
    const { hub, raw, calls } = fakeHub()
    raw.switchAgent = async () => {
      throw new Error("agent 不可用")
    }
    await handleCommand(hub, "/agent plan", message)
    expect(calls.failures).toHaveLength(0)
    expect(calls.replies.join()).toContain("指令执行失败：agent 不可用")
  })

  test("/session 与 /sessions 等价，页码从 1 开始", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/session", message)
    await handleCommand(hub, "/session 2", message)
    expect(calls.pages).toEqual([
      { page: 0, all: false },
      { page: 1, all: false },
    ])
  })

  test("/sessions all 查看全部项目，可合并页码", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/sessions all", message)
    await handleCommand(hub, "/sessions all 2", message)
    await handleCommand(hub, "/sessions 2 all", message)
    expect(calls.pages).toEqual([
      { page: 0, all: true },
      { page: 1, all: true },
      { page: 1, all: true },
    ])
  })

  test("/sessions 的 all 也支持唯一前缀", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/sessions al", message)
    await handleCommand(hub, "/sessions 全 2", message)
    expect(calls.pages).toEqual([
      { page: 0, all: true },
      { page: 1, all: true },
    ])
  })

  test("/card 不带参数时列出全部开关与来源", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/card", message)
    expect(calls.cardModes).toEqual([])
    const text = calls.replies.join(" ")
    expect(text).toContain("过程卡：已开启（跟随行为配置）")
    expect(text).toContain("思考内容：已关闭（状态文件覆盖）")
    expect(text).toContain("执行过程：已开启（跟随行为配置）")
    expect(text).toContain("自动展开·思考：已开启（跟随行为配置）")
    expect(text).toContain("自动展开·执行：已开启（跟随行为配置）")
    expect(text).toContain("/card [progress|thinking|tools|expand")
  })

  test("/card 切换开关，expand 可指定面板或同时生效", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/card thinking on", message)
    await handleCommand(hub, "/card tools 关闭", message)
    await handleCommand(hub, "/card progress auto", message)
    await handleCommand(hub, "/card expand thinking off", message)
    await handleCommand(hub, "/card expand tools auto", message)
    await handleCommand(hub, "/card expand 全部 on", message)
    expect(calls.cardModes).toEqual([
      { key: "thinking", mode: "on" },
      { key: "tools", mode: "off" },
      { key: "progress", mode: "auto" },
      { key: "thinkingExpanded", mode: "off" },
      { key: "toolsExpanded", mode: "auto" },
      { key: "thinkingExpanded", mode: "on" },
      { key: "toolsExpanded", mode: "on" },
    ])
    expect(calls.replies[0]).toStartWith("已执行 /card")
    expect(calls.replies[0]).toContain("已更新 思考内容")
  })

  test("/card 的开关、取值与面板都支持唯一前缀", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/card th of", message)
    await handleCommand(hub, "/card pro on", message)
    await handleCommand(hub, "/card expand th au", message)
    await handleCommand(hub, "/card expand 全 on", message)
    expect(calls.cardModes).toEqual([
      { key: "thinking", mode: "off" },
      { key: "progress", mode: "on" },
      { key: "thinkingExpanded", mode: "auto" },
      { key: "thinkingExpanded", mode: "on" },
      { key: "toolsExpanded", mode: "on" },
    ])
  })

  test("/card 前缀歧义时只回复候选", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/card t on", message)
    await handleCommand(hub, "/card thinking o", message)
    expect(calls.cardModes).toEqual([])
    expect(calls.replies[0]).toContain("匹配多个取值")
    expect(calls.replies[0]).toContain("thinking")
    expect(calls.replies[0]).toContain("tools")
    expect(calls.replies[1]).toContain("匹配多个取值")
  })

  test("/card 参数非法时只回复用法", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/card maybe on", message)
    await handleCommand(hub, "/card thinking", message)
    await handleCommand(hub, "/card expand nope on", message)
    expect(calls.cardModes).toEqual([])
    expect(calls.replies.every((text) => text.includes("用法：/card"))).toBe(true)
  })

  test("/push 不带参数时显示当前推送范围", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/push", message)
    expect(calls.pushModes).toEqual([])
    expect(calls.replies[0]).toContain("推送范围：所有根会话")
    expect(calls.replies[0]).toContain("跟随行为配置")
  })

  test("/push 支持中英文范围与 auto", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/push focus", message)
    await handleCommand(hub, "/push 全部", message)
    await handleCommand(hub, "/push 自动", message)
    expect(calls.pushModes).toEqual(["focus", "all", "auto"])
    expect(calls.replies[0]).toContain("仅焦点会话")
    expect(calls.replies[0]).toContain("状态文件覆盖")
  })

  test("/push 的取值支持唯一前缀", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/push f", message)
    await handleCommand(hub, "/push r", message)
    await handleCommand(hub, "/push au", message)
    expect(calls.pushModes).toEqual(["focus", "root", "auto"])
  })

  test("/push 静音与 off 切到不推送", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/push 静音", message)
    await handleCommand(hub, "/push off", message)
    expect(calls.pushModes).toEqual(["none", "none"])
    expect(calls.replies[0]).toContain("不推送（静音）")
    expect(calls.replies[0]).toContain("状态文件覆盖")
  })

  test("/push 前缀有歧义时只列候选", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/push a", message)
    expect(calls.pushModes).toEqual([])
    expect(calls.replies[0]).toContain("匹配多个取值")
    expect(calls.replies[0]).toContain("all")
    expect(calls.replies[0]).toContain("auto")
  })

  test("/push 未知范围时只回复用法", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/push everything", message)
    expect(calls.pushModes).toEqual([])
    expect(calls.replies[0]).toContain("未知的推送范围")
    expect(calls.replies[0]).toContain("/push [focus|root|all|none|auto]")
  })

  test("/history 支持唯一前缀并透传回显", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/hist", message)
    expect(calls.histories).toEqual([{ name: "history", typed: "hist" }])
  })

  test("/remove 与 /rm 删除焦点会话，并在结果开头回显", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/remove", message)
    await handleCommand(hub, "/rm", message)
    expect(calls.removals).toBe(2)
    expect(calls.replies[0]).toStartWith("已执行 /remove")
    expect(calls.replies[0]).toContain("已删除焦点会话：修复登录")
    expect(calls.replies[1]).toStartWith("已执行 /rm")
  })

  test("/remove 没有焦点时回执错误", async () => {
    const { hub, raw, calls } = fakeHub()
    raw.removeFocusSession = async () => {
      throw new Error("当前没有焦点会话")
    }
    await handleCommand(hub, "/remove", message)
    expect(calls.removals).toBe(0)
    expect(calls.failures).toHaveLength(0)
    expect(calls.replies.join()).toContain("指令执行失败：当前没有焦点会话")
  })

  test("/model 与 /models 不带参数时都发送模型列表卡片", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/model", message)
    await handleCommand(hub, "/models", message)
    expect(calls.models).toEqual([
      { page: 0, command: { name: "model", typed: "model" } },
      { page: 0, command: { name: "models", typed: "models" } },
    ])
    expect(calls.replies).toHaveLength(0)
  })

  test("/model 带参数时解析并切换，回执实际模型", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/model lbz/deepseek", message)
    expect(calls.replies).toEqual(["已执行 /model\n\n已切换到模型 lbz/deepseek。"])
    expect(calls.models).toHaveLength(0)
  })
})

describe("/alert 错误提醒开关", () => {
  test("不带参数显示当前状态与用法", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/alert", message)
    expect(calls.replies).toHaveLength(1)
    expect(calls.replies[0]).toContain("错误/警告提醒：已开启")
    expect(calls.replies[0]).toContain("用法：/alert [on|off]")
  })

  test("关闭与开启都写入状态并回显", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/alert off", message)
    expect(calls.alertModes).toEqual([false])
    expect(calls.replies.at(-1)).toContain("错误/警告提醒：已关闭")

    await handleCommand(hub, "/alert on", message)
    expect(calls.alertModes).toEqual([false, true])
    expect(calls.replies.at(-1)).toContain("错误/警告提醒：已开启")
  })

  test("支持中文别名与唯一前缀", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/alert 关", message)
    await handleCommand(hub, "/alert 开启", message)
    expect(calls.alertModes).toEqual([false, true])
  })

  test("别名 alerts 与唯一前缀都命中同一条指令", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/alerts off", message)
    await handleCommand(hub, "/ale on", message)
    expect(calls.alertModes).toEqual([false, true])
  })

  test("非法参数给出用法不修改状态", async () => {
    const { hub, calls } = fakeHub()
    await handleCommand(hub, "/alert maybe", message)
    expect(calls.alertModes).toHaveLength(0)
    expect(calls.replies.at(-1)).toContain("未知的开关值：maybe")
    expect(calls.replies.at(-1)).toContain("用法：/alert [on|off]")
  })
})

describe("帮助卡片", () => {
  test("列出飞书指令与 OpenCode 指令", () => {
    const card = helpCard([{ name: "review", description: "review changes" }, { name: "init" }])
    const text = JSON.stringify(card)
    expect(text).not.toContain("/on")
    expect(text).not.toContain("/off")
    expect(text).toContain("/status")
    expect(text).toContain("/alert [on|off]")
    expect(text).toContain("/oc")
    expect(text).toContain("/review")
    expect(text).toContain("review changes")
    expect(text).toContain("TUI 本地指令")
  })

  test("没有 OpenCode 指令时给出说明", () => {
    const text = JSON.stringify(helpCard([]))
    expect(text).toContain("没有可用的服务端 OpenCode 指令")
  })

  test("指令详情卡说明 /card 的全部可设项与 auto 语义", () => {
    const card = BUILTIN_HELP.find((entry) => entry.name === "card")
    expect(card).toBeDefined()
    const text = JSON.stringify(builtinHelpCard(card!))
    expect(text).toContain("progress")
    expect(text).toContain("thinking")
    expect(text).toContain("tools")
    expect(text).toContain("thinkingExpanded")
    expect(text).toContain("toolsExpanded")
    expect(text).toContain("状态文件")
    expect(text).toContain("auto")
    expect(text).toContain("reasoningCollapseOnFinish")
  })

  test("指令详情卡说明 /alert 与执行错误卡、通知开关的区别", () => {
    const card = BUILTIN_HELP.find((entry) => entry.name === "alert")
    expect(card).toBeDefined()
    const text = JSON.stringify(builtinHelpCard(card!))
    expect(text).toContain("alertErrors")
    expect(text).toContain("notifications.error")
    expect(text).toContain("没有 `auto`")
  })

  test("OpenCode 指令详情卡列出说明与 /oc 入口", () => {
    const text = JSON.stringify(nativeHelpCard({ name: "review", description: "review changes" }))
    expect(text).toContain("/review")
    expect(text).toContain("review changes")
    expect(text).toContain("/oc")
  })
})
