interface Settings {
  /* whether to mask upstream errors from clients. when true, making
   * errors obscures which upstream providers the proxy is using and
   * prevents clients from depending on upstream-specific error types.
   */
  maskUpstreamErrors: boolean;
  // whether to retry on behalf of the client when activating a fallback
  retryWithActiveFallback: boolean;
  // whether to retry individual failed RPCs on behalf of a client
  retryIndividualFailedRpcs: boolean;
  /* whether to answer an eth_getLogs the provider refused because its logs
   * do not fit one answer, or its range spans more blocks than the provider
   * reads at once, with the proxy's own error, -32005 "response too large"
   * (json-rpc's RESPONSE_TOO_LARGE), neither retried nor masked, so that the
   * client can read the range in parts. A call another provider failed,
   * which the next provider, asked it again, refuses for its span, is masked
   * as before. Off, such a refusal is retried and masked as any other error.
   */
  reportResponseTooLarge: boolean;
  // default application active fallback expiration time-to-live
  defaultFallbackExpirationTtlSeconds: number;
  // upstream error retry-after delay when no fallback available
  defaultRetryAfterUpstreamErrorSeconds: number;
}

export type { Settings };
