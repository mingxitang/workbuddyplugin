import assert from "node:assert/strict"
import { afterEach, describe, test } from "node:test"
import { WorkBuddyAIAPIAuthPlugin, WorkBuddyAPIAuthPlugin } from "./opencode.mjs"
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

const SSE_OK = () =>
  new Response('data: {"choices":[{"delta":{"content":"ok","tool_calls":[]}}]}\n\ndata: [DONE]\n\n', {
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

describe("WorkBuddy independent API providers", () => {
  for (const [plugin, id, name, upstreamId, endpoint] of [
    [WorkBuddyAPIAuthPlugin, "workbuddy-api", "WorkBuddy (API)", "workbuddy", "https://copilot.tencent.com"],
    [WorkBuddyAIAPIAuthPlugin, "workbuddy-ai-api", "WorkBuddy AI (API)", "workbuddy-ai", "https://www.workbuddy.ai"],
  ]) {
    test(`${id}: registers independent provider without touching upstream ${upstreamId} and omits usage/checkin/speech`, async () => {
      const hooks = await plugin({ client: {} })
      assert.equal(hooks.provider.id, id)
      assert.equal(hooks.auth.provider, id)
      assert.deepEqual(hooks.auth.methods.map((m) => m.type), ["api"])
      assert.equal(hooks.auth.usage, undefined)
      assert.equal(hooks.auth.checkin, undefined)
      assert.equal(hooks.auth.refresh, undefined)
      assert.equal(hooks.auth.import, undefined)

      const cfg = { provider: { [upstreamId]: { name: "Existing Upstream", models: { keep: { name: "Keep" } } } } }
      await hooks.config(cfg)
      assert.equal(cfg.provider[upstreamId].name, "Existing Upstream")
      assert.ok(cfg.provider[upstreamId].models.keep)

      assert.equal(cfg.provider[id].name, name)
      assert.equal(cfg.provider[id].api, `${endpoint}/v2`)
      assert.equal("workbuddy-tts" in cfg.provider[id].models, false)
      assert.equal("workbuddy-transcribe" in cfg.provider[id].models, false)
    })

    test(`${id}: chat.headers maps ${id} session header through upstream`, async () => {
      const hooks = await plugin({ client: {} })
      const output = { headers: {} }
      await hooks["chat.headers"]({ model: { providerID: id }, sessionID: "sess-123" }, output)
      assert.equal(Object.values(output.headers).includes("sess-123"), true)

      const other = { headers: {} }
      await hooks["chat.headers"]({ model: { providerID: upstreamId }, sessionID: "sess-999" }, other)
      assert.deepEqual(other.headers, {})
    })

    test(`${id}: chat sends plain JSON and only Authorization: Bearer with built-in endpoint`, async () => {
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

    test(`${id}: any API key prefix fetches /v3/config with pure Bearer header and assigns providerID=${id}`, async () => {
      const key = "non-ck-prefix-token-999"
      const calls = recordFetch(() => CONFIG_OK())
      const hooks = await plugin({ client: {} })
      const models = await hooks.provider.models({ id, models: {} }, { auth: { type: "api", key } })

      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, `${endpoint}/v3/config`)
      assert.equal(calls[0].headers.get("authorization"), `Bearer ${key}`)
      assert.equal(calls[0].headers.has("x-api-key"), false)
      assert.equal(calls[0].headers.has("x-user-id"), false)
      assert.equal(calls[0].headers.has("user-agent"), false)

      assert.equal(models["glm-5.3"].providerID, id)
      assert.equal(models["deepseek-v4.1-flash"].providerID, id)
      assert.equal("workbuddy-tts" in models, false)
      assert.equal("workbuddy-transcribe" in models, false)
    })

    test(`${id}: magpie.option lookup is remapped to ${id}`, async () => {
      const seenIds = []
      const hooks = await plugin({
        client: {},
        magpie: {
          option(pid, key) {
            seenIds.push([pid, key])
            return false
          },
        },
      })
      recordFetch(() => CONFIG_OK())
      await hooks.provider.models({ id, models: {} }, { auth: { type: "api", key: "k1" } })
      assert.equal(seenIds.some(([pid]) => pid === id), true)
      assert.equal(seenIds.some(([pid]) => pid === upstreamId), false)
    })
  }

  test("WORKBUDDY_KEEP_UA=1 preserves upstream User-Agent header if needed", async () => {
    process.env.WORKBUDDY_KEEP_UA = "1"
    const key = "ua-test-key"
    const calls = recordFetch((url) => (url.endsWith("/v3/config") ? CONFIG_OK() : SSE_OK()))
    const hooks = await WorkBuddyAPIAuthPlugin({ client: {} })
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

  test("opencode2.mjs loads cleanly through wrapped opencode.mjs", () => {
    assert.equal(typeof opencode2Default?.setup, "function")
    assert.equal(opencode2Default?.id, "@mingxitang/opencode-workbuddy-auth")
  })
})
