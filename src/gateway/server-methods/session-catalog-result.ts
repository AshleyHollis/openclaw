import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionCatalog,
  SessionCatalogShareRoute,
} from "../../../packages/gateway-protocol/src/index.js";
import type { SessionCatalogProvider } from "../../plugins/session-catalog.js";

export function catalogResult(
  provider: SessionCatalogProvider,
  shareRoute: SessionCatalogShareRoute | undefined,
  hosts: SessionCatalog["hosts"],
  error?: SessionCatalog["error"],
  createModel?: string,
): SessionCatalog {
  return {
    id: provider.id,
    label: provider.label,
    ...(provider.requiresFreshList ? { requiresFreshList: true as const } : {}),
    capabilities: {
      ...(provider.supportsProfileRelation ? { profileRelation: true as const } : {}),
      continueSession: Boolean(provider.continueSession || provider.copyToGatewaySession),
      archive: Boolean(provider.archive),
      ...(provider.openTerminal ? { openTerminal: true } : {}),
      ...(createModel
        ? {
            createSession: {
              model: createModel,
              ...(provider.startTerminalSession ? { startTerminal: true } : {}),
            },
          }
        : {}),
      ...(provider.startTerminalSession ? { startTerminal: true } : {}),
    },
    ...(shareRoute ? { shareRoute } : {}),
    hosts,
    ...(error ? { error } : {}),
  };
}

export function catalogError(error: unknown): { code: string; message: string } {
  const record = asOptionalObjectRecord(error);
  const recordMessage = typeof record?.message === "string" ? record.message.trim() : "";
  const fallbackMessage = typeof error === "string" ? error.trim() : "";
  return {
    code: typeof record?.code === "string" && record.code ? record.code : "catalog_error",
    message: recordMessage || fallbackMessage || "session catalog provider failed",
  };
}
