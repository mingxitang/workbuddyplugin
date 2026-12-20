// Minimal non-invasive wrapper around upstream packages/workbuddy/index.mjs.
//
// Keeps upstream index.mjs and opencode2.mjs 100% untouched so upstream updates
// can be synced cleanly without merge conflicts.
//
// In API key mode (auth.type === "api"):
// - Uses all endpoints defined by upstream (copilot.tencent.com / www.workbuddy.ai).
// - Allows any API key prefix to fetch the live model list from /v3/config
//   (upstream restricts remoteConfig to ck_/pt_ prefixes).
// - Strips WorkBuddy client/spoof headers and sends plain Authorization: Bearer <key>.
// - Decompresses upstream gzipped chat bodies back into plain UTF-8 JSON.
// - Does not take over usage, check-in (upstream already short-circuits API keys),
//   or speech models (filtered out from model lists).

import { AsyncLocalStorage } from "node:async_hooks"
import { gunzipSync } from "node:zlib"

const SPEECH_MODELS = new Set(["workbuddy-tts", "workbuddy-transcribe"])
const REMOTE_CONFIG_PREFIX = /^(ck_|pt_)/
const WRAPPED_FETCH = Symbol.for("workbuddyplugin.apiKeyFetchWrapped")

const requestContext = new AsyncLocalStorage()

function isGzipBytes(buf) {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b
}

function toBuffer(body) {
  if (typeof body === "string") return Buffer.from(body, "utf8")
  if (Buffer.isBuffer(body)) return body
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  return null
}

function keepUserAgent() {
  const v = String(process.env.WORKBUDDY_KEEP_UA ?? "").trim().toLowerCase()
  return v === "1" || v === "true" || v === "yes"
}

// Ensures globalThis.fetch is wrapped idempotently.
// Re-wraps automatically if a test harness replaces globalThis.fetch.
function ensureFetchWrapped() {
  const current = globalThis.fetch
  if (typeof current !== "function" || current[WRAPPED_FETCH]) return
  const base = current
  const wrapped = async function apiKeyFetch(input, init) {
    const ctx = requestContext.getStore()
    if (!ctx) return base(input, init)

    const req = input instanceof Request ? input : null
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : req?.url ?? String(input)
    const method = (init?.method ?? req?.method ?? "GET").toUpperCase()
    const origHeaders = new Headers(init?.headers ?? req?.headers ?? undefined)

    let body = init?.body
    if (body === undefined && req && method !== "GET" && method !== "HEAD") {
      body = await req.arrayBuffer()
    }

    const contentEncoding = (origHeaders.get("content-encoding") ?? "").toLowerCase()
    if (body != null) {
      const buf = toBuffer(body)
      if (buf && (contentEncoding.includes("gzip") || isGzipBytes(buf))) {
        body = gunzipSync(buf).toString("utf8")
      }
    }

    const headers = new Headers()
    headers.set("Authorization", "Bearer " + ctx.key)

    const accept = origHeaders.get("accept")
    headers.set("Accept", accept || "application/json")

    if (body != null) {
      const contentType = origHeaders.get("content-type")
      headers.set("Content-Type", contentType || "application/json")
    }

    if (ctx.keepUA) {
      const ua = origHeaders.get("user-agent")
      if (ua) headers.set("User-Agent", ua)
    }

    const nextInit = {
      ...(init ? { ...init } : {}),
      method,
      headers,
      signal: init?.signal ?? req?.signal,
    }
    if (body !== undefined) nextInit.body = body
    else delete nextInit.body

    return base(url, nextInit)
  }
  wrapped[WRAPPED_FETCH] = true
  globalThis.fetch = wrapped
}

// Upstream only queries /v3/config when the key starts with ck_ or pt_.
// Pass a synthetic ck_ prefix inward so upstream enables remoteConfig for any
// user key, while our fetch wrapper always injects the real user key in Bearer.
function withUpstreamKeyPrefix(auth) {
  if (auth?.type !== "api" || typeof auth.key !== "string") return auth
  const trimmed = auth.key.trim()
  if (!trimmed || REMOTE_CONFIG_PREFIX.test(trimmed)) return auth
  return { ...auth, key: "ck_" + trimmed }
}

function stripSpeechModels(models) {
  if (!models || typeof models !== "object") return models
  const out = {}
  for (const [id, model] of Object.entries(models)) {
    if (!SPEECH_MODELS.has(id)) out[id] = model
  }
  return out
}

function prioritizeApiKeyMethod(methods) {
  if (!Array.isArray(methods)) return methods
  const api = methods.filter((m) => m?.type === "api")
  const rest = methods.filter((m) => m?.type !== "api")
  return [...api, ...rest]
}

export function withApiKeyMode(upstreamPlugin) {
  return async function wrappedPlugin(input, options) {
    const hooks = (await upstreamPlugin(input, options)) ?? {}
    const providerId = hooks.provider?.id ?? hooks.auth?.provider

    const wrapped = { ...hooks }

    if (typeof hooks.config === "function") {
      wrapped.config = async (config) => {
        await hooks.config(config)
        const entry = providerId ? config?.provider?.[providerId] : null
        if (entry?.models) entry.models = stripSpeechModels(entry.models)
      }
    }

    if (hooks.provider && typeof hooks.provider.models === "function") {
      wrapped.provider = {
        ...hooks.provider,
        async models(provider, ctx = {}) {
          const auth = ctx?.auth
          if (auth?.type !== "api") {
            return hooks.provider.models(provider, ctx)
          }
          const rawKey = typeof auth.key === "string" ? auth.key.trim() : ""
          if (!rawKey) return stripSpeechModels(provider?.models)
          ensureFetchWrapped()
          const res = await requestContext.run(
            { key: rawKey, keepUA: keepUserAgent() },
            () => hooks.provider.models(provider, { ...ctx, auth: withUpstreamKeyPrefix(auth) }),
          )
          return stripSpeechModels(res)
        },
      }
    }

    if (hooks.auth) {
      wrapped.auth = {
        ...hooks.auth,
        methods: prioritizeApiKeyMethod(hooks.auth.methods),
      }

      if (typeof hooks.auth.loader === "function") {
        wrapped.auth.loader = async (getAuth, provider) => {
          const auth = await getAuth()
          if (auth?.type !== "api") {
            return hooks.auth.loader(getAuth, provider)
          }

          const wrappedGetAuth = async () => withUpstreamKeyPrefix(await getAuth())
          const loaded = (await hooks.auth.loader(wrappedGetAuth, provider)) ?? {}
          if (typeof loaded.fetch !== "function") return loaded

          return {
            ...loaded,
            async fetch(reqInput, reqInit) {
              const latest = await getAuth()
              if (latest?.type !== "api") {
                return loaded.fetch(reqInput, reqInit)
              }
              const rawKey = typeof latest.key === "string" ? latest.key.trim() : ""
              if (!rawKey) return loaded.fetch(reqInput, reqInit)
              ensureFetchWrapped()
              return requestContext.run(
                { key: rawKey, keepUA: keepUserAgent() },
                () => loaded.fetch(reqInput, reqInit),
              )
            },
          }
        }
      }
    }

    return wrapped
  }
}
