/** This assertion belongs to one run's view, never the cached session MCP runtime. */
export type WebchatMcpRequester = Readonly<{
  sessionId: string;
  /** Attribution for the initiating Control UI person, not authority for a resource. */
  initiatingProfile?: Readonly<{ id: string }>;
  /** Current Conversation read accepted for the direct Control UI turn. */
  admittedConversationReader?: string;
  requesterSenderId: string;
  assertCurrent: () => void;
}>;
