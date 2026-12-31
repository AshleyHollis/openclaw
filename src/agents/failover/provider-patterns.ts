import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { classifyProviderFailoverSignalWithPlugin } from "../../plugins/provider-failover.js";
import type { ProviderPlugin } from "../../plugins/provider-plugin.types.js";
import type { ProviderFailoverErrorContext } from "../../plugins/provider-transport.types.js";
import {
  normalizeProviderFailoverReason,
  type ProviderFailoverReason,
  type FailoverSignal,
} from "./signal.js";

type ProviderSpecificErrorContext = ProviderFailoverErrorContext & {
  providerPlugin?: PreparedProviderFailoverOwner | null;
};
export type PreparedProviderFailoverOwner = Pick<
  ProviderPlugin,
  | "id"
  | "matchesContextOverflowError"
  | "matchesPrimaryResponseContextOverflow"
  | "classifyFailoverReason"
  | "formatUserFacingError"
>;

// A captured failure can be replayed without a loaded plugin. Only the
// matching provider's exact wire shape can refine a format error.
const unavailableFunctionPatterns = new Map([
  ["nvidia", /^Function id '[^']+': DEGRADED function cannot be invoked$/i],
]);

export function matchesUnavailableFunctionError(
  signal: FailoverSignal,
  errorBody: string | undefined,
): boolean {
  const pattern = signal.provider && unavailableFunctionPatterns.get(signal.provider);
  if (
    !pattern ||
    signal.status !== 400 ||
    (signal.code !== undefined && signal.code !== "400") ||
    signal.errorType?.trim().toLowerCase() === "invalid_request_error"
  ) {
    return false;
  }
  const body = signal.message?.match(
    /^400(?::\s*|\s+)(\{[\s\S]*\})(?:; Retry-After: \S+ seconds)?$/,
  )?.[1];
  const detail = body ? safeParseJsonRecord(body)?.detail : undefined;
  const response = safeParseJsonRecord(errorBody ?? "");
  return (
    typeof detail === "string" &&
    response?.detail === detail &&
    (response?.param === undefined || response.param === null) &&
    pattern.test(detail)
  );
}

export function classifyProviderPluginError(
  context: ProviderSpecificErrorContext,
): ProviderFailoverReason | null {
  const { providerPlugin, ...providerContext } = context;
  if (providerPlugin === null) {
    return null;
  }
  if (providerPlugin) {
    const ownedContext = { ...providerContext, provider: providerPlugin.id };
    if (ownedContext.responseErrorCode !== undefined) {
      return providerPlugin.matchesPrimaryResponseContextOverflow?.(
        ownedContext.responseErrorCode,
      ) === true
        ? "context_overflow"
        : null;
    }
    if (providerPlugin.matchesContextOverflowError?.(ownedContext)) {
      return "context_overflow";
    }
    return (
      normalizeProviderFailoverReason(providerPlugin.classifyFailoverReason?.(ownedContext)) ?? null
    );
  }
  return (
    classifyProviderFailoverSignalWithPlugin({
      provider: context.provider,
      context: providerContext,
    }) ?? null
  );
}
