export const CLAUDE_CLI_SETUP_GUIDANCE =
  "If Claude Code is signed out, run claude auth login on the Gateway host, or choose another model.";

// Catalog aliases, payload patches and replay all require the direct chat
// completion wire format. Wrapped transports manage their own projections.
export function isNativeChatCompletionRoute(route: { api?: unknown }): boolean {
  return route.api === "openai-completions";
}

export function resolveModelRuntimeRoute(
  provider: string,
  runtimeId?: string,
): "claudeCli" | "anthropicApi" | "anthropicConfigured" | undefined {
  if (runtimeId === "claude-cli" || (provider === "claude-cli" && !runtimeId)) {
    return "claudeCli";
  }
  if (provider === "anthropic") {
    if (runtimeId === "openclaw") {
      return "anthropicApi";
    }
    if (!runtimeId) {
      return "anthropicConfigured";
    }
  }
  return undefined;
}
