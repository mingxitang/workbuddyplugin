import assert from "node:assert/strict"
import { afterEach, describe, test } from "node:test"
import { WorkBuddyAIAuthPlugin, WorkBuddyAuthPlugin } from "./opencode.mjs"
import opencode2Default from "./opencode2.mjs"

const realFetch = globalThis.fetch
const realKeepUA = process.env.WORKBUDDY_KEEP_UA

afterEach(() => {
  globalThis.fetch = realFetch
  if (realKeepUA === undefined) delete process.env.WORKBUDDY_KEEP_UA
  else process.env.WORKBUDDY_KEEP_UA = realKeepUA
})

function recordFetch(responder) {
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const req = url instanceof Request ? url : null
    const finalUrl = typeof url === "string" ? url : url instanceof URL ? url.href : req?.url ?? String(url)
    const headers = new Headers(init.headers ?? req?.headers)
    const body = init.body !== undefined ? init.body : req && req.method !== "GET" && req.method !== "HEAD" ? await req.text() : undefined
    calls.push({ url: finalUrl, method: (init.method ?? req?.method ?? "GET").toUpperCase(), headers, body })
    return responder(finalUrl, init, headers, body)
  }
  return calls
}

const SSE_OK = () => new Response('data: {"choices":[{"delta":{"content":"ok","tool_calls":[]}}]}\n\ndata: [DONE]\n\n', {
  headers: { "content-type": "text/event-stream" },
})

const CONFIG_OK = () =>
  Response.json({
    code: 0,
    data: {
      agents: [{ name: "cli", models: ["glm-5.3", "deepseek-v4.1-flash"] }],
      models: [
        { id: "glm-5.3", name: "GLM-5.3", maxInputTokens: 1000000, maxOutputTokens: 65536, supportsImages: true },
        { id: "deepseek-v4.1-flash", name: "Deepseek-V4.1-Flash", maxInputTokens: 1000000, maxOutputTokens: 128000 },
      ],
    },
  })

