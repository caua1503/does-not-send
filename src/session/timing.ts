export const SESSION_IDLE_TIMEOUT_MS = 4 * 60 * 60_000;

export interface SessionTimingConfig {
  heartbeatTimeoutMs: number;
  wsAuthTimeoutMs: number;
}

export const DEFAULT_TIMING_CONFIG: SessionTimingConfig = {
  heartbeatTimeoutMs: 30_000,
  wsAuthTimeoutMs: 5_000,
};
