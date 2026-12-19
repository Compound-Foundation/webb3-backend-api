interface Settings {
  /* whether to mask upstream errors from clients. when true, making
   * errors obscures which upstream providers the proxy is using and
   * prevents clients from depending on upstream-specific error types.
   */
  maskUpstreamErrors: boolean;
  /* whether an upstream failure pins the next-ranked provider as the active
   * fallback in KV for defaultFallbackExpirationTtlSeconds. When false, the
   * retry settings still apply within a request. Treated as true when omitted.
   */
  pinActiveFallback?: boolean;
  // whether to retry a request that failed whole on the fallback, on behalf of the client
  retryWithActiveFallback: boolean;
  // whether to retry individual failed RPCs on behalf of a client
  retryIndividualFailedRpcs: boolean;
  // default application active fallback expiration time-to-live
  defaultFallbackExpirationTtlSeconds: number;
  // upstream error retry-after delay when no fallback available
  defaultRetryAfterUpstreamErrorSeconds: number;
}

export type { Settings };
