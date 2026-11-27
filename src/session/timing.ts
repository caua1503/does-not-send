export interface SessionTimingConfig {
  heartbeatTimeoutMs: number;
  hostReconnectTimeoutMs: number;
  wsAuthTimeoutMs: number;
}

export const DEFAULT_TIMING_CONFIG: SessionTimingConfig = {
  heartbeatTimeoutMs: 30_000,
  hostReconnectTimeoutMs: 5 * 60_000,
  wsAuthTimeoutMs: 5_000,
};
