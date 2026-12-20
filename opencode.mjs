// OpenCode 1.x and magpie entry point (also consumed by upstream opencode2.mjs).
// Wraps upstream WorkBuddy plugins with clean API Key mode while keeping
// index.mjs and opencode2.mjs unmodified for conflict-free upstream sync.
import { WorkBuddyAIAuthPlugin as UpstreamWorkBuddyAI, WorkBuddyAuthPlugin as UpstreamWorkBuddy } from "./index.mjs"
import { withApiKeyMode } from "./api-key.mjs"

export const WorkBuddyAuthPlugin = withApiKeyMode(UpstreamWorkBuddy)
export const WorkBuddyAIAuthPlugin = withApiKeyMode(UpstreamWorkBuddyAI)
