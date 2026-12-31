export type WebchatMcpRequester = Readonly<{
  sessionId: string;
  initiatingProfile?: Readonly<{ id: string }>;
  /** Current Conversation read accepted for the direct Control UI turn. */
  admittedConversationReader?: string;
  requesterSenderId: string;
  assertCurrent: () => void;
}>;
