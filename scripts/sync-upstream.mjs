#!/usr/bin/env node
// Syncs unmodified upstream files from magpie-community/plugins (packages/workbuddy).
// Local customizations live exclusively in api-key.mjs and opencode.mjs, so synced
// files can always be replaced cleanly without merge conflicts.

import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const REPO = process.env.UPSTREAM_REPO || "magpie-community/plugins"
const BRANCH = process.env.UPSTREAM_BRANCH || "main"
const DIR = "packages/workbuddy"
const FILES = ["index.mjs", "opencode2.mjs", "REFUSED.md"]

const RAW_BASE = `https://raw.githubusercontent.com/${REPO}/${BRANCH}/${DIR}`
const API_COMMIT = `https://api.github.com/repos/${REPO}/commits?path=${encodeURIComponent(DIR)}&sha=${encodeURIComponent(BRANCH)}&per_page=1`

function authHeaders() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  const headers = { "User-Agent": "workbuddyplugin-sync" }
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

async function fetchText(url) {
  const res = await fetch(url, { headers: authHeaders(), signal: AbortSignal.timeout(30000) })
  if (!res.ok) throw new Error(`GET ${url} failed: HTTP ${res.status}`)
  return res.text()
}

async function fetchLatestCommit() {
  try {
    const res = await fetch(API_COMMIT, {
      headers: { ...authHeaders(), Accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(15000),
    })
    if (!res.ok) return ""
    const list = await res.json()
    return Array.isArray(list) && typeof list[0]?.sha === "string" ? list[0].sha : ""
  } catch {
    return ""
  }
}

function readIfExists(path) {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return null
  }
}

async function main() {
  const upstreamPkg = JSON.parse(await fetchText(`${RAW_BASE}/package.json`))
  const upstreamVersion = String(upstreamPkg.version ?? "")
  const commit = await fetchLatestCommit()

  const changed = []
  for (const file of FILES) {
    const next = await fetchText(`${RAW_BASE}/${file}`)
    const target = join(ROOT, file)
    const prev = readIfExists(target)
    if (prev !== next) {
      writeFileSync(target, next, "utf8")
      changed.push(file)
    }
  }

  const pkgPath = join(ROOT, "package.json")
  const localPkg = JSON.parse(readFileSync(pkgPath, "utf8"))
  if (upstreamVersion && localPkg.version !== upstreamVersion) {
    localPkg.version = upstreamVersion
    writeFileSync(pkgPath, JSON.stringify(localPkg, null, 2) + "\n", "utf8")
    changed.push("package.json")
  }

  const metaPath = join(ROOT, "upstream.json")
  const prevMeta = JSON.parse(readIfExists(metaPath) ?? "{}")
  const metaChanged = changed.length > 0 || prevMeta.version !== upstreamVersion || (commit && prevMeta.commit !== commit)
  if (metaChanged) {
    const nextMeta = {
      repository: REPO,
      branch: BRANCH,
      directory: DIR,
      version: upstreamVersion,
      commit: commit || prevMeta.commit || "",
      syncedAt: new Date().toISOString(),
    }
    writeFileSync(metaPath, JSON.stringify(nextMeta, null, 2) + "\n", "utf8")
    changed.push("upstream.json")
  }

  if (changed.length) {
    console.log(`Synced upstream ${REPO}@${upstreamVersion || "unknown"} (${commit ? commit.slice(0, 8) : "no-sha"}): ${changed.join(", ")}`)
  } else {
    console.log(`Already up to date with upstream ${REPO}@${upstreamVersion || "unknown"} (${commit ? commit.slice(0, 8) : "no-sha"}).`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
