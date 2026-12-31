import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

// Model IDs can be qualified with a provider or an API collection prefix.
// Match a complete family segment, not a substring of a custom model name.
const budget25 = /(?:^|\/)gemini-2\.5-/;
const nativeLevels = {
  pro: /(?:^|\/)gemini-(?:3(?:\.\d+)?-pro|pro-latest)(?:-|$)/,
  flash: /(?:^|\/)gemini-(?:3(?:\.\d+)?-flash|flash(?:-lite)?-latest)(?:-|$)/,
  generation4: /(?:^|\/)gemini-4(?:[-.]|$)/,
};
const levelPatterns = Object.values(nativeLevels);
const mappedFamily = /(?:^|\/)gemini-/;
const legacyFamily = /(?:^|\/)gemini-[12](?:[-.]|$)/;

export function isGoogleGemini25ThinkingBudgetModel(modelId: string): boolean {
  return budget25.test(normalizeLowercaseStringOrEmpty(modelId));
}

export function isGoogleGemini3ProModel(modelId: string): boolean {
  return nativeLevels.pro.test(normalizeLowercaseStringOrEmpty(modelId));
}

export function isGoogleGemini3FlashModel(modelId: string): boolean {
  return nativeLevels.flash.test(normalizeLowercaseStringOrEmpty(modelId));
}

export function isGoogleGemini4Model(modelId: string): boolean {
  return nativeLevels.generation4.test(normalizeLowercaseStringOrEmpty(modelId));
}

function hasNativeLevels(id: string): boolean {
  return levelPatterns.some((pattern) => pattern.test(id));
}

export function isGoogleGemini3ThinkingLevelModel(modelId: string): boolean {
  return hasNativeLevels(normalizeLowercaseStringOrEmpty(modelId));
}

type LevelMap = Partial<Record<string, string | null>> | null;

function supportsLevels(id: string, map: LevelMap | undefined): boolean {
  return (
    hasNativeLevels(id) ||
    (mappedFamily.test(id) &&
      !legacyFamily.test(id) &&
      Object.values(map ?? {}).some((level) => typeof level === "string"))
  );
}

export function isGoogleThinkingLevelModel(model: {
  id: string;
  thinkingLevelMap?: LevelMap;
}): boolean {
  return supportsLevels(normalizeLowercaseStringOrEmpty(model.id), model.thinkingLevelMap);
}

// Only these provider routes used the removed adaptive setting. With no
// explicit API, AI Studio alone previously selected a high effort level.
const adaptiveRoutes = new Map([
  ["google", { studio: true }],
  ["google-vertex", { studio: false }],
  ["google-gemini-cli", { studio: false }],
]);

const helium = /^gemini-(?:4-)?helium(?:-|$)/;
const migratedLevels = [
  [/^gemini-4-(?:neon|hydrogen)(?:-|$)/, "high"],
  [/^gemini-3(?:\.1)?-pro(?:-|$)/, "high"],
  [/^gemini-3(?:\.1)?-flash(?:-preview)?$/, "high"],
  [/^gemini-(?:pro|flash)-latest$/, "high"],
  [/^gemini-(?:3\.[15]-flash-lite|flash-lite-latest)(?:-|$)/, "minimal"],
] as const;

function stripGoogleModelPrefixes(modelId: string): string {
  return normalizeLowercaseStringOrEmpty(modelId)
    .replace(/^(?:google|google-vertex|google-gemini-cli)\//u, "")
    .replace(/^models\//u, "");
}

function isOfficialGoogleAiStudioBaseUrl(baseUrl?: string | null): boolean {
  const trimmed = typeof baseUrl === "string" ? baseUrl.trim().replace(/\/+$/u, "") : "";
  if (!trimmed) {
    return true;
  }
  const normalized = trimmed.toLowerCase();
  return (
    normalized === "https://generativelanguage.googleapis.com" ||
    normalized === "https://generativelanguage.googleapis.com/v1beta"
  );
}

const GOOGLE_GENERATE_CONTENT_APIS = new Set([
  "google-generative-ai",
  "google-vertex",
  "google-gemini-cli",
]);

function usesPriorLoweredHighRoute(params: {
  studio: boolean;
  api?: string | null;
  baseUrl?: string | null;
}): boolean {
  const explicitApi = normalizeLowercaseStringOrEmpty(params.api);
  if (explicitApi) {
    return !GOOGLE_GENERATE_CONTENT_APIS.has(explicitApi);
  }
  return params.studio && isOfficialGoogleAiStudioBaseUrl(params.baseUrl);
}

export function resolveRemovedGoogleAdaptiveThinkingLevel(params: {
  provider?: string | null;
  modelId?: string | null;
  api?: string | null;
  baseUrl?: string | null;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
}): "minimal" | "medium" | "high" | undefined {
  const provider = normalizeLowercaseStringOrEmpty(params.provider);
  const route = adaptiveRoutes.get(provider);
  if (provider && !route) {
    return undefined;
  }
  const bareModelId = stripGoogleModelPrefixes(params.modelId ?? "");
  const familyId = normalizeLowercaseStringOrEmpty(bareModelId);
  if (!bareModelId || budget25.test(familyId)) {
    return undefined;
  }
  const isGemma4 = /^gemma-4(?:[-.]|$)/.test(bareModelId);
  const isHelium = helium.test(bareModelId);
  if (!isGemma4 && !isHelium && !supportsLevels(familyId, params.thinkingLevelMap)) {
    return undefined;
  }
  const useHigh =
    isGemma4 ||
    isHelium ||
    usesPriorLoweredHighRoute({
      studio: route?.studio ?? false,
      api: params.api,
      baseUrl: params.baseUrl,
    });
  const target = useHigh
    ? "high"
    : (migratedLevels.find(([pattern]) => pattern.test(bareModelId))?.[1] ?? "medium");
  if (params.thinkingLevelMap?.[target] === null) {
    if (params.thinkingLevelMap?.medium !== null) {
      return "medium";
    }
    if (params.thinkingLevelMap?.high !== null) {
      return "high";
    }
  }
  return target;
}
