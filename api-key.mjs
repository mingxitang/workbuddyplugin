// Minimal non-invasive wrapper around upstream packages/workbuddy/index.mjs.
//
// Keeps upstream index.mjs and opencode2.mjs 100% untouched so upstream updates
// can be synced cleanly without merge conflicts.
//
// Registers independent API-only providers (workbuddy-api / workbuddy-ai-api)
// so this plugin can coexist side-by-side with @magpie-community/opencode-workbuddy-auth:
// - Uses all endpoints defined by upstream (copilot.tencent.com / www.workbuddy.ai).
// - Exposes only API key sign-in (no OAuth/desktop/usage/check-in/import hooks).
// - Allows any API key prefix to fetch the live model list from /v3/config
//   (upstream restricts remoteConfig to ck_/pt_ prefixes).
// - Strips WorkBuddy client/spoof headers and sends plain Authorization: Bearer <key>.
// - Decompresses upstream gzipped chat bodies back into plain UTF-8 JSON.
// - Filters out speech models (workbuddy-tts / workbuddy-transcribe).

import { AsyncLocalStorage } from "node:async_hooks"
import { gunzipSync } from "node:zlib"

const SPEECH_MODELS = new Set(["workbuddy-tts", "workbuddy-transcribe"])
const OMITTED_OPTIONS = new Set(["cn_flash_estimate"])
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

function apiKeyMethodsOnly(methods) {
  if (!Array.isArray(methods)) return []
  return methods.filter((m) => m?.type === "api")
}

function filterOptions(options) {
  if (!Array.isArray(options)) return undefined
  const out = options.filter((o) => !OMITTED_OPTIONS.has(o?.key))
  return out.length ? out : undefined
}

export function withApiKeyMode(upstreamPlugin, { id: targetId, name: targetName, upstreamId } = {}) {
  return async function wrappedPlugin(input, options) {
    const mappedInput =
      targetId && upstreamId && input?.magpie?.option
        ? {
            ...input,
            magpie: {
              ...input.magpie,
              option: (pid, key) => input.magpie.option(pid === upstreamId ? targetId : pid, key),
            },
          }
        : input

    const hooks = (await upstreamPlugin(mappedInput, options)) ?? {}
    const origId = upstreamId ?? hooks.provider?.id ?? hooks.auth?.provider
    const providerId = targetId ?? origId

    const wrapped = {}

    if (typeof hooks.config === "function") {
      wrapped.config = async (config) => {
        config.provider ??= {}
        const existing = config.provider[providerId] ? { ...config.provider[providerId] } : {}
        const staged = { provider: { [origId]: existing } }
        await hooks.config(staged)
        const entry = staged.provider?.[origId]
        if (entry) {
          if (targetName) entry.name = targetName
          if (entry.models) entry.models = stripSpeechModels(entry.models)
          config.provider[providerId] = entry
        }
      }
    }

    if (typeof hooks["chat.headers"] === "function") {
      wrapped["chat.headers"] = async (inArg, outArg) => {
        const currentId = inArg?.model?.providerID ?? inArg?.provider?.info?.id
        if (currentId !== providerId) return
        const remapped = {
          ...inArg,
          ...(inArg?.model ? { model: { ...inArg.model, providerID: origId } } : {}),
          ...(inArg?.provider
            ? { provider: { ...inArg.provider, info: { ...(inArg.provider.info ?? {}), id: origId } } }
            : {}),
        }
        return hooks["chat.headers"](remapped, outArg)
      }
    }

    if (hooks.provider && typeof hooks.provider.models === "function") {
      wrapped.provider = {
        id: providerId,
        ...(targetName ? { name: targetName } : {}),
        async models(provider, ctx = {}) {
          const auth = ctx?.auth
          if (auth?.type !== "api") return stripSpeechModels(provider?.models)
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
      const opts = filterOptions(hooks.auth.options)
      wrapped.auth = {
        provider: providerId,
        methods: apiKeyMethodsOnly(hooks.auth.methods),
        ...(opts ? { options: opts } : {}),
      }

      if (typeof hooks.auth.loader === "function") {
        wrapped.auth.loader = async (getAuth, provider) => {
          const auth = await getAuth()
          if (auth?.type !== "api") return {}

          const wrappedGetAuth = async () => withUpstreamKeyPrefix(await getAuth())
          const loaded = (await hooks.auth.loader(wrappedGetAuth, provider)) ?? {}
          if (typeof loaded.fetch !== "function") return loaded

          return {
            ...loaded,
            async fetch(reqInput, reqInit) {
              const latest = await getAuth()
              if (latest?.type !== "api") {
                throw new Error(`${targetName ?? providerId} requires an API key`)
              }
              const rawKey = typeof latest.key === "string" ? latest.key.trim() : ""
              if (!rawKey) {
                throw new Error(`${targetName ?? providerId} API key is empty`)
              }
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
