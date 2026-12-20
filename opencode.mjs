// OpenCode 1.x and magpie entry point (also consumed by upstream opencode2.mjs).
// Exports independent API-only WorkBuddy providers (workbuddy-api / workbuddy-ai-api)
// that coexist cleanly with @magpie-community/opencode-workbuddy-auth while keeping
// index.mjs and opencode2.mjs unmodified for conflict-free upstream sync.
import { WorkBuddyAIAuthPlugin as UpstreamWorkBuddyAI, WorkBuddyAuthPlugin as UpstreamWorkBuddy } from "./index.mjs"
import { withApiKeyMode } from "./api-key.mjs"

export const WorkBuddyAPIAuthPlugin = withApiKeyMode(UpstreamWorkBuddy, {
  id: "workbuddy-api",
  name: "WorkBuddy (API)",
  upstreamId: "workbuddy",
})

export const WorkBuddyAIAPIAuthPlugin = withApiKeyMode(UpstreamWorkBuddyAI, {
  id: "workbuddy-ai-api",
  name: "WorkBuddy AI (API)",
  upstreamId: "workbuddy-ai",
})
