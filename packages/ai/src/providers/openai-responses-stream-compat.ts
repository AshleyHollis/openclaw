export const OPENAI_RESPONSES_OUTPUT_TEXT_CONTENT_PART_TYPE = "output_text";
export const AZURE_RESPONSES_TEXT_CONTENT_PART_TYPE = "text";
export const OPENAI_RESPONSES_OUTPUT_TEXT_DELTA_EVENT_TYPE = "response.output_text.delta";
export const AZURE_RESPONSES_TEXT_DELTA_EVENT_TYPE = "response.text.delta";

export type ResponsesTextContentPartType =
  | typeof OPENAI_RESPONSES_OUTPUT_TEXT_CONTENT_PART_TYPE
  | typeof AZURE_RESPONSES_TEXT_CONTENT_PART_TYPE;

export type ResponsesTextDeltaEventType =
  | typeof OPENAI_RESPONSES_OUTPUT_TEXT_DELTA_EVENT_TYPE
  | typeof AZURE_RESPONSES_TEXT_DELTA_EVENT_TYPE;

export type AzureResponsesTextContentPart = {
  type: typeof AZURE_RESPONSES_TEXT_CONTENT_PART_TYPE;
  text: string;
};

export type AzureResponsesTextDeltaEvent = {
  type: typeof AZURE_RESPONSES_TEXT_DELTA_EVENT_TYPE;
  delta: string;
};

export function isResponsesTextContentPartType(
  type: unknown,
): type is ResponsesTextContentPartType {
  return (
    type === OPENAI_RESPONSES_OUTPUT_TEXT_CONTENT_PART_TYPE ||
    type === AZURE_RESPONSES_TEXT_CONTENT_PART_TYPE
  );
}

export function isResponsesTextDeltaEventType(type: unknown): type is ResponsesTextDeltaEventType {
  return (
    type === OPENAI_RESPONSES_OUTPUT_TEXT_DELTA_EVENT_TYPE ||
    type === AZURE_RESPONSES_TEXT_DELTA_EVENT_TYPE
  );
}

type DeltaFrame = { type?: unknown; delta?: unknown };

function hasTextDelta<T extends ResponsesTextDeltaEventType>(
  event: DeltaFrame,
  matchesType: (type: unknown) => type is T,
): event is { type: T; delta: string } {
  return matchesType(event.type) && typeof event.delta === "string";
}

export function isStreamTextDelta(
  event: Record<string, unknown>,
): event is Record<string, unknown> & { type: ResponsesTextDeltaEventType; delta: string } {
  return hasTextDelta(event, isResponsesTextDeltaEventType);
}

export function isAzureResponsesTextDeltaEventType(
  type: unknown,
): type is typeof AZURE_RESPONSES_TEXT_DELTA_EVENT_TYPE {
  return type === AZURE_RESPONSES_TEXT_DELTA_EVENT_TYPE;
}

export function isAzureResponsesTextDeltaEvent(
  event: DeltaFrame,
): event is AzureResponsesTextDeltaEvent {
  return hasTextDelta(event, isAzureResponsesTextDeltaEventType);
}

export type ResponsesMessageSnapshotCollapse = { kind: "extend"; text: string } | { kind: "keep" };

export function resolveResponsesMessageSnapshotCollapse(params: {
  prior: { text: string; phase: string | undefined } | null;
  nextText: string;
  nextPhase: string | undefined;
}): ResponsesMessageSnapshotCollapse {
  const { prior, nextText } = params;
  if (!prior?.text || !nextText || prior.phase !== params.nextPhase) {
    return { kind: "keep" };
  }
  if (nextText.length > prior.text.length && nextText.startsWith(prior.text)) {
    return { kind: "extend", text: nextText };
  }
  return { kind: "keep" };
}
