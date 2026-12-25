import { describe, expect, test } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { inferReceiverType, loadOptions, parseOptions } from "../src/options"

describe("插件凭据解析", () => {
  test("按前缀推断接收者类型", () => {
    expect(inferReceiverType("ou_123")).toBe("open_id")
    expect(inferReceiverType("on_123")).toBe("union_id")
    expect(inferReceiverType("oc_123")).toBe("chat_id")
    expect(inferReceiverType("a@b.com")).toBe("email")
    expect(inferReceiverType("12345")).toBe("user_id")
    expect(inferReceiverType("")).toBe("auto")
  })

  test("展开环境变量并规范 baseUrl", () => {
    process.env.FEISHU_TEST_SECRET = "secret-value"
    const parsed = parseOptions({
      appId: "cli_x",
      appSecret: "${FEISHU_TEST_SECRET}",
      receiverId: "ou_abc",
      receiverType: "open_id",
      baseUrl: "https://open.feishu.cn/",
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.options.appSecret).toBe("secret-value")
    expect(parsed.options.baseUrl).toBe("https://open.feishu.cn")
    expect(parsed.options.receiverType).toBe("open_id")
  })

  test("缺少必填项时给出明确错误", () => {
    const parsed = parseOptions({ appId: "cli_x" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("appSecret")
  })

  test("省略 receiverId 时进入 auto 引导模式", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "secret" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.options.receiverId).toBe("")
    expect(parsed.options.receiverType).toBe("auto")
  })

  test("显式 auto 类型允许省略 receiverId", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "secret", receiverType: "auto" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.options.receiverType).toBe("auto")
    expect(parsed.options.receiverId).toBe("")
  })

  test("指定非 auto 类型但缺少 receiverId 时报错", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "secret", receiverType: "email" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("receiverId")
  })

  test("省略 receiverType 时按接收者 ID 推断", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "secret", receiverId: "a@b.com" })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.options.receiverType).toBe("email")
    expect(parsed.options.baseUrl).toBe("https://open.feishu.cn")
    expect(parsed.options.logLevel).toBe("info")
  })

  test("非法的 receiverType 被拒绝", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "secret", receiverId: "ou_abc", receiverType: "bot" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("receiverType")
  })

  test("非法的 baseUrl 被拒绝", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "secret", receiverId: "ou_abc", baseUrl: "ftp://example.com" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("baseUrl")
  })

  test("非法的 logLevel 被拒绝", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "secret", receiverId: "ou_abc", logLevel: "verbose" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("logLevel")
  })

  test("非字符串选项被拒绝", () => {
    const parsed = parseOptions({ appId: 123, appSecret: "secret", receiverId: "ou_abc" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("appId")
    expect(parsed.error).toContain("必须是字符串")
  })

  test("空白必填项视为缺失", () => {
    const parsed = parseOptions({ appId: "cli_x", appSecret: "   ", receiverId: "ou_abc" })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("appSecret")
  })

  test("未设置的环境变量被拒绝", () => {
    const parsed = parseOptions({
      appId: "cli_x",
      appSecret: "${FEISHU_MISSING_FOR_TEST}",
      receiverId: "ou_abc",
    })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.error).toContain("FEISHU_MISSING_FOR_TEST")
  })
})

describe("独立凭据文件", () => {
  function writeSecrets(content: unknown): string {
    const path = `.temp/secrets-${crypto.randomUUID()}.json`
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), "utf8")
    return path
  }

  test("从凭据文件读取全部字段", () => {
    const path = writeSecrets({
      appId: "cli_secret_file",
      appSecret: "secret",
      receiverId: "ou_abc",
      receiverType: "open_id",
      logLevel: "debug",
    })
    const loaded = loadOptions({}, path)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.options.appId).toBe("cli_secret_file")
    expect(loaded.options.receiverId).toBe("ou_abc")
    expect(loaded.options.receiverType).toBe("open_id")
    expect(loaded.options.logLevel).toBe("debug")
    expect(loaded.options.baseUrl).toBe("https://open.feishu.cn")
    expect(loaded.path).toBe(path)
    rmSync(path, { force: true })
  })

  test("凭据文件优先于插件 options", () => {
    const path = writeSecrets({ appId: "cli_file", appSecret: "file-secret", receiverId: "ou_file" })
    const loaded = loadOptions({ appId: "cli_option", appSecret: "option-secret", receiverId: "ou_option" }, path)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.options.appId).toBe("cli_file")
    expect(loaded.options.appSecret).toBe("file-secret")
    expect(loaded.options.receiverId).toBe("ou_file")
    rmSync(path, { force: true })
  })

  test("凭据文件缺失字段时回落到插件 options", () => {
    const path = writeSecrets({ appId: "cli_file" })
    const loaded = loadOptions({ appSecret: "option-secret", receiverId: "ou_option" }, path)
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) return
    expect(loaded.options.appId).toBe("cli_file")
    expect(loaded.options.receiverId).toBe("ou_option")
    rmSync(path, { force: true })
  })

  test("凭据文件不存在时给出指向文件的错误", () => {
    const path = `.temp/missing-secrets-${crypto.randomUUID()}.json`
    const loaded = loadOptions({}, path)
    expect(loaded.ok).toBe(false)
    if (loaded.ok) return
    expect(loaded.error).toContain(path)
    expect(loaded.error).toContain("appId")
  })

  test("凭据文件损坏或不是对象时给出错误", () => {
    const broken = writeSecrets("{ not json")
    const brokenResult = loadOptions({}, broken)
    expect(brokenResult.ok).toBe(false)
    if (!brokenResult.ok) expect(brokenResult.error).toContain("解析失败")
    rmSync(broken, { force: true })

    const array = writeSecrets("[]")
    const arrayResult = loadOptions({}, array)
    expect(arrayResult.ok).toBe(false)
    if (!arrayResult.ok) expect(arrayResult.error).toContain("必须是 JSON 对象")
    rmSync(array, { force: true })
  })

  test("凭据路径可用环境变量覆盖", () => {
    const path = writeSecrets({ appId: "cli_env", appSecret: "secret", receiverId: "ou_env" })
    process.env.OPENCODE_FEISHU_REMOTE_SECRETS = path
    try {
      const loaded = loadOptions({})
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) return
      expect(loaded.options.appId).toBe("cli_env")
      expect(loaded.path).toBe(path)
    } finally {
      delete process.env.OPENCODE_FEISHU_REMOTE_SECRETS
      rmSync(path, { force: true })
    }
  })
})
