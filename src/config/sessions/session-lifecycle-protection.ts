import type { SessionEntry } from "./types.js";

/** Stored claims never follow copies, forks or a replacement under the same key. */
export function hasSessionLifecycleProtection(
  key: string,
  entry: SessionEntry | undefined,
): boolean {
  const claim = entry?.lifecycleProtection;
  return Boolean(
    claim &&
    typeof claim.owner === "string" &&
    claim.owner.trim() &&
    claim.sessionKey === key &&
    claim.sessionId &&
    claim.sessionId === entry?.sessionId,
  );
}