describe("WorkBuddy clean API key wrapper", () => {
  for (const [plugin, site, endpoint] of [
    [WorkBuddyAuthPlugin, "workbuddy", "https://copilot.tencent.com"],
    [WorkBuddyAIAuthPlugin, "workbuddy-ai", "https://www.workbuddy.ai"],
  ]) {
    test(`${site}: prioritizes API key method and strips speech models from config`, async () => {
      const hooks = await plugin({ client: {} })
      assert.equal(hooks.auth.methods[0].type, "api")

      const cfg = { provider: {} }
      await hooks.config(cfg)
      assert.equal(cfg.provider[site].api, `${endpoint}/v2`)
      assert.equal("workbuddy-tts" in cfg.provider[site].models, false)
      assert.equal("workbuddy-transcribe" in cfg.provider[site].models, false)
    })

    test(`${site}: chat sends plain JSON and only Authorization: Bearer with built-in endpoint`, async () => {
      const key = "my-custom-key-12345"
      const calls = recordFetch((url) => (url.endsWith("/v3/config") ? CONFIG_OK() : SSE_OK()))
      const hooks = await plugin({ client: {} })
      const opts = await hooks.auth.loader(async () => ({ type: "api", key }))

      const res = await opts.fetch(`${endpoint}/v2/chat/completions`, {
        method: "POST",
        headers: { authorization: "Bearer ", "x-api-key": "ignored" },
        body: JSON.stringify({ model: "glm-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
      })
      assert.equal(res.status, 200)

      const chatCall = calls.find((c) => c.url === `${endpoint}/v2/chat/completions`)
      assert.ok(chatCall, "expected chat call to built-in endpoint")
      assert.equal(chatCall.headers.get("authorization"), `Bearer ${key}`)
      assert.equal(chatCall.headers.get("content-type"), "application/json")
      assert.equal(chatCall.headers.has("content-encoding"), false)
      assert.equal(chatCall.headers.has("x-api-key"), false)
      assert.equal(chatCall.headers.has("x-user-id"), false)
      assert.equal(chatCall.headers.has("x-product"), false)
      assert.equal(chatCall.headers.has("x-ide-type"), false)
      assert.equal(chatCall.headers.has("x-agent-type"), false)
      assert.equal(chatCall.headers.has("user-agent"), false)

      assert.equal(typeof chatCall.body, "string", "chat body must be decompressed plain JSON string")
      const parsed = JSON.parse(chatCall.body)
      assert.equal(parsed.model, "glm-5.3")
      assert.equal(parsed.messages[0].role, "system")

      // Upstream SSE cleanup (empty tool_calls removal) stays intact.
      const sseText = await res.text()
      assert.equal(sseText.includes('"tool_calls":[]'), false)
      assert.equal(sseText.includes('"content":"ok"'), true)
    })

    test(`${site}: any API key prefix fetches /v3/config with pure Bearer header and omits speech models`, async () => {
      const key = "non-ck-prefix-token-999"
      const calls = recordFetch(() => CONFIG_OK())
      const hooks = await plugin({ client: {} })
      const models = await hooks.provider.models({ id: site, models: {} }, { auth: { type: "api", key } })

      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, `${endpoint}/v3/config`)
      assert.equal(calls[0].headers.get("authorization"), `Bearer ${key}`)
      assert.equal(calls[0].headers.has("x-api-key"), false)
      assert.equal(calls[0].headers.has("x-user-id"), false)
      assert.equal(calls[0].headers.has("user-agent"), false)

      assert.ok(models["glm-5.3"])
      assert.ok(models["deepseek-v4.1-flash"])
      assert.equal("workbuddy-tts" in models, false)
      assert.equal("workbuddy-transcribe" in models, false)
    })

    test(`${site}: usage and checkin are not taken over (no outbound requests)`, async () => {
      const calls = recordFetch(() => new Response("should not be called", { status: 500 }))
      const hooks = await plugin({ client: {} })

      const usage = await hooks.auth.usage(async () => ({ type: "api", key: "any-key" }))
      const checkin = await hooks.auth.checkin(async () => ({ type: "api", key: "any-key" }))

      assert.equal(calls.length, 0)
      assert.ok(usage.error)
      assert.equal(checkin.outcome, "ineligible")
    })
  }

  test("WORKBUDDY_KEEP_UA=1 preserves upstream User-Agent header if needed", async () => {
    process.env.WORKBUDDY_KEEP_UA = "1"
    const key = "ua-test-key"
    const calls = recordFetch((url) => (url.endsWith("/v3/config") ? CONFIG_OK() : SSE_OK()))
    const hooks = await WorkBuddyAuthPlugin({ client: {} })
    const opts = await hooks.auth.loader(async () => ({ type: "api", key }))

    await opts.fetch("https://copilot.tencent.com/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })

    const chatCall = calls.find((c) => c.url.endsWith("/chat/completions"))
    assert.ok(chatCall.headers.get("user-agent")?.startsWith("WorkBuddy/"))
    assert.equal(chatCall.headers.get("authorization"), `Bearer ${key}`)
    assert.equal(chatCall.headers.has("x-api-key"), false)
  })

  test("OAuth accounts remain untouched by API key wrapper", async () => {
    const calls = recordFetch((url) => (url.endsWith("/v3/config") ? CONFIG_OK() : SSE_OK()))
    const hooks = await WorkBuddyAuthPlugin({ client: {} })
    const opts = await hooks.auth.loader(async () => ({
      type: "oauth",
      access: "oauth-tok",
      refresh: "oauth-ref",
      uid: "u1",
      expires: Date.now() + 3600_000,
    }))

    await opts.fetch("https://copilot.tencent.com/v2/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "glm-5.3", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })

    const chatCall = calls.find((c) => c.url.endsWith("/chat/completions"))
    assert.equal(chatCall.headers.get("authorization"), "Bearer oauth-tok")
    assert.equal(chatCall.headers.get("x-product"), "SaaS")
    assert.equal(chatCall.headers.get("content-encoding"), "gzip")
  })

  test("opencode2.mjs loads cleanly through wrapped opencode.mjs", () => {
    assert.equal(typeof opencode2Default?.setup, "function")
    assert.equal(opencode2Default?.id, "@mingxitang/opencode-workbuddy-auth")
  })
})
