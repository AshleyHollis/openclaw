export type GatewayUiCommandTarget = Readonly<{
  connId: string;
  profileId?: string;
  /** Publication state sampled with the exact Chat admission. */
  transcriptAudience?: Readonly<{ sessionId: string; public: boolean }>;
}>;
